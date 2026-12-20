import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  defaultCover,
  defaultDeckSettings,
  upgradeAiSnapshot,
  upgradeBlocks,
  upgradeCover,
  upgradeOverlays,
  upgradeSettings,
  type AiSnapshot,
  type CardBlock,
  type ContentType,
  type CoverSpec,
  type Deck,
  type DeckConflictDetails,
  type LockedPageSpec,
  type DeckSettings,
  type DeckStatus,
  type PageOverlay,
  type SourceImage,
} from '@rcs/shared';
import { PrismaService } from '../prisma/prisma.service';
import { ArticlesService } from '../articles/articles.service';
import { newId } from '../common/id';

export interface DeckPatch {
  expectedVersion?: number;
  lockedBlockIds?: string[];
  lockedPages?: LockedPageSpec[];
  contentType?: ContentType;
  blocks?: CardBlock[];
  cover?: CoverSpec;
  settings?: DeckSettings;
  disabledBlockIds?: string[];
  overlays?: PageOverlay[];
  aiSnapshot?: AiSnapshot | null;
  status?: DeckStatus;
}

export function requireVersion(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 2147483647) {
    throw new BadRequestException('expectedVersion 必须是正整数');
  }
}

export function versionConflict(expectedVersion: number, currentVersion: number) {
  const details: DeckConflictDetails = { code: 'DECK_VERSION_CONFLICT', expectedVersion, currentVersion };
  return new ConflictException({ message: '稿件已被修改，请重新读取最新稿', ...details });
}

const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const uniqueIds = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(nonempty) && new Set(v).size === v.length;

function validPage(p: LockedPageSpec) {
  if (!p || !nonempty(p.id) || !Number.isSafeInteger(p.pageIndex) || p.pageIndex < 0 ||
      !uniqueIds(p.blockIds) || !p.blockIds.length || !nonempty(p.metricsKey)) return false;
  const scales = p.imageScales;
  return scales === undefined || (scales !== null && typeof scales === 'object' && !Array.isArray(scales) &&
    Object.entries(scales).every(([id, scale]) => p.blockIds.includes(id) && Number.isFinite(scale) && scale > 0));
}

