import { sampleId, type Video } from '../shared.ts';
import { sample } from './demo.ts';

export type Transcript = Video & { transcript: string };
type Track = { baseUrl: string; languageCode: string; kind?: string };
type Player = {
  videoDetails?: { title?: string };
  captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: Track[] } };
};

function playerResponse(html: string): Player | undefined {
  const start = /\bytInitialPlayerResponse\s*=\s*(\{)/.exec(html);
  if (!start) return;
  const from = start.index + start[0].length - 1;
  let depth = 0;
  let quoted = false;
  for (let index = from; index < html.length; index++) {
    const char = html[index];
    if (quoted) {
      if (char === '\\') index++;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return JSON.parse(html.slice(from, index + 1));
  }
}

export function normalizeCaptions(data: { events?: { segs?: { utf8?: string }[] }[] }): string {
  const lines: string[] = [];
  for (const event of data.events ?? []) {
    const text = event.segs?.map(segment => segment.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
    if (text && text !== lines.at(-1)) lines.push(text);
  }
  return lines.join('\n');
}

async function youtube(id: string, signal: AbortSignal): Promise<Transcript | undefined> {
  const response = await fetch(`https://www.youtube.com/watch?v=${id}&hl=en`, {
    headers: { 'Accept-Language': 'en-US,en;q=0.8' }, signal, redirect: 'error',
  });
  if (!response.ok) return;
  const player = playerResponse(await response.text());
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const rank = (track: Track) => (track.kind === 'asr' ? 4 : 0) + (/^zh\b/.test(track.languageCode) ? 0 : /^en\b/.test(track.languageCode) ? 1 : 2);
  for (const track of [...tracks].sort((a, b) => rank(a) - rank(b)).slice(0, 3)) {
    const url = new URL(track.baseUrl);
    if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/api/timedtext' || url.username || url.password) continue;
    url.searchParams.set('fmt', 'json3');
    const captions = await fetch(url, { signal, redirect: 'error' });
    if (!captions.ok) continue;
    const data = await captions.json<Parameters<typeof normalizeCaptions>[0]>().catch(() => null);
    const transcript = data && normalizeCaptions(data);
    if (transcript) return { id, title: player?.videoDetails?.title || 'YouTube 视频', source: 'youtube', language: track.languageCode, transcript };
  }
}

async function supadata(id: string, key: string, signal: AbortSignal): Promise<Transcript | undefined> {
  const query = new URLSearchParams({
    url: `https://www.youtube.com/watch?v=${id}`, text: 'true', mode: 'native',
  });
  const response = await fetch(`https://api.supadata.ai/v1/transcript?${query}`, {
    headers: { 'x-api-key': key }, signal, redirect: 'error',
  });
  if (response.status !== 200) return;
  const data = await response.json<{ content?: string; lang?: string }>();
  const transcript = typeof data.content === 'string' ? data.content.trim() : '';
  if (!transcript) return;
  return { id, title: 'YouTube 视频', source: 'supadata', language: data.lang, transcript };
}

export async function getTranscript(id: string, providerKey: string | undefined, signal: AbortSignal): Promise<Transcript> {
  const direct = await youtube(id, AbortSignal.any([signal, AbortSignal.timeout(10_000)])).catch(() => undefined);
  signal.throwIfAborted();
  if (direct) return direct;
  if (providerKey) {
    const fallback = await supadata(id, providerKey, AbortSignal.any([signal, AbortSignal.timeout(12_000)])).catch(() => undefined);
    signal.throwIfAborted();
    if (fallback) return fallback;
  }
  if (id === sampleId) return sample;
  throw new Error('暂时无法取得这段视频的字幕。请确认视频公开且提供字幕，或试用内置示例。');
}
