import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { marked } from 'marked';
import { articleDeltas, summarize } from '../src/server/gemini.ts';
import { parseCaptionExport } from '../src/server/caption-export.ts';
import { getTranscript } from '../src/server/subtitles.ts';
import { formatCaptionExport, sampleId, splitArticle } from '../src/shared.ts';

const env = { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'test-model' };
const captionEnv = {};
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
  const result = await getTranscript(sampleId, captionEnv, signal);
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(result.transcript, '字幕 内容\n第二句');
  assert.equal(result.title, '一个带有 } 的标题');
});

test('keeps native provider captions as timestamped lines for article evidence', async t => {
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.youtube.com') return new Response(null, { status: 403 });
    assert.equal(url.hostname, 'api.supadata.ai');
    assert.equal(url.searchParams.get('mode'), 'native');
    assert.equal(url.searchParams.get('text'), 'false');
    assert.equal(url.searchParams.get('lang'), 'en');
    assert.equal(url.searchParams.get('url'), 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
    return Response.json({ content: [
      { text: '原有\n字幕', offset: 0 },
      { text: '第二句', offset: 62_500 },
      { text: '无效时间', offset: -1 },
      { text: '  ', offset: 64_000 },
    ], lang: 'zh' });
  });
  const proxy = t.mock.fn(async () => { throw new Error('The native transcript already succeeded'); });
  const result = await getTranscript('AAAAAAAAAAA', { SUPADATA_API_KEY: 'test-provider' }, signal, { proxy });
  assert.equal(proxy.mock.callCount(), 0);
  assert.equal(result.source, 'supadata');
  assert.equal(result.transcript, '[0:00] 原有 字幕\n[1:02] 第二句');
  await assert.rejects(getTranscript(sampleId, captionEnv, signal), /无法取得.*原字幕/);
});

test('rejects unavailable or mismatched native provider captions', async t => {
  let nativeResponse = () => new Response(null, { status: 206 });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
    new URL(String(input)).hostname === 'www.youtube.com' ? new Response(null, { status: 403 }) : nativeResponse());
  const env = { SUPADATA_API_KEY: 'test-provider' };
  await assert.rejects(getTranscript(sampleId, env, signal), /无法取得.*原字幕/);
  nativeResponse = () => Response.json({ content: [{ text: '另一支影片', offset: 0 }], videoId: 'AAAAAAAAAAA' });
  await assert.rejects(getTranscript(sampleId, env, signal), /无法取得.*原字幕/);
});

test('does not ask Gemini to invent a transcript when YouTube is blocked', async t => {
  const id = 'dm8-gNin76c';
  const requests = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, 'manual', 'Use a redirect mode supported by Workers');
    const url = new URL(String(input));
    assert.equal(url.hostname, 'www.youtube.com');
    return new Response('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};</script>');
  });
  await assert.rejects(getTranscript(id, captionEnv, signal), /无法取得.*原字幕/);
  assert.equal(requests.mock.callCount(), 1);
});

test('rejects a caption track explicitly associated with a different video', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(
    '<script>var ytInitialPlayerResponse = {"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=AAAAAAAAAAA","languageCode":"en"}]}}};</script>',
  ));
  await assert.rejects(getTranscript(sampleId, captionEnv, signal), /无法取得.*原字幕/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('accepts real export format and rejects a different ID, invalid cues, or empty input', () => {
  const header = `YouTube transcript\r\nVideo ID: ${sampleId}\r\nLanguage: en-US\r\nCaptions: auto-generated\r\n\r\n`;
  const exact = '[0:05] Hello, world.';
  const result = parseCaptionExport('\uFEFF' + header + exact, sampleId);
  assert.equal(result.source, 'imported');
  assert.equal(result.id, sampleId);
  assert.equal(result.language, 'en-US');
  assert.equal(result.transcript, exact);
  assert.throws(() => parseCaptionExport(header + exact, 'AAAAAAAAAAA'), /不匹配/);
  assert.throws(() => parseCaptionExport(header + '[0:05]', sampleId), /没有有效/);
  assert.throws(() => parseCaptionExport(header, sampleId), /没有有效/);
  assert.throws(() => parseCaptionExport('x'.repeat(350_001), sampleId), /超出/);
});

test('exports the entire timestamped transcript through its last cue', () => {
  const transcript = '[0:01] 开场\n[29:32] 中间\n[1:03:42] 最后一条';
  const file = formatCaptionExport({ id: sampleId, language: 'zh-Hans' }, transcript);
  const result = parseCaptionExport(file, sampleId);
  assert.equal(result.language, 'zh-Hans');
  assert.equal(result.transcript, transcript);
});

test('retries the video page and original subtitle track through Webshare after a verification page', async t => {
  const id = 'dm8-gNin76c';
  const player = { videoDetails: { title: 'Video' }, captions: { playerCaptionsTracklistRenderer: {
    captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?lang=en', languageCode: 'en' }],
  } } };
  const direct = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
    new URL(String(input)).hostname === 'api.supadata.ai' ? new Response(null, { status: 206 })
      : new Response('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you’re not a bot"}};</script>'));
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
  const result = await getTranscript(id, { SUPADATA_API_KEY: 'test-provider' }, signal, { proxy, status: message => messages.push(message) });
  assert.equal(direct.mock.callCount(), 2);
  assert.equal(proxy.mock.callCount(), 2);
  assert.equal(result.source, 'webshare');
  assert.equal(result.transcript, '原字幕');
  assert.match(messages[0], /Supadata/);
  assert.match(messages[1], /Webshare/);
});

