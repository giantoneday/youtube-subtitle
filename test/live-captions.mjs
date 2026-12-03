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
const normalizeQuote = value => value
  .replace(/^\s*\[(?:\d+:)?\d+:\d{2}\]\s*/gm, '')
  .normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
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
  let chunks = 0;
  let markdown = '';
  for await (const line of textLines(response.body)) {
    const event = JSON.parse(line);
    if (event.type === 'error') throw new Error(`${id} [${requestId}] ${event.code ?? event.type}: ${event.message}`);
    if (event.type === 'source') video = event.video;
    if (event.type === 'done') done = event;
    if (event.type === 'text') {
      markdown += event.delta;
      chunks++;
    }
  }
  assert.equal(video?.id, id);
  assert.equal(video?.source, expectedSource, `${id} [${requestId}] unexpected caption source`);
  if (reference.language) {
    assert.equal(video.language?.toLowerCase().split('-')[0], reference.language.toLowerCase().split('-')[0],
      `${id} [${requestId}] caption language did not match the source file`);
  }
  assert.ok(done && chunks > 1, `${id} did not return a complete stream`);
  const { sections } = splitArticle(markdown);
  assert.equal(sections.length, done.sectionCount);
  const quotes = new Set(reference.transcript.split('\n').map(line => line.slice(0, 180)));
  const normalizedReference = ` ${normalizeQuote(reference.transcript)} `;

  for (const section of sections) {
    const body = section.body.split('原字幕片段')[0];
    assert.match(body, /\p{Script=Han}/u);
    assert.match(body, /[a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}/i);
    const evidence = section.body.split('\n').filter(line => line.startsWith('> ')).map(line => line.slice(2));
    assert.ok(evidence.length, `${id} [${requestId}] missing chapter evidence`);
    for (const line of evidence) {
      const quote = normalizeQuote(line);
      // The article truncates long evidence at 180 characters, possibly mid-word.
      const snippet = line.length === 180 ? quote.replace(/\s+\S+$/, '') : quote;
      const matches = useSupadata
        ? snippet && normalizedReference.includes(` ${snippet} `)
        : quotes.has(line);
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
  console.log(JSON.stringify({ id, requestId, source: video.source, chapters: sections.length, textEvents: chunks, summaries: 'passed' }));
}