@Injectable()
export class DecksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly articles: ArticlesService,
  ) {}

  async create(articleId: string, userId: string): Promise<Deck> {
    const article = await this.articles.get(articleId, userId);
    const settings = { ...defaultDeckSettings(), byline: await this.lastByline(userId) };
    const row = await this.prisma.deck.create({
      data: {
        id: newId('d'),
        articleId: article.id,
        contentType: 'opinion',
        blocks: [] as unknown as object,
        cover: defaultCover(article.title) as unknown as object,
        settings: settings as unknown as object,
        disabledBlockIds: [] as unknown as object,
        overlays: [] as unknown as object,
        status: 'draft',
      },
    });
    return toDeck(row);
  }

  async listByArticle(articleId: string, userId: string): Promise<Deck[]> {
    await this.articles.get(articleId, userId);
    const rows = await this.prisma.deck.findMany({
      where: { articleId },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map(toDeck);
  }

  /** 作品库：每篇文章带上最近编辑的那份稿子，首页靠它画封面缩略图，不用逐篇再查 */
  async library(userId: string): Promise<Array<LibraryRow>> {
    const rows = await this.prisma.article.findMany({
      where: { userId },
      select: {
        id: true,
        title: true,
        markdown: true,
        images: true,
        createdAt: true,
        updatedAt: true,
        decks: { orderBy: { updatedAt: 'desc' }, take: 1 },
      },
    });
    const items = rows.map((r) => {
      const images = (r.images as SourceImage[] | null) ?? [];
      const row = r.decks[0];
      const deck = row ? toDeck(row) : null;
      const coverOverlays = deck?.overlays?.filter((o) => o.anchor === 'cover') ?? [];
      const used = new Set([deck?.cover.imageId, ...coverOverlays.map((o) => o.imageId)].filter(Boolean));
      return {
        articleId: r.id,
        title: r.title,
        chars: r.markdown.length,
        imageCount: images.length,
        createdAt: r.createdAt.toISOString(),
        updatedAt: (row && row.updatedAt > r.updatedAt ? row.updatedAt : r.updatedAt).toISOString(),
        deck: deck && {
          id: deck.id,
          status: deck.status,
          blockCount: deck.blocks.length,
          cover: deck.cover,
          settings: deck.settings,
          overlays: coverOverlays,
        },
        coverImages: images.filter((img) => used.has(img.id)),
      };
    });
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(id: string, userId: string): Promise<Deck> {
    const row = await this.prisma.deck.findFirst({
      where: { id, article: { userId } },
    });
    if (!row) throw new NotFoundException('卡片稿不存在');
    return toDeck(row);
  }

  /** 前端是编排状态的唯一来源，整份覆盖比字段级合并更不容易出现状态分裂 */
  async update(id: string, userId: string, patch: DeckPatch): Promise<Deck> {
    const { expectedVersion, lockedBlockIds, lockedPages } = patch;
    if (expectedVersion !== undefined) requireVersion(expectedVersion);
    if (lockedBlockIds !== undefined && !uniqueIds(lockedBlockIds)) {
      throw new BadRequestException('lockedBlockIds 必须是无重复的非空字符串列表');
    }
    if (lockedPages !== undefined && (!Array.isArray(lockedPages) || !lockedPages.every(validPage) ||
        !uniqueIds(lockedPages.map(page => page.id)))) {
      throw new BadRequestException('lockedPages 格式无效或页面 ID 重复');
    }
    const where = { id, article: { userId } };
    return this.prisma.$transaction(async tx => {
      const data = {
        version: { increment: 1 },
        ...(lockedBlockIds !== undefined && { lockedBlockIds }),
        ...(lockedPages !== undefined && { lockedPages: lockedPages as object[] }),
        ...(patch.contentType !== undefined && { contentType: patch.contentType }),
        ...(patch.blocks !== undefined && { blocks: patch.blocks as unknown as object }),
        ...(patch.cover !== undefined && { cover: patch.cover as unknown as object }),
        ...(patch.settings !== undefined && { settings: patch.settings as unknown as object }),
        ...(patch.disabledBlockIds !== undefined && {
          disabledBlockIds: patch.disabledBlockIds as unknown as object,
        }),
        ...(patch.overlays !== undefined && { overlays: patch.overlays as unknown as object }),
        ...(patch.aiSnapshot !== undefined && { aiSnapshot: patch.aiSnapshot as unknown as object }),
        ...(patch.status !== undefined && { status: patch.status }),
      };
      const { count } = await tx.deck.updateMany({
        where: { ...where, ...(expectedVersion !== undefined && { version: expectedVersion }) },
        data,
      });
      // 持有更新行锁直到读回自己的版本，避免把其他写入的版本交给前端。
      const row = await tx.deck.findFirst({ where });
      if (!row) throw new NotFoundException('卡片稿不存在');
      if (!count) {
        if (expectedVersion === undefined) throw new NotFoundException('卡片稿不存在');
        throw versionConflict(expectedVersion, row.version);
      }
      return toDeck(row);
    });
  }

  async remove(id: string, userId: string): Promise<void> {
    await this.get(id, userId);
    await this.prisma.deck.delete({ where: { id } });
  }

  /** 署名是人的属性不是稿子的属性：新稿子沿用最近一份稿子里填过的 */
  private async lastByline(userId: string): Promise<string> {
    const recent = await this.prisma.deck.findMany({
      where: { article: { userId } },
      orderBy: { updatedAt: 'desc' },
      take: 20,
      select: { settings: true },
    });
    for (const row of recent) {
      const byline = upgradeSettings(row.settings).byline.trim();
      if (byline) return byline;
    }
    return '';
  }
}

export interface LibraryRow {
  articleId: string;
  title: string;
  chars: number;
  imageCount: number;
  createdAt: string;
  updatedAt: string;
  deck: {
    id: string;
    status: DeckStatus;
    blockCount: number;
    cover: CoverSpec;
    settings: DeckSettings;
    overlays: PageOverlay[];
  } | null;
  coverImages: SourceImage[];
}

type DeckRow = {
  version?: number;
  lockedBlockIds?: unknown;
  lockedPages?: unknown;
  id: string;
  articleId: string;
  contentType: string;
  blocks: unknown;
  cover: unknown;
  settings: unknown;
  disabledBlockIds: unknown;
  overlays?: unknown;
  aiSnapshot?: unknown;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

function toDeck(row: DeckRow): Deck {
  const settings = upgradeSettings(row.settings);
  return {
    id: row.id,
    version: row.version ?? 1,
    lockedBlockIds: (row.lockedBlockIds ?? []) as string[],
    lockedPages: (row.lockedPages ?? []) as LockedPageSpec[],
    articleId: row.articleId,
    contentType: row.contentType as ContentType,
    blocks: upgradeBlocks(row.blocks),
    cover: upgradeCover(row.cover, settings.themeId),
    settings,
    disabledBlockIds: row.disabledBlockIds as string[],
    overlays: upgradeOverlays(row.overlays),
    aiSnapshot: upgradeAiSnapshot(row.aiSnapshot),
    status: row.status as DeckStatus,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
