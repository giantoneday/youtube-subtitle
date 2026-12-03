import type { Transcript } from './subtitles.ts';
import { maxCaptionCharacters } from '../shared.ts';

export function parseCaptionExport(file: string, expectedId: string): Transcript {
  if (file.length > maxCaptionCharacters) throw new Error('字幕文件超出 35 万字符。');
  const [header, ...lines] = file.trim().split(/\r?\n/);
  if (header.trim() !== 'YouTube transcript') throw new Error('请选择带视频 ID 的 YouTube 转录导出 TXT。');
  const contentStart = lines.findIndex(line => /^\s*\[/.test(line));
  const metadata = contentStart < 0 ? lines : lines.slice(0, contentStart);
  const ids = metadata.flatMap(line => /^Video ID:\s*(\S+)\s*$/.exec(line)?.[1] ?? []);
  if (ids.length !== 1 || ids[0] !== expectedId) throw new Error('字幕文件的视频 ID 与表单中的链接不匹配。');
  const language = metadata.flatMap(line => /^Language:\s*([a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})*)\s*$/.exec(line)?.[1] ?? [])[0];
  const cues = contentStart < 0 ? [] : lines.slice(contentStart).filter(line => line.trim());
  if (!cues.length || cues.some(line => !/^\s*\[(?:\d+:)?\d+:\d{2}\]\s*\S/.test(line))) {
    throw new Error('字幕文件没有有效的带时间戳字幕。');
  }
  return { id: expectedId, title: 'YouTube 视频', language, source: 'imported', transcript: cues.map(line => line.trim()).join('\n') };
}

export async function addYoutubeTitle(source: Transcript, signal: AbortSignal): Promise<Transcript> {
  const query = new URLSearchParams({ url: `https://www.youtube.com/watch?v=${source.id}`, format: 'json' });
  try {
    const response = await fetch(`https://www.youtube.com/oembed?${query}`, {
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(2_500)]),
    });
    if (response.ok) {
      const data = await response.json<{ title?: string; provider_name?: string }>();
      if (data.provider_name === 'YouTube' && typeof data.title === 'string' && data.title.trim()) {
        return { ...source, title: data.title.trim().slice(0, 300) };
      }
    }
  } catch {
    signal.throwIfAborted();
  }
  return source;
}
