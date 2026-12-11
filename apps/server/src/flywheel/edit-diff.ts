import {
  COMPONENT_KINDS,
  type AiSnapshot,
  type CardBlock,
  type CardBlockKind,
  type CoverSpec,
  type Deck,
  type EditDiffSummary,
  type SourceArticle,
  type StyleSampleExemplar,
} from '@rcs/shared';

const KIND_LABELS: Record<CardBlockKind, string> = {
  h2: '章节标题',
  h3: '小节标题',
  p: '正文段落',
  ul: '无序列表',
  ol: '有序列表',
  image: '配图',
  code: '代码块',
  quote: '引用块',
  steps: '序号步骤',
  stats: '大数字卡片',
  cards: '对比卡片组',
  callout: '提示框',
  table: '表格',
  flow: '流程图',
  chart: '条形图',
};

const STOP_WORDS = new Set([
  '我们', '你们', '他们', '一个', '这个', '那个', '可以', '已经', '需要', '进行', '通过', '使用', '如何',
  '怎么', '什么', '为什么', '以及', '或者', '但是', '如果', '因为', '所以', '其实', '比较', '非常', '就是',
  '不能', '不要', '没有', '不是', '还是', '一下', '一些', '这种', '那种', '这里', '那里', '这样', '那样',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'have', 'has', 'you', 'your', 'not',
  'can', 'will', 'all', 'use', 'into', 'more', 'about', 'http', 'https', 'com', 'www', 'json', 'true', 'false',
  'is', 'it', 'in', 'on', 'to', 'of', 'as', 'at', 'by', 'or', 'an', 'be', 'no', 'if', 'so', 'we', 'my', 'do',
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'url', 'img', 'src', 'post', 'picture', 'example',
]);

/** 中文虚词/粘连字符，切滑动 bigram 时若包含这些字大概率不是有效领域词 */
const CJK_FILLER_CHAR = /[的了是在就都也很只别个这那一有不要把被给去来看说做能会最和与到让从对向着过吗呢吧啊踩]/;

