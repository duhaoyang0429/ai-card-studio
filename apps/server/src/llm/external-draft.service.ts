import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  adoptAiEdits,
  applyDraft,
  applyPatches,
  buildArticleIndex,
  copyIssues,
  checkContentLocks,
  checkLockedBlocks,
  isRevisionDone,
  layoutKey,
  layoutTodo,
  sourceUnits,
  type BlockPatch,
  type CardBlock,
  type Deck,
  type DraftBrief,
  type DraftImportResult,
  type ExternalLayout,
  type ExternalReviseResult,
  type LayoutSnapshot,
} from '@rcs/shared';
import { ArticlesService } from '../articles/articles.service';
import { DeckLayoutStore } from '../decks/deck-layout.store';
import { DecksService, requireVersion, versionConflict } from '../decks/decks.service';
import { FlywheelService } from '../flywheel/flywheel.service';
import { AgentService } from './agent.service';
import { renderArticleContext } from './article-context';
import { DraftBlocks, mergeChapters, type RawBlock } from './draft-blocks';
import { DRAFT_OUTPUT_SPEC, gapBrief, normalizeDraft, type RawDraft } from './draft-spec';

/**
 * 外部 Agent 写稿：Cursor 里的任意模型读规则和原文、自己写出初稿 JSON 交回来，不调用工具配置的大模型。
 * 收稿走和内置 AI 完全相同的清洗、截图校验和章节对账，所以两条路径交出的稿子一样经得起检查。
 * 修版也一样：读编辑台量出来的真实排版，按块 id 打补丁，只动有问题的页
 */
@Injectable()
export class ExternalDraftService {
  private readonly webOrigin: string;

  constructor(
    private readonly agent: AgentService,
    private readonly articles: ArticlesService,
    private readonly decks: DecksService,
    private readonly layouts: DeckLayoutStore,
    private readonly flywheel: FlywheelService,
    config: ConfigService,
  ) {
    const origin = config.get<string>('WEB_ORIGIN') ?? config.get<string>('CORS_ORIGIN', 'http://localhost:18473').split(',')[0]!;
    this.webOrigin = origin.trim().replace(/\/+$/, '');
  }

  async brief(deckId: string, userId: string): Promise<DraftBrief> {
    const { deck, article } = await this.load(deckId, userId);
    let flywheelContext = '';
    try {
      const retrieved = await this.flywheel.retrieveForArticle(userId, article, { excludeDeckId: deckId });
      flywheelContext = retrieved.promptContext;
    } catch {
      // 检索异常时不影响外部写稿主链路
    }
    return {
      deckId,
      deckVersion: deck.version,
      articleId: article.id,
      title: article.title,
      rules: await this.agent.systemPrompt('draft'),
      article: renderArticleContext(article),
      outputSpec: DRAFT_OUTPUT_SPEC,
      ...(flywheelContext ? { flywheelContext } : {}),
    };
  }

  /** 整份初稿覆盖原稿。人工关掉的块一并清空，和编辑台里重新生成初稿的行为一致 */
  async importDraft(deckId: string, userId: string, raw: RawDraft, expectedVersion: number): Promise<DraftImportResult> {
    const { deck, article } = await this.loadForWrite(deckId, userId, expectedVersion);
    if (deck.lockedBlockIds?.length) this.rejectContent(deck.lockedBlockIds);
    const drafter = new DraftBlocks(article, sourceUnits(article.blocks));
    const { contentType, blocks, cover, settings, disabledBlockIds, overlays, aiSnapshot, status } = applyDraft(
      deck,
      normalizeDraft(raw, article, drafter),
    );
    const saved = await this.decks.update(deckId, userId, {
      expectedVersion,
      contentType,
      blocks,
      cover,
      settings,
      disabledBlockIds,
      overlays,
      aiSnapshot,
      status,
    });
    this.layouts.markExternalChange(deckId);
    return this.reconcile(saved, drafter);
  }

  /** 只补漏掉的章节，按原文顺序插回已有的稿子里，不动已经写好的页 */
  async supplement(deckId: string, userId: string, raw: RawBlock[], expectedVersion: number): Promise<DraftImportResult> {
    const { deck, article } = await this.loadForWrite(deckId, userId, expectedVersion);
    const units = sourceUnits(article.blocks);
    const drafter = new DraftBlocks(article, units, deck.blocks);
    const extra = drafter.normalize(raw);
    if (!extra.length) throw new BadRequestException('补写的块全部无效：检查 kind、imageId 和各组件的必填字段');

    const blocks = mergeChapters(deck.blocks, extra, units);
    this.validateBlocks(deck, blocks);
    const saved = await this.decks.update(deckId, userId, {
      expectedVersion,
      blocks,
      aiSnapshot: adoptAiEdits(deck.aiSnapshot, deck.blocks, blocks),
      status: 'ready',
    });
    this.layouts.markExternalChange(deckId);
    return this.reconcile(saved, drafter);
  }