test('skips Webshare for private videos with no public verification prompt', async t => {
  t.mock.method(globalThis, 'fetch', async () =>
    new Response('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"This video is private"}};</script>'));
  const proxy = t.mock.fn(async () => new Response());
  await assert.rejects(getTranscript('AAAAAAAAAAA', captionEnv, signal, { proxy }), /无法取得/);
  assert.equal(proxy.mock.callCount(), 0);
});

test('retries when a listed subtitle track returns an empty successful response', async t => {
  const player = '<script>var ytInitialPlayerResponse = {"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext","languageCode":"en"}]}}};</script>';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
    new Response(new URL(String(input)).pathname === '/watch' ? player : ''));
  const proxy = t.mock.fn(async (url: URL) => url.pathname === '/watch' ? new Response(player)
    : Response.json({ events: [{ segs: [{ utf8: '真实字幕' }] }] }));
  const messages: string[] = [];
  const result = await getTranscript('dm8-gNin76c', captionEnv, signal, { proxy, status: message => messages.push(message) });
  assert.equal(proxy.mock.callCount(), 2);
  assert.equal(result.source, 'webshare');
  assert.match(messages[0], /字幕轨返回空内容/);
});

test('fails closed when YouTube also challenges the Webshare request', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  const proxy = t.mock.fn(async () => new Response(null, { status: 303, headers: { Location: 'https://www.google.com/sorry/index' } }));
  const messages: string[] = [];
  await assert.rejects(getTranscript('dm8-gNin76c', captionEnv, signal, { proxy, status: message => messages.push(message) }), /无法取得.*原字幕/);
  assert.equal(proxy.mock.callCount(), 1);
  assert.ok(messages.some(message => message.includes('仍遇到 YouTube 验证')));
});

const articleInput = { title: '视频标题', transcript: '字幕文本', instructions: '面向儿童，中英双语' };
const sse = (candidates: object[]) =>
  candidates.map(candidate => `data: ${JSON.stringify({ candidates: [candidate] })}`).join('\r\n\r\n');

test('streams default dialogue with subtopics and attributed multi-paragraph turns', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const schema = JSON.parse(String(init.body)).generationConfig.responseSchema;
    assert.ok(schema.properties.sections.items.required.includes('turns'));
    const result = {
      title: 'The original English title', intro: '模型意外返回的导语', sections: [{
        heading: '行业趋势', evidence: [1], turns: [
          { topic: '收入变化', speaker: '主持人', body: '行业收入有什么变化？' },
          { topic: '', speaker: '嘉宾*', body: '收入有所增长。\n\n增速因市场而异。' },
          { topic: '定价方式', speaker: '嘉宾*', body: '一些公司按用量计费。' },
        ],
      }],
    };
    return new Response(sse([{ content: { parts: [{ text: JSON.stringify(result) }] }, finishReason: 'STOP' }]));
  });
  let result = '';
  for await (const delta of articleDeltas(env, { ...articleInput, instructions: '' }, signal)) result += delta;
  const parsed = splitArticle(result);
  assert.equal(parsed.title, '对话：行业趋势');
  assert.equal(parsed.intro, '');
  assert.equal(parsed.sections.length, 1);
  assert.match(parsed.sections[0].body, /### 收入变化\n\n\*\*主持人：\*\* 行业收入有什么变化？/);
  assert.ok(parsed.sections[0].body.includes('**嘉宾\\*：** 收入有所增长。\n\n增速因市场而异。'));
  assert.match(parsed.sections[0].body, /### 定价方式[\s\S]*> 字幕文本/);
});

