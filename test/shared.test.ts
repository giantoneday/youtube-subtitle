import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sampleId, sampleUrl, splitArticle, textLines, videoId } from '../src/shared.ts';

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
