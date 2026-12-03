import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatArticleExport, sampleId, sampleUrl, splitArticle, textLines, videoId, type Summary } from '../src/shared.ts';

test('recognizes YouTube URL forms and rejects lookalike hosts', () => {
  for (const url of [
    sampleUrl,
    `https://youtu.be/${sampleId}?si=example`,
    `https://m.youtube.com/shorts/${sampleId}`,
    `https://www.youtube-nocookie.com/embed/${sampleId}`,
    `https://www.youtube.com/live/${sampleId}`,
  ]) assert.equal(videoId(url), sampleId);

  for (const url of [
    `https://www.youtube.com.attacker.test/watch?v=${sampleId}`,
    `https://www.youtube.com@other.test/watch?v=${sampleId}`,
    'https://www.youtube.com/watch?v=123',
  ]) assert.equal(videoId(url), null);
});

test('sections have stable IDs and ignore headings inside fences', () => {
  const input = ['# 主标题', '导语', '## 相同的小节', '```', '## 代码', '```', '正文', '## 相同的小节', '第二节'].join('\r\n');
  const article = splitArticle(input);
  assert.equal(article.title, '主标题');
  assert.equal(article.intro, '导语');
  assert.deepEqual(article.sections.map(section => section.id), ['1', '2']);
  assert.match(article.sections[0].body, /## 代码/);
  assert.match(article.sections[1].body, /第二节/);
});

test('exports every chapter in order and attaches only the available chapter summaries', () => {
  const article = '# 主标题\n\n导语\n\n## 同名章节\n\n### 小标题\n\n中文正文。\n\nEnglish text.\n\n> [0:05] original text\n\n## 同名章节\n\n下一章正文。\n';
  const summary: Summary = { who: '嘉宾', what: '仅第二章的总结', when: '时间', where: '地点', why: '原因', how: '方式' };
  assert.equal(formatArticleExport(article, []), article);
  const exported = splitArticle(formatArticleExport(article, [undefined, summary]));
  assert.equal(exported.title, '主标题');
  assert.equal(exported.intro, '导语');
  assert.equal(exported.sections.length, 2);
  assert.match(exported.sections[0].body, /### 小标题[\s\S]*English text\.[\s\S]*> \[0:05\] original text/);
  assert.doesNotMatch(exported.sections[0].body, /5W1H/);
  assert.match(exported.sections[1].body, /#### 5W1H[\s\S]*仅第二章的总结[\s\S]*下一章正文/);
  assert.equal(exported.sections[1].body.match(/^- \*\*/gm)?.length, 6);
});

test('reassembles lines across split UTF-8 characters and CRLF', async () => {
  const bytes = new TextEncoder().encode('第一行\r\n\r\n第二行\n末行');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const output = [];
  for await (const line of textLines(stream)) output.push(line);
  assert.deepEqual(output, ['第一行', '', '第二行', '末行']);
});
