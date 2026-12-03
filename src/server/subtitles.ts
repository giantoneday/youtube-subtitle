import type { Video } from '../shared.ts';

export type Transcript = Video & { transcript: string };
export type TranscriptEnv = { SUPADATA_API_KEY?: string };
export class CaptionsUnavailable extends Error {}
type Track = { baseUrl: string; languageCode: string; kind?: string };
type Player = {
  videoDetails?: { videoId?: string; title?: string };
  playabilityStatus?: { status?: string; reason?: string };
  captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: Track[] } };
};

type YoutubeFetch = (url: URL, signal: AbortSignal) => Promise<Response>;
type YoutubeResult = { transcript?: Transcript; challenged?: boolean; emptyTrack?: boolean; detail?: string };
type TranscriptOptions = { proxy?: YoutubeFetch; status?: (message: string) => void };
const directFetch: YoutubeFetch = (url, signal) => fetch(url, {
  headers: { 'Accept-Language': 'en-US,en;q=0.8' }, signal, redirect: 'manual',
});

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

function isChallenge(response: Response): boolean {
  const location = response.headers.get('Location');
  return response.status === 429 || (response.status >= 300 && response.status < 400
    && !!location && /\/sorry(?:[/?]|$)/i.test(location));
}

const isVerificationPage = (html: string) => /unusual traffic|g-recaptcha/i.test(html);

async function youtube(id: string, source: 'youtube' | 'webshare', request: YoutubeFetch, signal: AbortSignal): Promise<YoutubeResult> {
  const response = await request(new URL(`https://www.youtube.com/watch?v=${id}&hl=en`), signal);
  if (isChallenge(response)) return { challenged: true, detail: `watch HTTP ${response.status}` };
  if (!response.ok && response.status !== 403 && response.status !== 503) return { detail: `watch HTTP ${response.status}` };
  const html = await response.text();
  const player = playerResponse(html);
  if (player?.videoDetails?.videoId && player.videoDetails.videoId !== id) {
    return { detail: 'watch response video ID mismatch' };
  }
  const reason = player?.playabilityStatus?.reason ?? '';
  const challenged = /confirm you.{0,12}(?:human|not a bot)|unusual traffic|captcha/i.test(reason)
    || (!player && isVerificationPage(html));
  if (!response.ok) return { challenged, detail: `watch HTTP ${response.status}` };
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const rank = (track: Track) => (track.kind === 'asr' ? 4 : 0) + (/^zh\b/.test(track.languageCode) ? 0 : /^en\b/.test(track.languageCode) ? 1 : 2);
  let emptyTrack = false;
  for (const track of [...tracks].sort((a, b) => rank(a) - rank(b)).slice(0, 3)) {
    let url: URL;
    try { url = new URL(track.baseUrl); } catch { continue; }
    if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/api/timedtext' || url.username || url.password) continue;
    if (url.searchParams.has('v') && url.searchParams.get('v') !== id) continue;
    url.searchParams.set('fmt', 'json3');
    const captions = await request(url, signal);
    if (isChallenge(captions)) return { challenged: true };
    const body = await captions.text();
    if (captions.headers.get('Content-Type')?.includes('text/html') && isVerificationPage(body)) return { challenged: true };
    if (!captions.ok) continue;
    if (!body.trim()) {
      emptyTrack = true;
      continue;
    }
    try {
      const transcript = normalizeCaptions(JSON.parse(body));
      if (transcript) return { transcript: { id, title: player?.videoDetails?.title || 'YouTube 视频', source, language: track.languageCode, transcript } };
    } catch {
      continue;
    }
  }
  return { challenged, emptyTrack, detail: `watch HTTP ${response.status}, player ${player?.playabilityStatus?.status ?? 'unavailable'}, ${tracks.length} tracks` };
}

async function supadata(id: string, key: string, signal: AbortSignal): Promise<Transcript | undefined> {
  const query = new URLSearchParams({
    url: `https://www.youtube.com/watch?v=${id}`, text: 'false', mode: 'native', lang: 'en',
  });
  const response = await fetch(`https://api.supadata.ai/v1/transcript?${query}`, {
    headers: { 'x-api-key': key }, signal, redirect: 'manual',
  });
  if (response.status !== 200) {
    console.warn('Supadata native transcript unavailable', { id, status: response.status });
    return;
  }
  const data = await response.json<{
    content?: Array<{ text?: unknown; offset?: unknown } | null>; lang?: string; videoId?: string;
  }>();
  if (data.videoId && data.videoId !== id) return;
  if (!Array.isArray(data.content)) return;
  const lines = [];
  for (const segment of data.content) {
    if (typeof segment?.text !== 'string' || typeof segment.offset !== 'number'
      || !Number.isFinite(segment.offset) || segment.offset < 0) continue;
    const text = segment.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const seconds = Math.floor(segment.offset / 1000);
    const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    lines.push(`[${time}] ${text}`);
  }
  if (!lines.length) return;
  return { id, title: 'YouTube 视频', source: 'supadata', language: data.lang, transcript: lines.join('\n') };
}

export async function getTranscript(
  id: string,
  env: TranscriptEnv,
  signal: AbortSignal,
  options: TranscriptOptions = {},
): Promise<Transcript> {
  const direct = await youtube(id, 'youtube', directFetch, AbortSignal.any([signal, AbortSignal.timeout(10_000)])).catch(() => undefined);
  signal.throwIfAborted();
  if (direct?.transcript) return direct.transcript;
  if (env.SUPADATA_API_KEY) {
    options.status?.('正在通过 Supadata 查找原字幕');
    const fallback = await supadata(id, env.SUPADATA_API_KEY, AbortSignal.any([signal, AbortSignal.timeout(12_000)])).catch(() => undefined);
    signal.throwIfAborted();
    if (fallback) return fallback;
  }
  if (options.proxy) console.info('Webshare fallback check', direct?.detail ?? 'direct request failed',
    { challenged: direct?.challenged === true, emptyTrack: direct?.emptyTrack === true });
  if (options.proxy && (direct?.challenged || direct?.emptyTrack)) {
    options.status?.(direct.challenged
      ? 'YouTube 返回验证或限流，正在通过 Webshare 重试字幕'
      : 'YouTube 字幕轨返回空内容，正在通过 Webshare 重试字幕');
    const proxied = await youtube(id, 'webshare', options.proxy, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
      .catch(error => {
        console.warn('Webshare subtitle request failed', error instanceof Error ? error.name : typeof error);
      });
    signal.throwIfAborted();
    if (proxied?.transcript) return proxied.transcript;
    options.status?.(proxied?.challenged
      ? 'Webshare 出口仍遇到 YouTube 验证，正在查找备用来源'
      : 'Webshare 未取得原字幕，正在查找备用来源');
  }
  throw new CaptionsUnavailable('暂时无法取得这支视频的 YouTube 原字幕。可以导入该视频的转录 TXT 后继续。');
}
