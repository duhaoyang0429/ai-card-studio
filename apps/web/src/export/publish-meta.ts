import {
  CONTENT_TYPE_LABELS,
  EXPORT_SCALE,
  PAGE_H,
  PAGE_W,
  XHS,
  type CardBlock,
  type Deck,
  type LayoutPage,
  type SourceArticle,
} from '@rcs/shared';
import { plainText } from '../render/inline';

export interface TitleCandidate {
  style: 'direct' | 'hook' | 'summary';
  label: string;
  text: string;
}

export interface CardSemanticMeta {
  index: number;
  filename: string;
  role: 'cover' | 'content';
  section: string;
  /** 语义化 Alt Text：面向无障碍阅读、图片 SEO 与多模态 GEO 索引 */
  altText: string;
  keyPoints: string[];
}

export interface PublishMeta {
  schemaVersion: string;
  generatedAt: string;
  sourceTitle: string;
  contentType: Deck['contentType'];
  contentTypeLabel: string;
  theme: { id: string; accentId: string };
  totalCards: number;
  titleCandidates: TitleCandidate[];
  /** 严格控制在平台 1000 字正文红线内 */
  caption: string;
  hashtags: string[];
  cards: CardSemanticMeta[];
  /** Schema.org Article + ImageObject + ItemList 结构化元数据（SEO / GEO 友好） */
  jsonLd: Record<string, unknown>;
}

export interface BuildPublishArtifactsInput {
  article: Pick<SourceArticle, 'title' | 'markdown'>;
  deck: Pick<Deck, 'contentType' | 'cover' | 'blocks' | 'settings'>;
  pages: LayoutPage[];
  blockMap: Map<string, CardBlock>;
  cardNames: string[];
  generatedAt?: string;
}

export interface PublishArtifacts {
  meta: PublishMeta;
  metaJson: string;
  summaryMarkdown: string;
}

const MAX_ALT_LEN = 180;

/**
 * 在浏览器导出 PNG ZIP 时同步生成面向 SEO / GEO 与多平台分发的结构化元数据：
 * - `publish-meta.json`：标题候选、控字摘要、标签、逐卡语义化 Alt Text 及 Schema.org JSON-LD
 * - `summary.md`：可直接粘贴发布的正文引导语、标签与逐页结构索引
 */
export function buildPublishArtifacts(input: BuildPublishArtifactsInput): PublishArtifacts {
  const { article, deck, pages, blockMap, cardNames } = input;
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const totalCards = pages.length + 1;
  const coverTitle = cleanSingleLine(deck.cover.title || article.title);
  const contentTypeLabel = CONTENT_TYPE_LABELS[deck.contentType] ?? deck.contentType;

  const cards = buildCardsMeta(deck, pages, blockMap, cardNames);
  const hashtags = buildHashtags(article.title, deck, pages);
  const titleCandidates = buildTitleCandidates(article.title, coverTitle, deck, totalCards);
  const caption = buildCaption(coverTitle, deck, cards, hashtags);
  const jsonLd = buildJsonLd(article.title, coverTitle, caption, hashtags, deck, cards, generatedAt);

  const meta: PublishMeta = {
    schemaVersion: '1.0.0',
    generatedAt,
    sourceTitle: article.title,
    contentType: deck.contentType,
    contentTypeLabel,
    theme: { id: deck.settings.themeId, accentId: deck.settings.accentId },
    totalCards,
    titleCandidates,
    caption,
    hashtags,
    cards,
    jsonLd,
  };

  return {
    meta,
    metaJson: JSON.stringify(meta, null, 2),
    summaryMarkdown: renderSummaryMarkdown(meta),
  };
}

