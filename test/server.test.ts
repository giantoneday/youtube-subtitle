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
  const result = await getTranscript(sampleId, env, signal);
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
  const noGemini = { GEMINI_MODEL: 'test-model' };
  assert.equal((await getTranscript('AAAAAAAAAAA', { ...noGemini, SUPADATA_API_KEY: 'test-provider' }, signal)).source, 'supadata');
  assert.equal((await getTranscript(sampleId, noGemini, signal)).source, 'sample');
  await assert.rejects(getTranscript('AAAAAAAAAAA', noGemini, signal), /无法取得/);
});

test('recovers a public video transcript when YouTube serves an anonymous login challenge', async t => {
  const id = 'dm8-gNin76c';
  const requests = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, 'manual', 'Use a redirect mode supported by Workers');
    const url = new URL(String(input));
    if (url.hostname === 'www.youtube.com') {
      return new Response('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};</script>');
    }
    assert.equal(url.hostname, 'generativelanguage.googleapis.com');
    assert.match(url.pathname, /:generateContent$/);
    const payload = JSON.parse(String(init?.body));
    assert.ok(payload.contents[0].parts.some((part: { fileData?: { fileUri: string } }) =>
      part.fileData?.fileUri === `https://www.youtube.com/watch?v=${id}`));
    return Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"transcript":"Action. Are you in the fast lane?"}' }] } }],
    });
  });
  const source = await getTranscript(id, env, signal);
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(source.source, 'gemini');
  assert.equal(source.transcript, 'Action. Are you in the fast lane?');
});

test('retries the video page and original subtitle track through Webshare after a verification page', async t => {
  const id = 'dm8-gNin76c';
  const player = { videoDetails: { title: 'Video' }, captions: { playerCaptionsTracklistRenderer: {
    captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?lang=en', languageCode: 'en' }],
  } } };
  const direct = t.mock.method(globalThis, 'fetch', async () =>
    new Response('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you’re not a bot"}};</script>'));
  const proxy = t.mock.fn(async (url: URL) => {
    if (url.pathname === '/watch') {
      assert.equal(url.searchParams.get('v'), id);
      return new Response(`<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`);
    }
    assert.equal(url.pathname, '/api/timedtext');
    assert.equal(url.searchParams.get('fmt'), 'json3');
    return Response.json({ events: [{ segs: [{ utf8: '原字幕' }] }] });
  });
  const messages: string[] = [];
  const result = await getTranscript(id, env, signal, { proxy, status: message => messages.push(message) });
  assert.equal(direct.mock.callCount(), 1);
  assert.equal(proxy.mock.callCount(), 2);
  assert.equal(result.source, 'webshare');
  assert.equal(result.transcript, '原字幕');
  assert.match(messages[0], /Webshare/);
});

test('skips Webshare for private videos with no public verification prompt', async t => {
  t.mock.method(globalThis, 'fetch', async () =>
    new Response('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"This video is private"}};</script>'));
  const proxy = t.mock.fn(async () => new Response());
  await assert.rejects(getTranscript('AAAAAAAAAAA', { GEMINI_MODEL: 'test-model' }, signal, { proxy }), /无法取得/);
  assert.equal(proxy.mock.callCount(), 0);
});

test('retries when a listed subtitle track returns an empty successful response', async t => {
  const player = '<script>var ytInitialPlayerResponse = {"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext","languageCode":"en"}]}}};</script>';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
    new Response(new URL(String(input)).pathname === '/watch' ? player : ''));
  const proxy = t.mock.fn(async (url: URL) => url.pathname === '/watch' ? new Response(player)
    : Response.json({ events: [{ segs: [{ utf8: '真实字幕' }] }] }));
  const messages: string[] = [];
  const result = await getTranscript('dm8-gNin76c', env, signal, { proxy, status: message => messages.push(message) });
  assert.equal(proxy.mock.callCount(), 2);
  assert.equal(result.source, 'webshare');
  assert.match(messages[0], /字幕轨返回空内容/);
});

test('uses Gemini when YouTube also challenges the Webshare request', async t => {
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    if (new URL(String(input)).hostname === 'www.youtube.com') return new Response(null, { status: 429 });
    return Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"transcript":"Spoken text."}' }] } }],
    });
  });
  const proxy = t.mock.fn(async () => new Response(null, { status: 303, headers: { Location: 'https://www.google.com/sorry/index' } }));
  const messages: string[] = [];
  const result = await getTranscript('dm8-gNin76c', env, signal, { proxy, status: message => messages.push(message) });
  assert.equal(proxy.mock.callCount(), 1);
  assert.equal(result.source, 'gemini');
  assert.ok(messages.some(message => message.includes('仍遇到 YouTube 验证')));
});

test('forwards Gemini deltas and keeps generation requirements in the input', async t => {
  const input = { instructions: '写给产品经理', transcript: '字幕文本' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.match(url, /:streamGenerateContent\?alt=sse$/);
    const payload = JSON.parse(String(init.body));
    assert.equal(payload.contents[0].parts[0].text, JSON.stringify(input));
    assert.match(payload.systemInstruction.parts[0].text, /中英双语/);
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
