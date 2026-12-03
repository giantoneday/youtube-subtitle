import { maxCaptionCharacters, maxCaptionFileBytes, sampleId, splitArticle, videoId, type ArticleEvent, type ArticleProvider, type Video } from './shared.ts';
import { previewArticle, sample } from './server/demo.ts';
import { addYoutubeTitle, parseCaptionExport } from './server/caption-export.ts';
import { articleDeltas, hasModelKey, type GeminiEnv } from './server/gemini.ts';
import { ArticleRun } from './server/run.ts';
import { CaptionsUnavailable, getTranscript, type Transcript, type TranscriptEnv } from './server/subtitles.ts';

export { ArticleRun };

type Env = TranscriptEnv & GeminiEnv & {
  WEBSHARE_PROXY_URL?: string;
  RUNS: DurableObjectNamespace<ArticleRun>;
  GENERATION_LIMIT: RateLimit;
  SUMMARY_LIMIT: RateLimit;
};

const maxRequestBytes = maxCaptionFileBytes + 16_384;
const errorJson = (error: string, status: number) => Response.json({ error }, {
  status, headers: { 'Cache-Control': 'no-store' },
});

async function readInput(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) throw new Error();
  const reader = request.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder();
  let input = '';
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxRequestBytes) throw new Error();
      input += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const body = JSON.parse(input + decoder.decode());
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
  return body;
}

