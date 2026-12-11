import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  ContentType,
  EditDiffSummary,
  FinalizeDeckResult,
  FlywheelRetrievalResult,
  SourceArticle,
  StyleSampleExemplar,
  StyleSampleItem,
} from '@rcs/shared';
import { ArticlesService } from '../articles/articles.service';
import { newId } from '../common/id';
import { DecksService } from '../decks/decks.service';
import { PrismaService } from '../prisma/prisma.service';
import { buildExemplar, buildSampleSummary, computeEditDiff, extractKeywords, stripMarkdownNoise } from './edit-diff';
import { EmbeddingService } from './embedding.service';
import { retrieveStyleSamples, type StyleSampleCandidate } from './retriever';

@Injectable()
export class FlywheelService {
  private readonly logger = new Logger(FlywheelService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly decks: DecksService,
    private readonly articles: ArticlesService,
    private readonly embeddings: EmbeddingService,
  ) {}

  /**
   * 写闭环：定稿并沉淀样本。
   * 对比 deck.aiSnapshot 与当前人工精修终稿 blocks/cover，提炼 Edit Diff 偏好摘要与精简范例并入库。
   */
  async finalizeDeck(deckId: string, userId: string): Promise<FinalizeDeckResult> {
    const deck = await this.decks.get(deckId, userId);
    const activeBlocks = deck.blocks.filter((b) => !deck.disabledBlockIds.includes(b.id));
    if (!activeBlocks.length) {
      throw new BadRequestException('当前卡片稿还没有正文内容，无法沉淀样本');
    }

    const article = await this.articles.get(deck.articleId, userId);
    const editDiff = computeEditDiff(deck.aiSnapshot, deck.cover, activeBlocks);
    const keywords = extractKeywords(article.title, article.markdown, activeBlocks);
    const summary = buildSampleSummary(article, { ...deck, blocks: activeBlocks });
    const exemplar = buildExemplar(deck);

    const embeddingText = `${summary}\n关键词：${keywords.join(' ')}\n偏好：${editDiff.preferenceRules.join('；')}`;
    const vector = await this.embeddings.embed(embeddingText);
    const embeddingMode = vector ? 'vector' : 'lexical-fallback';

    const row = await this.prisma.styleSample.upsert({
      where: { deckId: deck.id },
      create: {
        id: newId('smp'),
        userId,
        deckId: deck.id,
        articleId: article.id,
        title: article.title,
        contentType: deck.contentType,
        themeId: deck.settings.themeId,
        keywords: keywords as unknown as Prisma.InputJsonValue,
        summary,
        editDiff: editDiff as unknown as Prisma.InputJsonValue,
        exemplar: exemplar as unknown as Prisma.InputJsonValue,
        embedding: vector ? (vector as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        embeddingModel: vector ? this.embeddings.model : null,
      },
      update: {
        title: article.title,
        contentType: deck.contentType,
        themeId: deck.settings.themeId,
        keywords: keywords as unknown as Prisma.InputJsonValue,
        summary,
        editDiff: editDiff as unknown as Prisma.InputJsonValue,
        exemplar: exemplar as unknown as Prisma.InputJsonValue,
        embedding: vector ? (vector as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        embeddingModel: vector ? this.embeddings.model : null,
      },
    });

    const totalSamples = await this.prisma.styleSample.count({ where: { userId } });
    this.logger.log(
      `沉淀风格样本 sample=${row.id} deck=${deckId} mode=${embeddingMode} rules=${editDiff.preferenceRules.length} total=${totalSamples}`,
    );

    return {
      sample: toStyleSampleItem(row),
      totalSamples,
      embeddingMode,
    };
  }

  async listSamples(userId: string, limit = 20): Promise<StyleSampleItem[]> {
    const rows = await this.prisma.styleSample.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
    return rows.map(toStyleSampleItem);
  }

  async removeSample(id: string, userId: string): Promise<{ ok: boolean }> {
    const existing = await this.prisma.styleSample.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('风格样本不存在');
    await this.prisma.styleSample.delete({ where: { id } });
    return { ok: true };
  }

  /**
   * 读闭环：按文章检索 Top-K 历史精修样本与高频改稿偏好。
   * 支持向量余弦混合检索，无 Embedding Key 时自动平滑降级为词法/标签混合检索，
   * 并强制执行相似度阈值过滤与字符预算截断。
   */
  async retrieveForArticle(
    userId: string,
    article: Pick<SourceArticle, 'title' | 'markdown'>,
    opts: { excludeDeckId?: string; topK?: number; maxChars?: number } = {},
  ): Promise<FlywheelRetrievalResult> {
    const candidates = await this.loadCandidates(userId);
    if (!candidates.length) {
      return { mode: 'none', matches: [], promptContext: '', injectedChars: 0 };
    }

    const queryKeywords = extractKeywords(article.title, article.markdown, []);
    const queryText = `${article.title}\n${stripMarkdownNoise(article.markdown).slice(0, 600)}`;
    const hasCandidateVectors = candidates.some((c) => Array.isArray(c.embedding) && c.embedding.length > 0);
    const queryEmbedding = hasCandidateVectors ? await this.embeddings.embed(queryText) : null;

    return retrieveStyleSamples(candidates, {
      queryText,
      queryKeywords,
      queryEmbedding,
      excludeDeckId: opts.excludeDeckId,
      topK: opts.topK ?? 3,
      maxChars: opts.maxChars ?? 1200,
    });
  }

  /** 按自由查询词检索沉淀的风格样本与改稿偏好（供管理页与 MCP 工具调用） */
  async searchSamples(userId: string, query: string, topK = 5, maxChars = 1200): Promise<FlywheelRetrievalResult> {
    const candidates = await this.loadCandidates(userId);
    if (!candidates.length) {
      return { mode: 'none', matches: [], promptContext: '', injectedChars: 0 };
    }

    const queryKeywords = extractKeywords(query, query, []);
    const hasCandidateVectors = candidates.some((c) => Array.isArray(c.embedding) && c.embedding.length > 0);
    const queryEmbedding = hasCandidateVectors ? await this.embeddings.embed(query) : null;

    return retrieveStyleSamples(candidates, {
      queryText: query,
      queryKeywords,
      queryEmbedding,
      topK,
      maxChars,
      lexicalMinScore: 0.08,
      vectorMinScore: 0.45,
    });
  }

  private async loadCandidates(userId: string): Promise<StyleSampleCandidate[]> {
    const rows = await this.prisma.styleSample.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return rows.map((row) => ({
      sample: toStyleSampleItem(row),
      embedding: parseEmbedding(row.embedding),
    }));
  }
}

type StyleSampleRow = {
  id: string;
  deckId: string;
  articleId: string;
  title: string;
  contentType: string;
  themeId: string;
  keywords: unknown;
  summary: string;
  editDiff: unknown;
  exemplar: unknown;
  embedding?: unknown;
  embeddingModel: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function toStyleSampleItem(row: StyleSampleRow): StyleSampleItem {
  return {
    id: row.id,
    deckId: row.deckId,
    articleId: row.articleId,
    title: row.title,
    contentType: row.contentType as ContentType,
    themeId: row.themeId,
    keywords: Array.isArray(row.keywords) ? (row.keywords as string[]) : [],
    summary: row.summary,
    editDiff: row.editDiff as EditDiffSummary,
    exemplar: row.exemplar as StyleSampleExemplar,
    embeddingModel: row.embeddingModel,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function parseEmbedding(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const nums = raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return nums.length === raw.length ? nums : null;
}