/** 剔除 Markdown 中的代码块、图片/链接 URL 等噪声，避免图床域名污染领域关键词 */
export function stripMarkdownNoise(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/`[^`]*`/g, ' ');
}

/**
 * 对比 AI 初稿快照（aiSnapshot）与人工精修终稿（blocks / cover），
 * 抽取结构化修改统计与高可读性偏好规则（Context Data 写闭环核心）。
 */
export function computeEditDiff(
  aiSnapshot: AiSnapshot | undefined,
  finalCover: CoverSpec,
  finalBlocks: CardBlock[],
): EditDiffSummary {
  if (!aiSnapshot) {
    return buildFallbackDiff(finalBlocks);
  }

  const coverEditedFields = diffCoverFields(aiSnapshot.cover, finalCover);
  const beforeById = new Map(aiSnapshot.blocks.map((b) => [b.id, b]));
  const afterById = new Map(finalBlocks.map((b) => [b.id, b]));

  const removedByKind: Partial<Record<CardBlockKind, number>> = {};
  const addedByKind: Partial<Record<CardBlockKind, number>> = {};
  const modifiedByKind: Partial<Record<CardBlockKind, number>> = {};

  let removedCount = 0;
  let addedCount = 0;
  let modifiedCount = 0;

  for (const prev of aiSnapshot.blocks) {
    if (!afterById.has(prev.id)) {
      removedCount++;
      removedByKind[prev.kind] = (removedByKind[prev.kind] ?? 0) + 1;
    }
  }

  for (const cur of finalBlocks) {
    const prev = beforeById.get(cur.id);
    if (!prev) {
      addedCount++;
      addedByKind[cur.kind] = (addedByKind[cur.kind] ?? 0) + 1;
    } else if (blockSignature(prev) !== blockSignature(cur)) {
      modifiedCount++;
      modifiedByKind[cur.kind] = (modifiedByKind[cur.kind] ?? 0) + 1;
    }
  }

  const beforeChars = totalPrintableChars(aiSnapshot.blocks);
  const afterChars = totalPrintableChars(finalBlocks);
  const textLengthDeltaRatio =
    beforeChars > 0 ? Number(((afterChars - beforeChars) / beforeChars).toFixed(3)) : 0;

  const preferenceRules = synthesizePreferenceRules({
    coverEditedFields,
    removedCount,
    addedCount,
    modifiedCount,
    removedByKind,
    addedByKind,
    modifiedByKind,
    textLengthDeltaRatio,
    finalBlocks,
  });

  return {
    hasAiSnapshot: true,
    coverEditedFields,
    removedCount,
    addedCount,
    modifiedCount,
    removedByKind,
    addedByKind,
    modifiedByKind,
    textLengthDeltaRatio,
    preferenceRules,
  };
}

/** 缺少 aiSnapshot 时（如演示稿或手工导入稿），仍提炼终稿结构风格特征作为弱先验 */
function buildFallbackDiff(finalBlocks: CardBlock[]): EditDiffSummary {
  const counts = new Map<CardBlockKind, number>();
  for (const b of finalBlocks) counts.set(b.kind, (counts.get(b.kind) ?? 0) + 1);
  const topComponents = COMPONENT_KINDS.filter((k) => (counts.get(k) ?? 0) > 0)
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0))
    .slice(0, 3);

  const preferenceRules: string[] = [];
  if (topComponents.length) {
    preferenceRules.push(`已定稿样本偏好使用 ${topComponents.map((k) => `${k}(${KIND_LABELS[k]})`).join('、')} 组织要点`);
  }
  const avgParagraphLen = averageParagraphLength(finalBlocks);
  if (avgParagraphLen > 0 && avgParagraphLen <= 55) {
    preferenceRules.push(`已定稿正文段落偏短小精炼（均长约 ${Math.round(avgParagraphLen)} 字）`);
  }

  return {
    hasAiSnapshot: false,
    coverEditedFields: [],
    removedCount: 0,
    addedCount: 0,
    modifiedCount: 0,
    removedByKind: {},
    addedByKind: {},
    modifiedByKind: {},
    textLengthDeltaRatio: 0,
    preferenceRules,
  };
}

function synthesizePreferenceRules(input: {
  coverEditedFields: string[];
  removedCount: number;
  addedCount: number;
  modifiedCount: number;
  removedByKind: Partial<Record<CardBlockKind, number>>;
  addedByKind: Partial<Record<CardBlockKind, number>>;
  modifiedByKind: Partial<Record<CardBlockKind, number>>;
  textLengthDeltaRatio: number;
  finalBlocks: CardBlock[];
}): string[] {
  const rules: string[] = [];

  if (input.textLengthDeltaRatio <= -0.12) {
    const pct = Math.round(Math.abs(input.textLengthDeltaRatio) * 100);
    rules.push(`人工精修倾向精简篇幅（净缩减约 ${pct}%），初稿单段与条目文案请更凝练，避免啰嗦`);
  } else if (input.textLengthDeltaRatio >= 0.18) {
    const pct = Math.round(input.textLengthDeltaRatio * 100);
    rules.push(`人工精修倾向补充细节展开（净增加约 ${pct}%），核心步骤与结论请写出原文具体细节`);
  }

  // 高频删除模式
  const heavyRemovals = (Object.entries(input.removedByKind) as Array<[CardBlockKind, number]>)
    .filter(([kind, count]) => count >= 2 || (kind === 'callout' && count >= 1 && (input.addedByKind.callout ?? 0) === 0))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2);
  for (const [kind, count] of heavyRemovals) {
    rules.push(`偏好精简多余的 ${kind}（${KIND_LABELS[kind]}）块（历史人工删除 ${count} 处）`);
  }

  // 结构化组件偏好
  const addedComponents = COMPONENT_KINDS.filter((k) => (input.addedByKind[k] ?? 0) > (input.removedByKind[k] ?? 0));
  if (addedComponents.length) {
    rules.push(`偏好增补 ${addedComponents.map((k) => `${k}(${KIND_LABELS[k]})`).join('、')} 等结构化组件替代纯段落`);
  }

  // 标题/封面人工打磨偏好
  if (input.coverEditedFields.includes('title') || input.coverEditedFields.includes('kicker')) {
    rules.push('封面标题与引子常需人工二次打磨，请优先使用口语化短句断行，突出核心反差或数据');
  }

  if ((input.modifiedByKind.h2 ?? 0) >= 2) {
    rules.push('章节大标题（h2）偏好完整主谓短句，直接点明本页结论而非泛化概括');
  }

  if (!rules.length) {
    const avgP = averageParagraphLength(input.finalBlocks);
    if (avgP > 0) {
      rules.push(`终稿整体节奏已符合预期，保持单段约 ${Math.round(avgP)} 字的信息密度与清晰组件穿插`);
    }
  }

  return rules.slice(0, 5);
}

/** 提取文章与终稿的核心领域关键词（中英文混合，先清洗 Markdown URL/代码块噪声） */
export function extractKeywords(title: string, markdown: string, blocks: CardBlock[], limit = 16): string[] {
  const freq = new Map<string, number>();
  const add = (token: string, weight: number) => {
    const clean = token.trim().toLowerCase();
    if (!clean || clean.length < 2 || STOP_WORDS.has(clean)) return;
    if (/^\d+$/.test(clean)) return;
    if (/^[a-z0-9._-]+\.(cn|com|net|org|io|png|jpg|jpeg|webp|gif|svg)$/i.test(clean)) return;
    freq.set(clean, (freq.get(clean) ?? 0) + weight);
  };

  const scanText = (text: string, weight: number) => {
    // 英文技术词 / 产品名（如 DeepSeek, TypeSafe, Next.js, MCP, Agent, LLM-as-a-Judge）
    for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9.+-]{1,24}/g)) {
      const raw = m[0];
      if (raw.includes('-')) {
        for (const part of raw.split('-')) {
          if (part.length >= 2) add(part, weight * 1.4);
        }
      } else {
        add(raw, weight * 1.4);
      }
    }
    // 中文连续词段提取 2~4 字核心词（长句切 bigram 时过滤虚词粘连）
    for (const m of text.matchAll(/[\u4e00-\u9fff]{2,12}/g)) {
      const seg = m[0];
      if (seg.length <= 4 && !CJK_FILLER_CHAR.test(seg)) {
        add(seg, weight);
      } else {
        for (let i = 0; i <= seg.length - 2; i++) {
          const bi = seg.slice(i, i + 2);
          if (!STOP_WORDS.has(bi) && !CJK_FILLER_CHAR.test(bi)) {
            add(bi, weight * 0.35);
          }
        }
      }
    }
  };

  scanText(title, 4.5);

  const cleanedMd = stripMarkdownNoise(markdown);
  // 初稿前 blocks 可能为空，提取原文 Markdown 二/三级标题补足主题权重
  for (const m of cleanedMd.matchAll(/^#{2,3}\s+(.+)$/gm)) {
    scanText(m[1] ?? '', 2.8);
  }

  for (const b of blocks) {
    if (b.kind === 'h2' || b.kind === 'h3') scanText(b.text ?? '', 3.5);
    else if (b.kind === 'p' || b.kind === 'callout') scanText(b.text ?? '', 1.2);
    if (b.entries?.length) {
      scanText(b.entries.map((e) => `${e.label ?? ''} ${e.title ?? ''}`).join(' '), 1.5);
    }
  }
  // 清洗后的原文前 4000 字补充主题上下文
  scanText(cleanedMd.slice(0, 4000), 0.7);

  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k]) => k);
}

/** 构建供 RAG 注入的精简风格样例（控制体积，只保留封面和 3 个代表块） */
export function buildExemplar(deck: Pick<Deck, 'cover' | 'blocks' | 'settings' | 'disabledBlockIds'>): StyleSampleExemplar {
  const disabled = new Set(deck.disabledBlockIds ?? []);
  const active = deck.blocks.filter((b) => !disabled.has(b.id));

  const picked: CardBlock[] = [];
  const firstH2 = active.find((b) => b.kind === 'h2');
  if (firstH2) picked.push(firstH2);
  for (const b of active) {
    if (picked.length >= 3) break;
    if (picked.some((p) => p.id === b.id)) continue;
    if (COMPONENT_KINDS.includes(b.kind as (typeof COMPONENT_KINDS)[number]) || b.kind === 'p') {
      picked.push(b);
    }
  }

  return {
    coverTitle: deck.cover.title.replace(/\s*\n\s*/g, ' / '),
    coverVariant: deck.cover.variant,
    ...(deck.cover.kicker ? { coverKicker: deck.cover.kicker } : {}),
    themeId: deck.settings.themeId,
    accentId: deck.settings.accentId,
    targetCards: deck.settings.targetCards,
    sampleBlocks: picked.map((b) => ({
      kind: b.kind,
      summary: summarizeBlock(b, 56),
    })),
  };
}

/** 构造用于向量化与词法检索的紧凑样本摘要 */
export function buildSampleSummary(article: Pick<SourceArticle, 'title'>, deck: Pick<Deck, 'cover' | 'blocks' | 'contentType'>): string {
  const headings = deck.blocks
    .filter((b) => b.kind === 'h2')
    .map((b) => (b.text ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 6);
  const cover = deck.cover.title.replace(/\s*\n\s*/g, ' ');
  return [
    `标题：${article.title}`,
    `封面：${cover}`,
    `类型：${deck.contentType}`,
    headings.length ? `章节：${headings.join(' / ')}` : '',
  ]
    .filter(Boolean)
    .join('；');
}

function diffCoverFields(prev: CoverSpec, next: CoverSpec): string[] {
  const fields: Array<keyof CoverSpec> = ['title', 'kicker', 'lead', 'variant', 'points', 'facts', 'stats', 'note'];
  const edited: string[] = [];
  for (const f of fields) {
    if (JSON.stringify(prev[f] ?? null) !== JSON.stringify(next[f] ?? null)) {
      edited.push(f);
    }
  }
  return edited;
}

function blockSignature(b: CardBlock): string {
  const { note: _note, ...rest } = b;
  return JSON.stringify(rest);
}

function blockPrintableText(b: CardBlock): string {
  if (b.kind === 'code') return '';
  return [
    b.text,
    b.label,
    ...(b.items ?? []),
    ...(b.entries ?? []).flatMap((e) => [e.label, e.title, e.value, e.text]),
    ...(b.rows ?? []).flat(),
  ]
    .filter(Boolean)
    .join('');
}

function totalPrintableChars(blocks: CardBlock[]): number {
  return blocks.reduce((sum, b) => sum + blockPrintableText(b).replace(/\s+/g, '').length, 0);
}

function averageParagraphLength(blocks: CardBlock[]): number {
  const ps = blocks.filter((b) => b.kind === 'p' && b.text?.trim());
  if (!ps.length) return 0;
  return ps.reduce((sum, b) => sum + (b.text?.trim().length ?? 0), 0) / ps.length;
}

function summarizeBlock(b: CardBlock, maxLen: number): string {
  const raw = blockPrintableText(b).replace(/\s+/g, ' ').trim() || `[${b.kind}]`;
  return raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : raw;
}