function streamArticle(env: Env, id: string, instructions: string, preview: boolean, imported?: Transcript) {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(240_000)]);
  const encoder = new TextEncoder();
  const requestId = crypto.randomUUID();
  const started = Date.now();
  let stage = 'captions';
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: ArticleEvent) => {
        if (!closed) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
      };
      heartbeat = setInterval(() => send({ type: 'heartbeat' }), 8_000);
      void (async () => {
        let context: { video: Video; transcript: string } | undefined;
        let article = '';
        const runId = crypto.randomUUID();
        const providers = new Set<ArticleProvider>();
        let savedLength = 0;
        let completedSections = 0;
        const saveArticle = async (sourceContext: { video: Video; transcript: string }) => {
          const run = env.RUNS.getByName(runId);
          if (!savedLength) await run.save({ ...sourceContext, article });
          else if (article.length > savedLength) await run.appendArticle(savedLength, article.slice(savedLength));
          savedLength = article.length;
        };
        try {
          send({ type: 'status', message: preview ? '正在打开示例' : '正在读取视频字幕' });
          const proxyUrl = env.WEBSHARE_PROXY_URL;
          const captions = preview ? { ...sample, source: 'preview' as const }
            : imported ?? await getTranscript(id, env, signal, {
                  proxy: proxyUrl ? async (url, deadline) => {
                    const { fetchYoutubeViaWebshare } = await import('./server/webshare.ts');
                    return fetchYoutubeViaWebshare(url, proxyUrl, deadline);
                  } : undefined,
                  status: message => send({ type: 'status', message }),
                });
          const source = captions.source === 'imported' || captions.source === 'supadata'
            ? await addYoutubeTitle(captions, signal) : captions;
          const { transcript, ...video } = source;
          if (transcript.length > maxCaptionCharacters) throw new Error('字幕超出 35 万字符，请选择较短的视频。');
          console.info('article captions ready', { requestId, source: video.source, ms: Date.now() - started });
          stage = 'article';
          context = { video, transcript };
          send({ type: 'source', video });
          if (!preview) send({ type: 'captions', transcript });
          send({ type: 'status', message: preview ? '正在呈现示例文章' : '正在生成中文文章' });
          if (preview) {
            for (const delta of previewArticle.match(/[\s\S]{1,48}/gu) ?? []) {
              signal.throwIfAborted();
              article += delta;
              send({ type: 'text', delta });
              await new Promise(resolve => setTimeout(resolve, 65));
            }
          } else {
            const deltas = articleDeltas(env, { title: video.title, transcript, instructions }, signal,
              ({ number, total }) => send({ type: 'status', message: `正在整理长视频 · 第 ${number}/${total} 段` }),
              async (completed, total) => {
                send({ type: 'progress', completed, total });
                if (completed > 0 && completed < total) {
                  try {
                    await saveArticle({ video, transcript });
                    send({ type: 'checkpoint', runId, sectionCount: completedSections });
                  } catch {
                    console.warn('could not checkpoint article', { requestId, completed });
                  }
                }
              },
              provider => {
                if (providers.has(provider)) return;
                providers.add(provider);
                send({ type: 'models', providers: [...providers] });
              },
              (input, lines, part) => env.RUNS.getByName(`${runId}:part:${part.number}`).generatePart(input, lines, part));
            for await (const delta of deltas) {
              if (delta.startsWith('## ')) completedSections++;
              article += delta;
              send({ type: 'text', delta });
            }
          }
          signal.throwIfAborted();
          const { title, sections } = splitArticle(article);
          if (!title || !sections.length || sections.some(section => !section.body.trim())) {
            throw new Error('文章未形成完整章节，请重新生成。');
          }
          stage = 'storage';
          await saveArticle(context);
          console.info('article complete', { requestId, sections: sections.length, ms: Date.now() - started });
          send({ type: 'done', runId, sectionCount: sections.length });
        } catch (error) {
          if (!closed) {
            if (stage === 'article' && context && article) {
              const partial = splitArticle(article);
              if (partial.title && partial.sections.length && partial.sections.every(section => section.body.trim())) {
                try {
                  await saveArticle(context);
                  send({ type: 'partial', runId, sectionCount: partial.sections.length });
                  console.info('partial article saved', { requestId, sections: partial.sections.length });
                } catch {
                  console.warn('could not save partial article', { requestId });
                }
              }
            }
            const code = error instanceof CaptionsUnavailable ? 'CAPTIONS_UNAVAILABLE' : undefined;
            const details = error instanceof Error ? error as Error & { retryable?: boolean; overloaded?: boolean } : undefined;
            const internalReference = /^internal error; reference = ([a-z0-9]+)$/i.exec(details?.message ?? '')?.[1];
            const message = signal.aborted ? '文章生成超时，请重试。'
              : stage === 'storage' ? '正文已生成，暂时无法保存章节总结所需的上下文，请重试。'
                : details && !internalReference && (code || details.name === 'Error') ? details.message
                  : '文章生成失败，请重试。';
            console.warn('article failed', {
              requestId, stage, code: code ?? 'UPSTREAM_OR_FORMAT', ms: Date.now() - started,
              internalReference, retryable: details?.retryable, overloaded: details?.overloaded,
            });
            send({ type: 'error', message, code });
          }
        } finally {
          clearInterval(heartbeat);
          if (!closed) controller.close();
        }
      })();
    },
    cancel() {
      clearInterval(heartbeat);
      closed = true;
      abort.abort();
    },
  });
  return new Response(body, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff', 'X-Request-ID': requestId },
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return errorJson('请求来源无效。', 403);
    const section = /^\/api\/runs\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/sections\/([1-9][0-9]?)\/summary$/.exec(url.pathname);
    if (url.pathname !== '/api/articles' && !section) return errorJson('找不到接口。', 404);
    if (request.method !== 'POST') return errorJson('请使用 POST 请求。', 405);

    const key = request.headers.get('CF-Connecting-IP') ?? 'local';
    if (section) {
      if (!(await env.SUMMARY_LIMIT.limit({ key })).success) return errorJson('总结请求过于频繁，请稍后再试。', 429);
      try {
        const result = await env.RUNS.getByName(section[1]).summary(section[2]);
        if ('error' in result) return errorJson(result.error, result.status);
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
      } catch {
        return errorJson('暂时无法生成本节总结，请稍后重试。', 502);
      }
    }

    const body = await readInput(request).catch(() => null);
    if (!body) return errorJson('请求正文格式无效或过长。', 400);
    const preview = body.preview === true;
    const id = preview ? sampleId : typeof body.url === 'string' && videoId(body.url);
    if (!id) return errorJson('请输入有效的 YouTube 视频链接。', 400);
    if (body.instructions !== undefined && typeof body.instructions !== 'string') return errorJson('生成要求必须是文字。', 400);
    const instructions = (body.instructions ?? '').trim();
    if (instructions.length > 1000) return errorJson('生成要求最多 1000 个字符。', 400);
    let imported: Transcript | undefined;
    if (body.captionExport !== undefined) {
      if (preview || typeof body.captionExport !== 'string') return errorJson('字幕文件格式无效。', 400);
      try {
        imported = parseCaptionExport(body.captionExport, id);
      } catch (error) {
        return errorJson(error instanceof Error ? error.message : '字幕文件格式无效。', 400);
      }
    }
    if (!preview && !hasModelKey(env)) return errorJson('服务尚未配置模型密钥。你仍可查看内置示例。', 503);
    if (!(await env.GENERATION_LIMIT.limit({ key })).success) return errorJson('生成请求过于频繁，请稍后再试。', 429);
    return streamArticle(env, id, instructions, preview, imported);
  },
} satisfies ExportedHandler<Env>;