function buildCardsMeta(
  deck: Pick<Deck, 'cover' | 'settings'>,
  pages: LayoutPage[],
  blockMap: Map<string, CardBlock>,
  cardNames: string[],
): CardSemanticMeta[] {
  const cards: CardSemanticMeta[] = [];
  const coverName = cardNames[0] ?? '01-封面';
  const coverTitle = cleanSingleLine(deck.cover.title);
  const coverPoints = [
    deck.cover.kicker ? cleanSingleLine(deck.cover.kicker) : '',
    deck.cover.lead ? cleanSingleLine(deck.cover.lead) : '',
    ...(deck.cover.points ?? []).map(cleanSingleLine),
    ...(deck.cover.facts ?? []).map((f) => `${cleanSingleLine(f.label)}：${cleanSingleLine(f.text)}`),
    ...(deck.cover.stats ?? []).map((s) => `${cleanSingleLine(s.label)} ${cleanSingleLine(s.value)}`),
  ].filter(Boolean);

  cards.push({
    index: 0,
    filename: `${coverName}.png`,
    role: 'cover',
    section: deck.settings.topic || '封面',
    altText: clip(
      `封面卡片：${coverTitle}${coverPoints.length ? `。核心看点：${coverPoints.slice(0, 3).join('；')}` : ''}`,
      MAX_ALT_LEN,
    ),
    keyPoints: coverPoints.slice(0, 5),
  });

  pages.forEach((page, i) => {
    const name = cardNames[i + 1] ?? `${String(i + 2).padStart(2, '0')}-第${i + 1}页`;
    const blocks = page.blockIds
      .map((id) => blockMap.get(id))
      .filter((b): b is CardBlock => Boolean(b));
    const points = blocks.flatMap(extractBlockPoints).filter(Boolean);
    const heading = blocks.find((b) => b.kind === 'h2' || b.kind === 'h3')?.text;
    const section = cleanSingleLine(page.section || heading || `第 ${i + 1} 页`);
    const bodyDesc = points.slice(0, 3).join('；');

    cards.push({
      index: i + 1,
      filename: `${name}.png`,
      role: 'content',
      section,
      altText: clip(
        `第 ${i + 2} 张卡片（${section}）：${bodyDesc || '图文卡片内容页'}`,
        MAX_ALT_LEN,
      ),
      keyPoints: points.slice(0, 5),
    });
  });

  return cards;
}

function buildTitleCandidates(
  articleTitle: string,
  coverTitle: string,
  deck: Pick<Deck, 'cover' | 'contentType' | 'settings'>,
  totalCards: number,
): TitleCandidate[] {
  const cleanArticle = cleanSingleLine(articleTitle);
  const stat = deck.cover.stats?.[0];
  const statPrefix = stat ? `${cleanSingleLine(stat.label)}${cleanSingleLine(stat.value)}！` : '';
  const kicker = deck.cover.kicker ? cleanSingleLine(deck.cover.kicker) : '';

  const direct = clip(coverTitle || cleanArticle, 28);
  const hook = clip(
    statPrefix
      ? `${statPrefix}${coverTitle || cleanArticle}`
      : kicker
        ? `${kicker}：${coverTitle || cleanArticle}`
        : `${coverTitle || cleanArticle}（实测拆解）`,
    32,
  );
  const summary = clip(`${cleanArticle}｜全 ${totalCards} 图精华整理`, 32);

  return [
    { style: 'direct', label: '直接结论型', text: direct },
    { style: 'hook', label: '数据/反差型', text: hook },
    { style: 'summary', label: '图集整理型', text: summary },
  ];
}

