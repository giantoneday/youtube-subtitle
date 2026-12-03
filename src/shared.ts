export const sampleId = 'xRh2sVcNXQ8';
export const sampleUrl = `https://www.youtube.com/watch?v=${sampleId}`;
export const sampleTitle = 'Marc Andreessen 的 2026 年展望';
export const maxCaptionCharacters = 350_000;
export const maxCaptionFileBytes = 1_420_000;

export const summaryFields = [
  ['who', 'Who', '人物'], ['what', 'What', '事件'], ['when', 'When', '时间'],
  ['where', 'Where', '场景'], ['why', 'Why', '原因'], ['how', 'How', '方式'],
] as const;

export type Summary = Record<(typeof summaryFields)[number][0], string>;
export type ArticleProvider = 'DeepSeek' | 'Gemini';
export type Video = {
  id: string;
  title: string;
  source: 'youtube' | 'webshare' | 'supadata' | 'imported' | 'sample' | 'preview';
  language?: string;
};

export type ArticleEvent =
  | { type: 'status'; message: string }
  | { type: 'source'; video: Video }
  | { type: 'captions'; transcript: string }
  | { type: 'models'; providers: ArticleProvider[] }
  | { type: 'progress'; completed: number; total: number }
  | { type: 'heartbeat' }
  | { type: 'checkpoint'; runId: string; sectionCount: number }
  | { type: 'text'; delta: string }
  | { type: 'done'; runId: string; sectionCount: number }
  | { type: 'partial'; runId: string; sectionCount: number }
  | { type: 'error'; message: string; code?: 'CAPTIONS_UNAVAILABLE' };

export function formatCaptionExport(video: Pick<Video, 'id' | 'language'>, transcript: string) {
  const metadata = ['YouTube transcript', `Video ID: ${video.id}`];
  if (video.language && /^[a-z]{2,8}(?:-[a-z0-9]{2,8})*$/i.test(video.language)) {
    metadata.push(`Language: ${video.language}`);
  }
  return `${metadata.join('\n')}\n\n${transcript}\n`;
}

export function videoId(input: string): string | null {
  try {
    const url = new URL(input.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const path = url.pathname.split('/').filter(Boolean);
    let id: string | null | undefined;
    if (url.hostname === 'youtu.be' && path.length === 1) id = path[0];
    if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'www.youtube-nocookie.com'].includes(url.hostname)) {
      if (url.pathname === '/watch') id = url.searchParams.get('v');
      if (path.length === 2 && ['shorts', 'live', 'embed'].includes(path[0])) id = path[1];
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function splitArticle(markdown: string) {
  let title = '';
  let intro = '';
  const sections: { id: string; title: string; body: string }[] = [];
  let section: (typeof sections)[number] | undefined;
  let fence = '';

  for (const line of markdown.split(/\r?\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = '';
    } else if (!fence) {
      const heading = /^(#{1,2})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
      if (heading?.[1] === '#' && !title && !section) {
        title = heading[2];
        continue;
      }
      if (heading?.[1] === '##') {
        section = { id: String(sections.length + 1), title: heading[2], body: '' };
        sections.push(section);
        continue;
      }
    }
    if (section) section.body += line + '\n';
    else intro += line + '\n';
  }
  return { title, intro: intro.trim(), sections };
}

export function formatArticleExport(markdown: string, summaries: readonly (Summary | undefined)[]) {
  if (!summaries.some(Boolean)) return markdown.trimEnd() + '\n';
  const { title, intro, sections } = splitArticle(markdown);
  const blocks = [`# ${title}`];
  if (intro) blocks.push(intro);
  for (const [index, section] of sections.entries()) {
    blocks.push(`## ${section.title}`);
    const summary = summaries[index];
    if (summary) {
      const items = summaryFields.map(([key, label, translation]) => {
        const value = summary[key].replace(/\s+/g, ' ').replace(/[\\`*_\[\]<>]/g, '\\$&');
        return `- **${label} · ${translation}**：${value}`;
      });
      blocks.push('#### 5W1H\n\n' + items.join('\n'));
    }
    blocks.push(section.body.replace(/^\n+|\n+$/g, ''));
  }
  return blocks.join('\n\n') + '\n';
}

export async function* textLines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let end = pending.indexOf('\n');
      while (end !== -1) {
        yield pending.slice(0, end).replace(/\r$/, '');
        pending = pending.slice(end + 1);
        end = pending.indexOf('\n');
      }
    }
    pending += decoder.decode();
    if (pending) yield pending.replace(/\r$/, '');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
