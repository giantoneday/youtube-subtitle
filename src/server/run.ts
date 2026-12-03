import { DurableObject } from 'cloudflare:workers';
import { retryable } from 'cloudflare:durable-objects';
import { splitArticle, type Summary, type Video } from '../shared.ts';
import { previewSummaries } from './demo.ts';
import { renderArticlePart, summarize, type ArticlePart, type GeminiEnv } from './gemini.ts';

const runLifetime = 24 * 60 * 60 * 1000;
type Context = { video: Video; transcript: string; article: string };
type SummaryResult = { summary: Summary } | { error: string; status: number };

export class ArticleRun extends DurableObject<GeminiEnv> {
  private readonly pending = new Map<string, Promise<Summary>>();

  async generatePart(input: { title: string; instructions: string }, lines: string[], part: ArticlePart) {
    return renderArticlePart(this.env, input, lines, part, AbortSignal.timeout(90_000));
  }

  async appendArticle(offset: number, delta: string) {
    await this.ctx.storage.transaction(async storage => {
      const current = await storage.get<string>('liveArticle') ?? (await storage.get<Context>('context'))?.article;
      if (current === undefined || current.length < offset) throw new Error('找不到上一次保存的章节。');
      if (current.length === offset) await storage.put('liveArticle', current + delta);
      else if (current.slice(offset, offset + delta.length) !== delta) throw new Error('已保存的章节与当前进度不一致。');
    });
  }

  async save(context: Context) {
    const expiresAt = Date.now() + runLifetime;
    await this.ctx.storage.transaction(async storage => {
      if (await storage.get('context')) {
        await storage.put('liveArticle', context.article);
        return;
      }
      await storage.put('context', { ...context, expiresAt });
      await storage.setAlarm(expiresAt);
    });
  }

  async summary(sectionId: string): Promise<SummaryResult> {
    const storage = this.ctx.storage;
    const context = await storage.get<Context & { expiresAt: number }>('context');
    if (!context || context.expiresAt <= Date.now()) return { error: '本次生成记录已过期，请重新生成文章。', status: 404 };
    const article = await storage.get<string>('liveArticle') ?? context.article;
    const section = splitArticle(article).sections.find(item => item.id === sectionId);
    if (!section) return { error: '找不到这个章节。', status: 404 };

    const key = `summary:${sectionId}`;
    const existing = await storage.get<Summary>(key);
    if (existing) return { summary: existing };
    if (context.video.source === 'preview') return { summary: previewSummaries[sectionId] };

    let request = this.pending.get(key);
    if (!request) {
      request = (async () => {
        const summary = await summarize(this.env, {
          transcript: context.transcript,
          article,
          section,
        });
        if (context.expiresAt > Date.now()) await storage.put(key, summary);
        return summary;
      })().finally(() => this.pending.delete(key));
      this.pending.set(key, request);
    }
    return { summary: await request };
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

retryable(ArticleRun.prototype.save);
retryable(ArticleRun.prototype.appendArticle);
