import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { formatArticleExport, formatCaptionExport, maxCaptionFileBytes, sampleUrl, splitArticle, summaryFields, textLines, videoId, type ArticleEvent, type Summary, type Video } from '../shared.ts';

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const form = element<HTMLFormElement>('form');
const url = element<HTMLInputElement>('video-url');
const instructions = element<HTMLTextAreaElement>('instructions');
const captionInput = element<HTMLInputElement>('caption-file');
const captionImport = element<HTMLDetailsElement>('caption-import');
const submit = element<HTMLButtonElement>('submit');
const cancel = element<HTMLButtonElement>('cancel');
const resultCancel = element<HTMLButtonElement>('result-cancel');
const preview = element<HTMLButtonElement>('preview');
const status = element('status');
const error = element('error');
const resultError = element('result-error');
const result = element('result');
const articleResult = element('article-result');
const articleDownload = document.querySelector<HTMLAnchorElement>('#article-download');
const captionPanel = element('caption-panel');
const captionText = element('caption-text');
const captionCount = element('caption-count');
const captionDownload = element<HTMLAnchorElement>('caption-download');
const title = element('article-title');
const intro = element('article-intro');
const sections = element('sections');
const toc = element('toc');
const tocHeading = document.getElementById('toc-heading');
const tocList = element('toc-list');
const watch = element<HTMLAnchorElement>('watch');
const source = element('source');
const generationModel = element('generation-model');
const generationProgress = element<HTMLProgressElement>('generation-progress');
const progressLabel = element('progress-label');

type SectionView = {
  heading: HTMLElement;
  link: HTMLAnchorElement;
  body: HTMLElement;
  markdown?: string;
  summary?: Summary;
  loading?: boolean;
  button: HTMLButtonElement;
};

const sectionViews: SectionView[] = [];
let article = '';
let previousIntro: string | undefined;
let runId = '';
let readySections = 0;
let active: AbortController | undefined;
let revision = 0;
let frame = 0;

function renderMarkdown(node: HTMLElement, markdown: string) {
  const html = marked.parse(markdown, { async: false });
  const contents = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['p', 'em', 'strong', 's', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'h3', 'h4', 'hr', 'br', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['start'],
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  if (contents) {
    for (const heading of contents.querySelectorAll('h3')) {
      const subheading = document.createElement('h4');
      subheading.append(...heading.childNodes);
      heading.replaceWith(subheading);
    }
    node.replaceChildren(contents);
  }
}

function addSection(id: string): SectionView {
  const section = document.createElement('section');
  section.id = `section-${id}`;
  section.className = 'article-section';
  const header = document.createElement('div');
  header.className = 'section-heading';
  const heading = document.createElement('h3');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'summary-button';
  button.textContent = '5W1H';
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', `summary-${id}`);
  const summary = document.createElement('div');
  summary.id = `summary-${id}`;
  summary.className = 'summary';
  summary.hidden = true;
  const body = document.createElement('div');
  body.className = 'article-body';
  header.append(heading, button);
  section.append(header, summary, body);
  sections.append(section);
  const link = document.createElement('a');
  link.href = `#${section.id}`;
  link.addEventListener('click', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    section.scrollIntoView({ block: 'start', behavior: 'instant' });
    history.replaceState(history.state, '', link.hash);
  });
  const item = document.createElement('li');
  item.append(link);
  tocList.append(item);
  const view: SectionView = { heading, link, button, body };

  button.addEventListener('click', async () => {
    summary.hidden = !summary.hidden;
    button.setAttribute('aria-expanded', String(!summary.hidden));
    if (summary.hidden || view.summary || !runId) return;

    const current = revision;
    view.loading = true;
    button.disabled = true;
    summary.setAttribute('aria-busy', 'true');
    summary.textContent = '正在生成本节总结…';
    try {
      const response = await fetch(`/api/runs/${runId}/sections/${id}/summary`, { method: 'POST' });
      const data = await response.json() as { summary?: Summary; error?: string };
      if (!response.ok || !data.summary) throw new Error(data.error || '总结生成失败。');
      const values = data.summary;
      if (current !== revision) return;
      const list = document.createElement('dl');
      for (const [key, label, translation] of summaryFields) {
        const term = document.createElement('dt');
        term.textContent = `${label} · ${translation}`;
        const description = document.createElement('dd');
        description.textContent = values[key];
        const row = document.createElement('div');
        row.append(term, description);
        list.append(row);
      }
      summary.replaceChildren(list);
      view.summary = values;
      updateArticleDownload();
    } catch (failure) {
      if (current !== revision) return;
      summary.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      const message = document.createElement('p');
      message.className = 'section-error';
      message.setAttribute('role', 'alert');
      message.textContent = failure instanceof Error ? failure.message : '总结生成失败。';
      section.querySelector('.section-error')?.remove();
      summary.after(message);
    } finally {
      if (current === revision) {
        view.loading = false;
        button.disabled = false;
        summary.removeAttribute('aria-busy');
        if (view.summary) section.querySelector('.section-error')?.remove();
      }
    }
  });
  return view;
}