  /** 编辑台量出来的真实排版。快照对不上库里当前这版就不给，旧分页只会让模型改错页 */
  async layout(deckId: string, userId: string): Promise<ExternalLayout> {
    const deck = await this.decks.get(deckId, userId);
    const base = { deckId, deckVersion: deck.version, editorUrl: this.editorUrl(deckId) };
    const upload = this.layouts.layout(deckId);
    if (!upload) return { ...base, status: 'missing' };
    if (upload.key !== layoutKey(deck)) return { ...base, status: 'stale' };

    const { snapshot } = upload;
    if (isRevisionDone(snapshot, deck.blocks)) return { ...base, status: 'fresh', snapshot };
    return {
      ...base,
      status: 'fresh',
      snapshot,
      todo: layoutTodo(snapshot, deck.blocks),
      problemBlocks: problemBlocks(deck, snapshot),
      rules: await this.agent.systemPrompt('revise'),
    };
  }

  /** 按块 id 打补丁，校验规则和编辑台里内置 AI 修版完全相同 */
  async revise(deckId: string, userId: string, patches: BlockPatch[], expectedVersion: number): Promise<ExternalReviseResult> {
    const { deck, article } = await this.loadForWrite(deckId, userId, expectedVersion);
    const guard = checkContentLocks(deck.blocks, patches, deck.lockedBlockIds);
    if (!guard.ok) this.rejectContent(guard.blockIds);
    const { blocks, applied, skipped } = applyPatches(deck.blocks, patches, buildArticleIndex(article));
    let deckVersion = deck.version;
    if (applied) {
      this.validateBlocks(deck, blocks);
      const saved = await this.decks.update(deckId, userId, {
        expectedVersion,
        blocks,
        aiSnapshot: adoptAiEdits(deck.aiSnapshot, deck.blocks, blocks),
      });
      deckVersion = saved.version;
      this.layouts.markExternalChange(deckId);
    }
    return { deckId, deckVersion, editorUrl: this.editorUrl(deckId), applied, skipped };
  }

  private rejectContent(blockIds: string[]): never {
    throw new BadRequestException({ code: 'LOCKED_CONTENT_VIOLATION', blockIds,
      message: 'LOCKED_CONTENT_VIOLATION：请先解锁要修改的内容' });
  }

  private validateBlocks(deck: Deck, blocks: CardBlock[]) {
    const guard = checkLockedBlocks(deck.blocks, blocks, deck.lockedBlockIds);
    if (!guard.ok) this.rejectContent(guard.blockIds);
  }

  private async loadForWrite(deckId: string, userId: string, expectedVersion: number) {
    requireVersion(expectedVersion);
    const input = await this.load(deckId, userId);
    // 即使补丁全部跳过，也要明确告知调用方它读到的稿件已失效。实际写入仍由数据库 CAS 仲裁。
    if (input.deck.version !== expectedVersion) throw versionConflict(expectedVersion, input.deck.version);
    if (input.deck.lockedPages?.length) {
      throw new BadRequestException({ code: 'DECK_HAS_LOCKED_PAGES',
        message: 'DECK_HAS_LOCKED_PAGES：服务端无法试排锁定页，请在编辑台操作' });
    }
    return input;
  }

  private async load(deckId: string, userId: string) {
    const deck = await this.decks.get(deckId, userId);
    const article = await this.articles.get(deck.articleId, userId);
    return { deck, article };
  }

  private editorUrl(deckId: string): string {
    return `${this.webOrigin}/decks/${deckId}`;
  }

  private reconcile(deck: Deck, drafter: DraftBlocks): DraftImportResult {
    const missing = drafter.uncovered(deck.blocks);
    return {
      deckId: deck.id,
      deckVersion: deck.version,
      editorUrl: this.editorUrl(deck.id),
      contentType: deck.contentType,
      themeId: deck.settings.themeId,
      blockCount: deck.blocks.length,
      chapterCount: deck.blocks.filter((b) => b.kind === 'h2').length,
      imageCount: deck.blocks.filter((b) => b.kind === 'image').length,
      missing: missing.map((u) => ({ id: u.id, title: u.title })),
      ...(missing.length ? { gapBrief: gapBrief(missing) } : {}),
    };
  }
}

/** 溢出页、过空页上的块和文案有问题的块原样给出。快照里只有截断的摘要，模型照着摘要 replace 会把条目写丢 */
function problemBlocks(deck: Deck, snapshot: LayoutSnapshot): CardBlock[] {
  const bad = new Set([...snapshot.report.overflowPages, ...snapshot.report.thinPages]);
  const ids = new Set([
    ...snapshot.pages.filter((p) => bad.has(p.index)).flatMap((p) => p.blocks.map((b) => b.id)),
    ...copyIssues(deck.blocks).map((i) => i.blockId),
  ]);
  return deck.blocks.filter((b) => ids.has(b.id));
}
