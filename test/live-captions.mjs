import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseCaptionExport } from '../src/server/caption-export.ts';
import { splitArticle, summaryFields, textLines } from '../src/shared.ts';

const [base, ...args] = process.argv.slice(2);
const useSupadata = args[0] === '--supadata';
const paths = useSupadata ? args.slice(1) : args;
if (!base || !paths.length) throw new Error('Usage: npm run test:live -- <app origin> [--supadata] <transcript.txt> [...]');
const origin = new URL(base).origin;
const expectedSource = useSupadata ? 'supadata' : 'imported';

function post(path, body) {
  return fetch(origin + path, {
    method: 'POST',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(130_000),
  });
}

const videoUrl = id => `https://www.youtube.com/watch?v=${id}`;
const cueTime = /^\s*\[((?:\d+:)?\d+:\d{2})\]\s*/;
const normalizeQuote = value => value.replace(cueTime, '')
  .normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const cueSeconds = line => cueTime.exec(line)?.[1].split(':').reduce((total, part) => total * 60 + Number(part), 0) ?? NaN;

function sameCaptionPassage(quote, reference) {
  const seconds = cueSeconds(quote);
  if (!Number.isFinite(seconds)) return false;
  const words = normalizeQuote(quote).split(' ').filter(Boolean);
  // Long excerpts can be cut mid-word by the renderer.
  if (quote.length === 180) words.pop();
  if (!words.length) return false;
  const nearby = reference.filter(cue => Math.abs(cue.seconds - seconds) <= 9).map(cue => cue.text).join(' ');
  if (` ${nearby} `.includes(` ${words.join(' ')} `)) return 'exact';
  if (words.length < 4) return false;

  // Allow minor caption-track differences only within the same time window.
  // Distance is measured against a contiguous span of the reference.
  const candidates = nearby.split(' ').filter(Boolean);
  let row = Array(candidates.length + 1).fill(0);
  for (const [index, word] of words.entries()) {
    const next = [index + 1];
    for (const [offset, candidate] of candidates.entries()) {
      next.push(Math.min(next[offset] + 1, row[offset + 1] + 1, row[offset] + Number(word !== candidate)));
    }
    row = next;
  }
  const limit = Math.min(2, Math.floor(words.length * 0.4));
  return row.some(distance => distance <= limit) ? 'variant' : false;
}

const fixtures = await Promise.all(paths.map(async path => {
  const captionExport = await readFile(path, 'utf8');
  const id = /^Video ID:\s*([\w-]{11})\s*$/m.exec(captionExport)?.[1];
  assert.ok(id, `Missing video ID in ${path}`);
  return { id, captionExport, reference: parseCaptionExport(captionExport, id) };
}));

const invalid = await post('/api/articles', { url: 'https://youtube.com.invalid/watch?v=dm8-gNin76c' });
assert.equal(invalid.status, 400);
const first = fixtures[0];
const wrongId = first.id === 'AAAAAAAAAAA' ? 'BBBBBBBBBBB' : 'AAAAAAAAAAA';
const mismatch = await post('/api/articles', { url: videoUrl(wrongId), captionExport: first.captionExport });
assert.equal(mismatch.status, 400);
assert.match((await mismatch.json()).error, /不匹配/);
console.log('Invalid links and mismatched caption IDs were rejected.');

for (const { id, captionExport, reference } of fixtures) {
  const response = await post('/api/articles', {
    url: videoUrl(id),
    ...(useSupadata ? {} : { captionExport }),
    instructions: '输出面向儿童的，最好是中文和英文都有的。',
  });
  assert.equal(response.status, 200, `${id} HTTP ${response.status}`);
  assert.match(response.headers.get('Content-Type'), /application\/x-ndjson/);
  const requestId = response.headers.get('X-Request-ID');
  let video;
  let done;
  let transcript;
  let chunks = 0;
  let markdown = '';
  for await (const line of textLines(response.body)) {
    const event = JSON.parse(line);
    if (event.type === 'error') throw new Error(`${id} [${requestId}] ${event.code ?? event.type}: ${event.message}`);
    if (event.type === 'source') video = event.video;
    if (event.type === 'captions') transcript = event.transcript;
    if (event.type === 'done') done = event;
    if (event.type === 'text') {
      markdown += event.delta;
      chunks++;
    }
  }
  assert.equal(video?.id, id);
  assert.equal(video?.source, expectedSource, `${id} [${requestId}] unexpected caption source`);
  assert.ok(transcript?.trim(), `${id} [${requestId}] missing full transcript`);
  if (!useSupadata) assert.equal(transcript, reference.transcript, `${id} [${requestId}] transcript changed during streaming`);
  if (reference.language) {
    assert.equal(video.language?.toLowerCase().split('-')[0], reference.language.toLowerCase().split('-')[0],
      `${id} [${requestId}] caption language did not match the source file`);
  }
  assert.ok(done && chunks > 1, `${id} did not return a complete stream`);
  const { sections } = splitArticle(markdown);
  assert.equal(sections.length, done.sectionCount);
  const referenceLines = reference.transcript.split('\n');
  const quotes = new Set(referenceLines.map(line => line.slice(0, 180)));
  const referenceCues = referenceLines.map(line => ({ seconds: cueSeconds(line), text: normalizeQuote(line) }));
  let quoteVariants = 0;

  for (const section of sections) {
    const body = section.body.split('原字幕片段')[0];
    assert.match(body, /\p{Script=Han}/u);
    assert.match(body, /[a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}/i);
    const evidence = section.body.split('\n').filter(line => line.startsWith('> ')).map(line => line.slice(2));
    assert.ok(evidence.length, `${id} [${requestId}] missing chapter evidence`);
    for (const line of evidence) {
      const matches = useSupadata ? sameCaptionPassage(line, referenceCues) : quotes.has(line);
      if (matches === 'variant') quoteVariants++;
      assert.ok(matches, `${id} [${requestId}] quote did not match the source file`);
    }
    const endpoint = `/api/runs/${done.runId}/sections/${section.id}/summary`;
    const summaryResponse = await post(endpoint);
    const payload = await summaryResponse.json();
    assert.equal(summaryResponse.status, 200, JSON.stringify(payload));
    assert.deepEqual(Object.keys(payload.summary).sort(), summaryFields.map(([key]) => key).sort());
    for (const value of Object.values(payload.summary)) assert.ok(typeof value === 'string' && value.trim());
    if (section.id === '1') {
      const cached = await post(endpoint);
      assert.equal(cached.status, 200);
      assert.deepEqual((await cached.json()).summary, payload.summary);
    }
  }
  const missing = await post(`/api/runs/${done.runId}/sections/99/summary`);
  assert.equal(missing.status, 404);
  console.log(JSON.stringify({ id, requestId, source: video.source, chapters: sections.length,
    textEvents: chunks, captionLines: transcript.split('\n').length, quoteVariants, summaries: 'passed' }));
}