function paint() {
  frame = 0;
  const parsed = splitArticle(article);
  title.textContent = parsed.title || '正在生成文章';
  if (previousIntro !== parsed.intro) {
    renderMarkdown(intro, parsed.intro);
    previousIntro = parsed.intro;
  }
  parsed.sections.forEach((section, index) => {
    const view = sectionViews[index] ?? (sectionViews[index] = addSection(section.id));
    view.heading.textContent = section.title;
    view.link.textContent = section.title;
    view.button.setAttribute('aria-label', `${section.title}的 5W1H 总结`);
    view.button.disabled = view.loading || index >= readySections;
    view.button.title = index < readySections ? '' : active ? '章节保存后即可查看总结' : '章节总结暂不可用';
    if (view.markdown !== section.body) {
      renderMarkdown(view.body, section.body);
      view.markdown = section.body;
    }
  });
  if (tocHeading) tocHeading.textContent = `文章目录 · ${parsed.sections.length} 章`;
  toc.hidden = parsed.sections.length === 0;
}

function setBusy(busy: boolean) {
  submit.disabled = busy;
  preview.disabled = busy;
  cancel.hidden = !busy;
  resultCancel.hidden = !busy;
}

function showResult() {
  if (!result.hidden) return;
  result.hidden = false;
  result.scrollIntoView({ block: 'start', behavior: 'instant' });
}

function clearDownload(link: HTMLAnchorElement) {
  if (!link.hasAttribute('href')) return;
  URL.revokeObjectURL(link.href);
  link.removeAttribute('href');
}

function updateArticleDownload() {
  if (!articleDownload || !runId) return;
  clearDownload(articleDownload);
  const markdown = formatArticleExport(article, sectionViews.map(view => view.summary));
  articleDownload.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  articleDownload.hidden = false;
}

function showCaptions(video: Video, transcript: string) {
  const lines = transcript.split('\n').filter(line => line.trim());
  const lastTime = /^\[([\d:]+)\]/.exec(lines.at(-1) ?? '')?.[1];
  captionCount.textContent = `${lines.length} 行字幕${lastTime ? ` · 末条时间 ${lastTime}` : ''}`;
  captionText.textContent = transcript;
  captionText.scrollTop = 0;
  captionDownload.download = `youtube-${video.id}-transcript.txt`;
  captionDownload.href = URL.createObjectURL(new Blob([formatCaptionExport(video, transcript)], { type: 'text/plain;charset=utf-8' }));
  captionPanel.hidden = false;
  showResult();
}

