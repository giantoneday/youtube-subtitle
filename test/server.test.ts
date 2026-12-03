import assert from 'node:assert/strict';
import { test } from 'node:test';
import { articleDeltas, summarize } from '../src/server/gemini.ts';
import { getTranscript } from '../src/server/subtitles.ts';
import { sampleId } from '../src/shared.ts';

const env = { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'test-model' };
const signal = new AbortController().signal;

test('reads YouTube player tracks, prioritizes manual captions and normalizes segments', async t => {
  const requests = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/watch') {
      const player = {
        videoDetails: { title: '一个带有 } 的标题' },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [
          { baseUrl: 'https://www.youtube.com/api/timedtext?lang=en', languageCode: 'en', kind: 'asr' },
          { baseUrl: 'https://www.youtube.com/api/timedtext?lang=zh-Hans', languageCode: 'zh-Hans' },
        ] } },
      };
      return new Response(`<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`);
    }
    assert.equal(url.searchParams.get('lang'), 'zh-Hans');
    assert.equal(url.searchParams.get('fmt'), 'json3');
    return Response.json({ events: [
      { segs: [{ utf8: '字幕\n' }, { utf8: '内容 ' }] },
      { segs: [{ utf8: '字幕 内容' }] },
      { segs: [{ utf8: '第二句' }] },
    ] });
  });
  const result = await getTranscript(sampleId, undefined, signal);
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(result.transcript, '字幕 内容\n第二句');
  assert.equal(result.title, '一个带有 } 的标题');
});

test('uses native provider fallback and limits the internal fixture to the example ID', async t => {
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.youtube.com') return new Response(null, { status: 403 });
    assert.equal(url.hostname, 'api.supadata.ai');
    assert.equal(url.searchParams.get('mode'), 'native');
    return Response.json({ content: '原有字幕', lang: 'zh' });
  });
  assert.equal((await getTranscript('AAAAAAAAAAA', 'test-provider', signal)).source, 'supadata');
  assert.equal((await getTranscript(sampleId, undefined, signal)).source, 'sample');
  await assert.rejects(getTranscript('AAAAAAAAAAA', undefined, signal), /无法取得/);
});

test('forwards Gemini deltas and keeps generation requirements in the input', async t => {
  const input = { instructions: '写给产品经理', transcript: '字幕文本' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.match(url, /:streamGenerateContent\?alt=sse$/);
    assert.equal(JSON.parse(String(init.body)).contents[0].parts[0].text, JSON.stringify(input));
    const sse = [
      { content: { parts: [{ text: '推理', thought: true }, { text: '# 标题' }] } },
      { content: { parts: [{ text: '\n## 一节' }] }, finishReason: 'STOP' },
    ].map(candidate => `data: ${JSON.stringify({ candidates: [candidate] })}`).join('\r\n\r\n');
    return new Response(sse);
  });
  const output = [];
  for await (const delta of articleDeltas(env, input, signal)) output.push(delta);
  assert.deepEqual(output, ['# 标题', '\n## 一节']);
});

test('rejects a stream that closes before Gemini reports completion', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: {"candidates":[{"content":{"parts":[{"text":"部分正文"}]}}]}\n\n',
  ));
  const stream = articleDeltas(env, {}, signal);
  assert.equal((await stream.next()).value, '部分正文');
  await assert.rejects(stream.next(), /提前结束/);
});

test('requests and validates the six structured Gemini summary fields', async t => {
  const expected = { who: '人物', what: '事件', when: '时间', where: '场景', why: '原因', how: '方式' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.match(url, /:generateContent$/);
    const body = JSON.parse(String(init.body));
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(body.generationConfig.responseSchema.required, Object.keys(expected));
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(expected) }] } }] });
  });
  assert.deepEqual(await summarize(env, { transcript: '完整字幕', article: '整篇文章', section: { title: '本节' } }), expected);
});