function buildHashtags(articleTitle: string, deck: Pick<Deck, 'contentType' | 'settings'>, pages: LayoutPage[]): string[] {
  const raw: string[] = [];
  if (deck.settings.topic) {
    raw.push(...deck.settings.topic.split(/[·・|｜/、,\s]+/));
  }
  const typeTag = CONTENT_TYPE_LABELS[deck.contentType];
  if (typeTag) raw.push(typeTag);

  for (const m of articleTitle.matchAll(/[A-Za-z][A-Za-z0-9.+-]{1,18}/g)) {
    raw.push(m[0]);
  }
  for (const p of pages) {
    if (p.section && p.section.length <= 10) raw.push(p.section);
  }

  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of raw) {
    const clean = item.replace(/[#\s*`"'「」『』]/g, '').trim();
    if (clean.length < 2 || clean.length > 14) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(`#${clean}`);
    if (tags.length >= 8) break;
  }
  return tags;
}

function buildCaption(
  coverTitle: string,
  deck: Pick<Deck, 'cover' | 'settings'>,
  cards: CardSemanticMeta[],
  hashtags: string[],
): string {
  const lead = cleanSingleLine(deck.cover.lead || deck.cover.note || deck.settings.series || '');
  const outline = cards
    .filter((c) => c.role === 'content')
    .slice(0, 8)
    .map((c, idx) => `${idx + 1}. ${c.section}${c.keyPoints[0] ? `：${clip(c.keyPoints[0], 36)}` : ''}`);

  const lines = [
    coverTitle,
    ...(lead ? ['', lead] : []),
    ...(outline.length ? ['', '本组卡片核心速览：', ...outline] : []),
    '',
    '欢迎收藏保存，评论区交流你的实践经验。',
    ...(hashtags.length ? ['', hashtags.join(' ')] : []),
  ];

  const text = lines.join('\n').trim();
  return text.length <= XHS.BODY_TEXT_LIMIT ? text : `${text.slice(0, XHS.BODY_TEXT_LIMIT - 1)}…`;
}

function buildJsonLd(
  sourceTitle: string,
  coverTitle: string,
  caption: string,
  hashtags: string[],
  deck: Pick<Deck, 'settings' | 'contentType'>,
  cards: CardSemanticMeta[],
  generatedAt: string,
): Record<string, unknown> {
  const width = PAGE_W * EXPORT_SCALE;
  const height = PAGE_H * EXPORT_SCALE;

  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: coverTitle || sourceTitle,
    alternativeHeadline: sourceTitle,
    description: clip(cleanSingleLine(caption), 220),
    datePublished: generatedAt,
    dateModified: generatedAt,
    articleSection: deck.settings.topic || CONTENT_TYPE_LABELS[deck.contentType],
    keywords: hashtags.map((t) => t.replace(/^#/, '')).join(', '),
    numberOfPages: cards.length,
    image: cards.map((c) => ({
      '@type': 'ImageObject',
      contentUrl: c.filename,
      name: c.section,
      caption: c.altText,
      description: c.altText,
      width,
      height,
      encodingFormat: 'image/png',
    })),
    mainEntity: {
      '@type': 'ItemList',
      name: `${sourceTitle} 视觉卡片结构化索引`,
      numberOfItems: cards.length,
      itemListElement: cards.map((c) => ({
        '@type': 'ListItem',
        position: c.index + 1,
        name: c.section,
        description: c.altText,
      })),
    },
  };
}

function renderSummaryMarkdown(meta: PublishMeta): string {
  const lines = [
    `# ${meta.sourceTitle} · 发布摘要与结构化元数据`,
    '',
    `- 内容类型：${meta.contentTypeLabel}（共 ${meta.totalCards} 张卡片）`,
    `- 主题配色：\`${meta.theme.id} / ${meta.theme.accentId}\``,
    `- 生成时间：${meta.generatedAt}`,
    '',
    '## 一、推荐标题候选',
    ...meta.titleCandidates.map((t) => `- **${t.label}**：${t.text}`),
    '',
    '## 二、正文引导语（已控 1000 字内）',
    '',
    meta.caption,
    '',
    '## 三、逐张卡片语义化 Alt Text 与要点索引（SEO / GEO）',
    '',
    ...meta.cards.map((c) => {
      const pts = c.keyPoints.length ? `\n  - 要点：${c.keyPoints.join('；')}` : '';
      return `- **${c.filename}**（${c.section}）\n  - Alt Text：${c.altText}${pts}`;
    }),
    '',
  ];
  return lines.join('\n');
}

function extractBlockPoints(b: CardBlock): string[] {
  switch (b.kind) {
    case 'h2':
    case 'h3':
    case 'p':
    case 'quote':
    case 'callout':
      return b.text ? [cleanSingleLine(b.text)] : [];
    case 'image':
      return b.text ? [`[配图] ${cleanSingleLine(b.text)}`] : [];
    case 'ul':
    case 'ol':
      return (b.items ?? []).slice(0, 3).map(cleanSingleLine);
    case 'steps':
    case 'stats':
    case 'cards':
    case 'flow':
    case 'chart':
      return (b.entries ?? [])
        .slice(0, 3)
        .map((e) => cleanSingleLine([e.label, e.title, e.value, e.text].filter(Boolean).join(' ')));
    case 'table':
      return (b.rows ?? []).slice(0, 2).map((r) => cleanSingleLine(r.join(' / ')));
    default:
      return [];
  }
}

function cleanSingleLine(text: string): string {
  return plainText(text).replace(/\s*\n+\s*/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}