const longDialogue = {
  ...articleInput,
  instructions: '',
  transcript: Array.from({ length: 32 }, (_, minute) => `[${minute}:00] 第 ${minute} 分钟的访谈内容`).join('\n'),
};

function mockDialoguePart(
  t: TestContext, coverTail: (start: number, attempt: number) => boolean,
  observed?: string[][], interrupt?: (start: number, attempt: number) => boolean,
) {
  const attempts = new Map<number, number>();
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const requestBody = JSON.parse(String(init.body));
    const input = JSON.parse(requestBody.contents[0].parts[0].text);
    const lines = input.transcript.split('\n');
    observed?.push(lines);
    const start = Number(/^1\. \[(\d+):\d{2}\]/.exec(lines[0])?.[1]);
    const attempt = (attempts.get(start) ?? 0) + 1;
    attempts.set(start, attempt);
    assert.deepEqual(requestBody.generationConfig.responseSchema.required, start === 0 ? ['title', 'sections'] : ['sections']);
    // The first request completes after later requests in its batch.
    if (start === 0) await new Promise(resolve => setTimeout(resolve, 10));
    const result = {
      ...(start === 0 ? { title: '访谈标题' } : {}), sections: [{
        heading: `第 ${start} 分钟开始`,
        turns: [{ topic: '讨论', speaker: '讲述者', body: '分段正文。' }],
        evidence: coverTail(start, attempt) ? [1, lines.length] : [1],
      }],
    };
    const content = { parts: [{ text: JSON.stringify(result) }] };
    if (interrupt?.(start, attempt)) return new Response(sse([{ content }, { error: { code: 503 } }]));
    return new Response(sse([{ content, finishReason: 'STOP' }]));
  });
  return attempts;
}