async function generate(isPreview: boolean) {
  if (active) return;
  if (!isPreview && !videoId(url.value)) {
    url.setCustomValidity('请输入有效的 YouTube 视频链接。');
    url.reportValidity();
    return;
  }

  const controller = new AbortController();
  active = controller;
  revision++;
  runId = '';
  readySections = 0;
  let completedArticle = false;
  article = '';
  previousIntro = undefined;
  sectionViews.length = 0;
  tocList.replaceChildren();
  intro.replaceChildren();
  sections.replaceChildren();
  toc.hidden = true;
  result.hidden = true;
  articleResult.hidden = true;
  generationModel.hidden = true;
  generationModel.textContent = '';
  generationProgress.removeAttribute('value');
  generationProgress.removeAttribute('max');
  progressLabel.textContent = '正在生成正文与目录';
  captionPanel.hidden = true;
  captionText.textContent = '';
  clearDownload(captionDownload);
  if (articleDownload) {
    clearDownload(articleDownload);
    articleDownload.textContent = '下载全部章节';
    articleDownload.hidden = true;
  }
  error.hidden = true;
  resultError.hidden = true;
  title.textContent = '正在生成文章';
  status.textContent = '正在连接…';
  setBusy(true);

  try {
    const file = isPreview ? undefined : captionInput.files?.[0];
    if (file && file.size > maxCaptionFileBytes) throw new Error('字幕文件过大，请选择较短的视频。');
    const captionExport = file ? await file.text() : undefined;
    const response = await fetch('/api/articles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(isPreview ? { preview: true } : { url: url.value, instructions: instructions.value, captionExport }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const data = await response.json() as { error?: string };
      throw new Error(data.error || '文章生成失败，请重试。');
    }
    if (!response.body) throw new Error('无法读取生成结果。');
    let video: Video | undefined;
    for await (const line of textLines(response.body)) {
      if (!line) continue;
      const event = JSON.parse(line) as ArticleEvent;
      switch (event.type) {
        case 'status':
          status.textContent = event.message + '…';
          break;
        case 'source':
          video = event.video;
          source.textContent = event.video.source === 'preview' ? '示例预览'
            : event.video.source === 'sample' ? '内置示例素材'
              : event.video.source === 'imported' ? '导入原字幕 · 已核对视频 ID'
              : [event.video.source === 'webshare' ? '原字幕（Webshare）'
                : event.video.source === 'supadata' ? '原字幕（Supadata）' : '视频字幕', event.video.language].filter(Boolean).join(' · ');
          watch.href = `https://www.youtube.com/watch?v=${event.video.id}`;
          watch.title = event.video.title;
          if (articleDownload) articleDownload.download = `youtube-${event.video.id}-article.md`;
          break;
        case 'captions':
          if (video) showCaptions(video, event.transcript);
          break;
        case 'models':
          generationModel.textContent = `由 ${event.providers.join(' 与 ')} 生成`;
          generationModel.hidden = !event.providers.length;
          break;
        case 'progress':
          if (event.total > 1) {
            generationProgress.max = event.total;
            generationProgress.value = event.completed;
            progressLabel.textContent = `正文与目录 · 已完成 ${event.completed}/${event.total} 段`;
          }
          break;
        case 'checkpoint':
          runId = event.runId;
          readySections = event.sectionCount;
          if (articleDownload) articleDownload.textContent = '下载已完成章节';
          cancelAnimationFrame(frame);
          paint();
          updateArticleDownload();
          break;
        case 'heartbeat':
          break;
        case 'text':
          if (!article) {
            articleResult.hidden = false;
            showResult();
          }
          article += event.delta;
          if (!frame) frame = requestAnimationFrame(paint);
          break;
        case 'done':
        case 'partial':
          runId = event.runId;
          readySections = event.sectionCount;
          if (event.type === 'done') {
            completedArticle = true;
            if (articleDownload) articleDownload.textContent = '下载全部章节';
            status.textContent = `${isPreview ? '示例已就绪' : '生成完成'} · ${event.sectionCount} 个章节`;
            generationProgress.value = generationProgress.max;
            progressLabel.textContent = `目录已就绪 · ${event.sectionCount} 章`;
          } else {
            if (articleDownload) articleDownload.textContent = '下载已完成章节';
            progressLabel.textContent = `生成中断 · 已保存 ${event.sectionCount} 章，可查看 5W1H`;
          }
          cancelAnimationFrame(frame);
          paint();
          updateArticleDownload();
          if (event.type === 'done') return;
          break;
        case 'error':
          if (event.code === 'CAPTIONS_UNAVAILABLE') captionImport.open = true;
          throw new Error(event.message);
      }
    }
    throw new Error('生成连接提前结束，请重试。');
  } catch (failure) {
    if (controller.signal.aborted) {
      status.textContent = article ? '已停止 · 以下为已生成的部分'
        : captionPanel.hidden ? '已停止生成' : '已停止生成 · 可继续查看和下载字幕';
      if (!result.hidden) {
        resultError.textContent = status.textContent;
        resultError.hidden = false;
      }
    } else {
      status.textContent = article ? '生成中断 · 以下为已生成的部分'
        : captionPanel.hidden ? '' : '文章生成中断 · 可查看和下载字幕';
      error.textContent = failure instanceof Error ? failure.message : '文章生成失败，请重试。';
      error.hidden = false;
      if (!result.hidden) {
        resultError.textContent = error.textContent;
        resultError.hidden = false;
      }
    }
  } finally {
    cancelAnimationFrame(frame);
    frame = 0;
    active = undefined;
    if (article && !completedArticle) paint();
    if (!completedArticle) {
      const state = controller.signal.aborted ? '生成已停止' : '生成已中断';
      progressLabel.textContent = readySections ? `${state} · 已保存 ${readySections} 章，可查看 5W1H` : state;
      if (!generationProgress.hasAttribute('value')) generationProgress.value = 0;
    }
    setBusy(false);
  }
}

url.addEventListener('input', () => url.setCustomValidity(''));
instructions.addEventListener('input', () => {
  element('count').textContent = `${instructions.value.length} / 1000`;
});
form.addEventListener('submit', event => {
  event.preventDefault();
  void generate(false);
});
element('fill-sample').addEventListener('click', () => {
  url.value = sampleUrl;
  url.setCustomValidity('');
  url.focus();
});
preview.addEventListener('click', () => void generate(true));
cancel.addEventListener('click', () => active?.abort());
resultCancel.addEventListener('click', () => active?.abort());