test('streams long dialogue in subtitle order and retries a part that omits its tail', async t => {
  const attempts = mockDialoguePart(t, (start, attempt) => start !== 26 || attempt === 2);
  const progress: number[] = [];
  const completed: number[] = [];
  const providers: string[] = [];
  let article = '';
  for await (const delta of articleDeltas(env, longDialogue, signal, part => progress.push(part.number),
    count => { completed.push(count); }, provider => providers.push(provider))) article += delta;
  assert.deepEqual(progress, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(completed, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(providers, Array(6).fill('Gemini'));
  assert.deepEqual(splitArticle(article).sections.map(section => section.title), [0, 6, 11, 16, 21, 26].map(minute => `第 ${minute} 分钟开始`));
  assert.equal(article.match(/^# /gm)?.length, 1);
  assert.match(article, /\[31:00\] 第 31 分钟的访谈内容/);
  assert.equal(attempts.get(26), 2);
});

test('preserves a literal newline split across model chunks inside a JSON string', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(sse([
    { content: { parts: [{ text: '{"title":"标题","intro":"导语","sections":[{"heading":"一节","body":"第一行' }] } },
    { content: { parts: [{ text: '\n第二行","english":"Source.","evidence":[1]}]}' }] }, finishReason: 'STOP' },
  ])));
  let article = '';
  for await (const delta of articleDeltas(env, articleInput, signal)) article += delta;
  assert.match(article, /第一行\n第二行/);
});

test('an interrupted long segment uses buffered Gemini on the final fallback', async t => {
  const routes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const deepseek = url.startsWith('https://api.deepseek.com/');
    const buffered = url.endsWith(':generateContent');
    const payload = JSON.parse(String(init.body));
    const input = JSON.parse(deepseek ? payload.messages[1].content : payload.contents[0].parts[0].text);
    const lines = input.transcript.split('\n');
    const start = Number(/^1\. \[(\d+):\d{2}\]/.exec(lines[0])?.[1]);
    const text = JSON.stringify({
      ...(start === 0 ? { title: '访谈标题' } : {}),
      sections: [{ heading: `第 ${start} 分钟开始`, turns: [{ topic: '讨论', speaker: '讲述者', body: '正文。' }], evidence: [1, lines.length] }],
    });
    const candidate = { content: { parts: [{ text }] }, finishReason: 'STOP' };
    if (start === 6) {
      routes.push(deepseek ? 'DeepSeek' : buffered ? 'Gemini JSON' : 'Gemini SSE');
      if (!buffered) return new Response('data: {"error":{"code":503}}\n\n');
    }
    if (deepseek) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n`);
    return buffered ? Response.json({ candidates: [candidate] }) : new Response(sse([candidate]));
  });
  let article = '';
  const providers: string[] = [];
  const configured = { ...env, MODEL_PROVIDER: 'deepseek' as const, DEEPSEEK_API_KEY: 'fixture-key' };
  for await (const delta of articleDeltas(configured, longDialogue, signal, undefined, undefined, provider => providers.push(provider))) {
    article += delta;
  }
  assert.deepEqual(routes, ['DeepSeek', 'DeepSeek', 'Gemini SSE', 'Gemini JSON']);
  assert.deepEqual(providers, ['DeepSeek', 'Gemini', 'DeepSeek', 'DeepSeek', 'DeepSeek', 'DeepSeek']);
  assert.equal(splitArticle(article).sections.length, 6);
});

test('retries an interrupted Gemini segment without duplicating its buffered chapter', async t => {
  const attempts = mockDialoguePart(t, () => true, undefined, (start, attempt) => start === 11 && attempt === 1);
  let article = '';
  for await (const delta of articleDeltas(env, longDialogue, signal)) article += delta;
  assert.equal(attempts.get(11), 2);
  const sections = splitArticle(article).sections;
  assert.equal(sections.length, 6);
  assert.equal(sections.filter(section => section.title === '第 11 分钟开始').length, 1);
});

test('does not emit a part with missing tail evidence after retry', async t => {
  const attempts = mockDialoguePart(t, start => start !== 26);
  let article = '';
  await assert.rejects(async () => {
    for await (const delta of articleDeltas(env, longDialogue, signal)) article += delta;
  }, /第 6\/6 段未完成.*未引用本段首尾的字幕/);
  assert.equal(splitArticle(article).sections.length, 5);
  assert.doesNotMatch(article, /第 26 分钟开始/);
  assert.equal(attempts.get(26), 2);
});

test('keeps a brief independent question and its answer in their own part', async t => {
  const observed: string[][] = [];
  mockDialoguePart(t, () => true, observed);
  const transcript = longDialogue.transcript.replace('[27:00]', [
    '[26:04] >> How has your view changed?',
    '[26:16] I have changed my mind recently.',
    '[26:24] >> Will you try this technique',
    '[26:29] when it becomes available?',
    '[26:34] No, the record of that technique is poor.',
    '[26:47] >> How do you stay grounded?',
    '[27:00]',
  ].join('\n'));
  for await (const _ of articleDeltas(env, { ...longDialogue, transcript }, signal)) { /* drain */ }
  assert.deepEqual(observed.find(lines => lines[0].includes('[26:24]')), [
    '1. [26:24] >> Will you try this technique',
    '2. [26:29] when it becomes available?',
    '3. [26:34] No, the record of that technique is poor.',
  ]);
});

test('keeps audience and bilingual requirements when generating every long-video part', async t => {
  const instructions = '生成面向中国老年人的中英文的版本。\n';
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    const input = JSON.parse(payload.contents[0].parts[0].text);
    const lines = input.transcript.split('\n');
    const first = lines[0].startsWith('1. [0:00]');
    assert.equal(input.instructions, instructions);
    assert.ok(payload.generationConfig.responseSchema.properties.sections.items.required.includes('english'));
    assert.match(payload.systemInstruction.parts[0].text, /english 提供意义一致的英文/);
    const result = {
      ...(first ? { title: '长视频访谈' } : {}),
      sections: [{heading: '章节', body: '中文正文。', english: 'English version.', evidence: [1, lines.length]}],
    };
    return new Response(sse([{ content: { parts: [{ text: JSON.stringify(result) }] }, finishReason: 'STOP' }]));
  });
  let article = '';
  for await (const delta of articleDeltas(env, { ...longDialogue, instructions }, signal)) article += delta;
  assert.equal(fetch.mock.callCount(), 6);
  assert.equal(splitArticle(article).sections.filter(section => /English version\./.test(section.body)).length, 6);
  assert.match(article, /\[31:00\] 第 31 分钟的访谈内容/);
});

test('keeps an explicit whole-article chapter limit in one generation request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    assert.match(JSON.parse(payload.contents[0].parts[0].text).transcript, /32\. \[31:00\]/);
    const result = {
      title: '简版', intro: '导语。', sections: [{heading: '唯一章节', body: '正文。', evidence: [1]}],
    };
    return new Response(sse([{ content: { parts: [{ text: JSON.stringify(result) }] }, finishReason: 'STOP' }]));
  });
  for await (const _ of articleDeltas(env, { ...longDialogue, instructions: '最多 1 章' }, signal)) { /* drain */ }
  assert.equal(fetch.mock.callCount(), 1);
});

test('streams structured bilingual sections with quotes from the submitted captions', async t => {
  const cues = [
    '[1:46] middle of the AI revolution. Mark, what',
    '[1:51] >> First of all, I I would say this is the',
    '[5:27] three years in um to, you know,',
  ];
  const input = { ...articleInput, transcript: cues.join('\n') };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.match(url, /:streamGenerateContent\?alt=sse$/);
    const payload = JSON.parse(String(init.body));
    assert.deepEqual(JSON.parse(payload.contents[0].parts[0].text), {
      ...input, transcript: cues.map((cue, index) => `${index + 1}. ${cue}`).join('\n'),
    });
    assert.equal(payload.generationConfig.responseMimeType, 'application/json');
    assert.equal(payload.generationConfig.responseSchema.properties.sections.maxItems, 1);
    assert.ok(payload.generationConfig.responseSchema.properties.sections.items.required.includes('english'));
    return new Response(sse([
      { content: { parts: [{ text: '推理', thought: true }, { text: '{"title":"标题","intro":"导语",' }] } },
      { content: { parts: [{ text: '"sections":[{"heading":"一节","body":"正文","english":"Read this part.","evidence":[1,2,3]}]}' }] }, finishReason: 'STOP' },
    ]));
  });
  const output = [];
  for await (const delta of articleDeltas(env, input, signal)) output.push(delta);
  assert.equal(output[0], '# 标题\n\n');
  assert.equal(output[1], '导语\n\n');
  assert.match(output[2], /## 一节[\s\S]*Read this part\./);
  const html = marked.parse(output[2], { async: false });
  assert.match(html, /<blockquote>\s*<p>\[1:46\][^<]+<\/p>\s*<p>\[1:51\][^<]+<\/p>\s*<p>\[5:27\][^<]+<\/p>\s*<\/blockquote>/);
});

test('refuses to stream a chapter with evidence outside this transcript', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(sse([
    { content: { parts: [{ text: '{"title":"标题","intro":"导语","sections":[{"heading":"一节","body":"正文","english":"Text.","evidence":[999]}]}' }] }, finishReason: 'STOP' },
  ])));
  const stream = articleDeltas(env, articleInput, signal);
  await assert.rejects(async () => { for await (const _ of stream) { /* drain */ } }, /未匹配/);
});

test('rejects a stream that closes before Gemini reports completion', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(sse([
    { content: { parts: [{ text: '{"title":"部分正文","intro":' }] } },
  ])));
  const stream = articleDeltas(env, articleInput, signal);
  assert.equal((await stream.next()).value, '# 部分正文\n\n');
  await assert.rejects(stream.next(), /提前结束/);
});

test('retries a Gemini 524 then sends the same input to the fallback model after a 503', async t => {
  let calls = 0;
  const request = t.mock.method(globalThis, 'fetch', async (_url: string, _init: RequestInit) => {
    if (++calls <= 2) return new Response(null, { status: calls === 1 ? 524 : 503 });
    return new Response(sse([
      { content: { parts: [{ text: '{"title":"标题","intro":"导语","sections":[{"heading":"一节","body":"正文","english":"Source.","evidence":[1]}]}' }] }, finishReason: 'STOP' },
    ]));
  });
  let result = '';
  const fallback = 'fallback-model';
  for await (const delta of articleDeltas({ ...env, GEMINI_FALLBACK_MODEL: fallback }, articleInput, signal)) result += delta;
  assert.equal(request.mock.callCount(), 3);
  assert.deepEqual(request.mock.calls.map(call => String(call.arguments[0]).split('/models/')[1]?.split(':')[0]),
    [env.GEMINI_MODEL, env.GEMINI_MODEL, fallback]);
  assert.equal(request.mock.calls[0].arguments[1]?.body, request.mock.calls[2].arguments[1]?.body);
  assert.match(result, /## 一节/);
});

test('uses DeepSeek after the Gemini request and one retry fail', async t => {
  const input = { ...articleInput, transcript: '[0:00] The video mentions a robot.' };
  const request = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).hostname === 'generativelanguage.googleapis.com') return new Response(null, { status: 503 });
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), 'Bearer ds-test-key');
    assert.equal(headers.has('x-goog-api-key'), false);
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'deepseek-flash');
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.deepEqual(JSON.parse(body.messages[1].content), { ...input, transcript: `1. ${input.transcript}` });
    return Response.json({ choices: [{
      finish_reason: 'stop',
      message: { content: JSON.stringify({
        sections: [{ heading: '机器人', body: '视频提到了机器人。', english: 'The video mentions a robot.', evidence: [1] }],
        intro: '视频简介',
        title: '标题',
      }) },
    }] });
  });
  let result = '';
  for await (const delta of articleDeltas({ ...env, DEEPSEEK_API_KEY: 'ds-test-key' }, input, signal)) result += delta;
  assert.deepEqual(request.mock.calls.map(call => new URL(String(call.arguments[0])).hostname),
    ['generativelanguage.googleapis.com', 'generativelanguage.googleapis.com', 'api.deepseek.com']);
  assert.match(result, /^# 标题\n\n视频简介\n\n## 机器人/);
  assert.match(result, /\n\nThe video mentions a robot\.\n\n原字幕片段\n\n> \[0:00\] The video mentions a robot\./);
});

test('streams completed chapters from DeepSeek first without waiting for completion', async t => {
  const encoder = new TextEncoder();
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const request = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(JSON.parse(String(init.body)).stream, true);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        const content = '{"sections":[{"heading":"一节","body":"正文","english":"Source.","evidence":["1",2,3,4,5]}],"intro":"导语","title":"标题"}';
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
      },
    }));
  });
  const input = { ...articleInput, transcript: '第一行\n第二行\n第三行\n第四行\n第五行' };
  const stream = articleDeltas({ ...env, MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'ds-test-key' }, input, signal);
  assert.match(String((await stream.next()).value), /^# 标题/);
  assert.match(String((await stream.next()).value), /^导语/);
  const chapter = String((await stream.next()).value);
  assert.match(chapter, /^## 一节[\s\S]*> 第一行\n>\n> 第三行\n>\n> 第五行/);
  streamController.enqueue(encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  streamController.close();
  assert.equal((await stream.next()).done, true);
  assert.equal(request.mock.callCount(), 1);
});

test('falls back to Gemini when the DeepSeek primary rejects its request', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://api.deepseek.com/chat/completions') return new Response(null, { status: 429 });
    return new Response(sse([
      { content: { parts: [{ text: '{"title":"标题","intro":"导语","sections":[{"heading":"一节","body":"正文","english":"Source.","evidence":[1]}]}' }] }, finishReason: 'STOP' },
    ]));
  });
  let result = '';
  const configured = { ...env, MODEL_PROVIDER: 'deepseek' as const, DEEPSEEK_API_KEY: 'ds-test-key' };
  for await (const delta of articleDeltas(configured, articleInput, signal)) result += delta;
  assert.deepEqual(request.mock.calls.map(call => new URL(String(call.arguments[0])).hostname),
    ['api.deepseek.com', 'generativelanguage.googleapis.com']);
  assert.match(result, /## 一节/);
});

test('does not retry or switch providers for a permanently invalid Gemini request', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 400 }));
  await assert.rejects(articleDeltas({ ...env, DEEPSEEK_API_KEY: 'ds-test-key' }, articleInput, signal).next(), /Gemini/);
  assert.equal(request.mock.callCount(), 1);
});

test('recovers with backup Gemini when DeepSeek rejects the key', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://api.deepseek.com/chat/completions') return new Response(null, { status: 401 });
    if (!url.includes('/backup-model:')) return new Response(null, { status: 503 });
    return new Response(sse([
      { content: { parts: [{ text: '{"title":"标题","intro":"导语","sections":[{"heading":"一节","body":"正文","english":"Source.","evidence":[1]}]}' }] }, finishReason: 'STOP' },
    ]));
  });
  let result = '';
  const configured = { ...env, DEEPSEEK_API_KEY: 'ds-invalid-key', GEMINI_FALLBACK_MODEL: 'backup-model' };
  for await (const delta of articleDeltas(configured, articleInput, signal)) result += delta;
  const providers = request.mock.calls.map(({ arguments: [url] }) => {
    const endpoint = new URL(String(url));
    return endpoint.pathname.split('/models/')[1]?.split(':')[0] ?? endpoint.hostname;
  });
  assert.deepEqual(providers, [env.GEMINI_MODEL, env.GEMINI_MODEL, 'api.deepseek.com', 'backup-model']);
  assert.match(result, /## 一节/);
});

test('reports a Gemini quota error without retrying it', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  await assert.rejects(articleDeltas(env, articleInput, signal).next(), /达到限额/);
  assert.equal(request.mock.callCount(), 1);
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
