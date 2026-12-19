import type { ArticleIndex } from './article-index.js';
import { groundedCaption, isShot } from './images.js';
import { applyPatches } from './patches.js';
import type { BlockPatch } from './types/agent.js';
import type { BreakHint, CardBlock } from './types/deck.js';

const CAPTION_MAX_LEN = 40;

export interface SemanticImageSelectionItem {
  patchIndex: number;
  op: 'insert' | 'replace';
  imageId: string;
  anchorBlockId: string;
  anchorPreview: string;
  imageUnit: string | null;
  targetChapterId: string | null;
  targetChapterTitle: string | null;
  targetChapterSources: string[];
  isValidShot: boolean;
  chapterMatched: boolean;
  duplicate: boolean;
  adjacentToImage: boolean;
  vetError: string | null;
  valid: boolean;
}

export interface SemanticCaptionCheckItem {
  patchIndex: number;
  imageId: string;
  proposedCaption: string;
  length: number;
  withinLimit: boolean;
  grounded: boolean;
  ungroundedTokens: string[];
  status: 'empty' | 'grounded' | 'over_length' | 'ungrounded';
}

export interface SemanticDroppedContentItem {
  patchIndex: number;
  op: 'remove' | 'replace';
  blockId: string;
  kind: string;
  beforePreview: string;
  afterPreview: string;
  droppedTokens: string[];
  blockedByStructure: boolean;
  reason: string;
}

export interface SemanticLayoutChangeItem {
  patchIndex: number;
  blockId: string;
  beforeHint: BreakHint | null;
  afterHint: BreakHint | null;
  valid: boolean;
  error: string | null;
}

export type SemanticHallucinationKind =
  | 'fake_or_invalid_image'
  | 'cross_chapter_image'
  | 'duplicate_or_adjacent_image'
  | 'ungrounded_caption'
  | 'structure_violation';

export interface SemanticHallucinationItem {
  kind: SemanticHallucinationKind;
  severity: 'blocking';
  patchIndex: number;
  blockId?: string;
  imageId?: string;
  message: string;
  ungroundedTokens?: string[];
}

export interface SemanticImageSelectionDiff {
  reason: string;
  image_selection: SemanticImageSelectionItem[];
  caption: SemanticCaptionCheckItem[];
  dropped_content: SemanticDroppedContentItem[];
  layout_changes: SemanticLayoutChangeItem[];
  hallucination: SemanticHallucinationItem[];
  warnings: string[];
  summary_lines: string[];
  validPatchCount: number;
  validImageInserts: number;
  hasDroppedContent: boolean;
  hasHallucination: boolean;
  hasWrongChapter: boolean;
  blockedByGrounding: boolean;
  canConfirm: boolean;
  /** 无幻觉、无错章且无内容遗漏时才允许默认放行；仍有待用户二次确认 */
  defaultAllowable: boolean;
}

export interface SemanticImageDiffOptions {
  reason?: string;
  /** 为 true 时，若提议里不含至少一条通过校验的插图补丁则阻断 */
  requireImageInsert?: boolean;
}

function squash(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '');
}

function extractGroundedClaims(text: string): string[] {
  const quoted = [...text.matchAll(/[「“"'‘『]([^」”"'’』]{2,})[」”"'’』]/g)].map((m) => m[1]!);
  const words = (text.match(/[A-Za-z][\w-]*(?:\.[\w-]+)*/g) ?? []).filter((w) => w.length >= 3);
  const numbers = text.match(/\d+(?:\.\d+)?/g) ?? [];
  return [...new Set([...quoted, ...words, ...numbers])];
}

function findUngroundedTokens(caption: string, sourceMarkdown: string): string[] {
  const hay = squash(sourceMarkdown);
  return extractGroundedClaims(caption).filter((claim) => !hay.includes(squash(claim)));
}

function previewText(block: CardBlock | undefined, max = 36): string {
  if (!block) return '';
  const parts = [
    block.text,
    ...(block.items ?? []),
    ...(block.entries ?? []).flatMap((e) => [e.label, e.title, e.value, e.text]),
    ...(block.rows ?? []).flat(),
  ];
  const raw = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

function fullBlockText(block: Partial<CardBlock> | undefined): string {
  if (!block) return '';
  const parts = [
    block.text,
    ...(block.items ?? []),
    ...(block.entries ?? []).flatMap((e) => [e.label, e.title, e.value, e.text]),
    ...(block.rows ?? []).flat(),
  ];
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

export function containsImageInsertPatch(patches: readonly BlockPatch[] | undefined): boolean {
  if (!Array.isArray(patches)) return false;
  return patches.some((p) => (p.op === 'insert' || p.op === 'replace') && p.block?.kind === 'image');
}

/**
 * 对模型提议的语义选图补丁做纯函数 dry-run 差异分析（零副作用）。
 * 复用生产 applyPatches / vetImage / structureViolation / groundedCaption 硬规则，
 * 显式标记 image_selection、caption、dropped_content、hallucination、warnings 与中文 summary_lines。
 */
export function buildSemanticImageDiff(
  beforeBlocks: readonly CardBlock[],
  patches: readonly BlockPatch[],
  source: ArticleIndex,
  opts?: SemanticImageDiffOptions,
): SemanticImageSelectionDiff {
  let working: CardBlock[] = beforeBlocks.map((b) => ({ ...b }));
  const image_selection: SemanticImageSelectionItem[] = [];
  const caption: SemanticCaptionCheckItem[] = [];
  const dropped_content: SemanticDroppedContentItem[] = [];
  const layout_changes: SemanticLayoutChangeItem[] = [];
  const hallucination: SemanticHallucinationItem[] = [];
  const warnings: string[] = [];
  const summary_lines: string[] = [];

  let validPatchCount = 0;
  let validImageInserts = 0;
  let hasWrongChapter = false;

  const list = Array.isArray(patches) ? patches : [];

  for (let patchIndex = 0; patchIndex < list.length; patchIndex++) {
    const p = list[patchIndex]!;
    const idx = working.findIndex((b) => b.id === p.blockId);

    if ((p.op === 'insert' || p.op === 'replace') && p.block?.kind === 'image') {
      const imageId = typeof p.block.imageId === 'string' ? p.block.imageId.trim() : '';
      const anchorBlock = idx >= 0 ? working[idx] : undefined;
      const others = p.op === 'replace' && idx >= 0 ? working.filter((_, i) => i !== idx) : working;
      const insertAt = p.op === 'insert' ? (p.blockId ? (idx >= 0 ? idx + 1 : -1) : 0) : idx;
      const targetChapter =
        insertAt >= 0
          ? [...others.slice(0, insertAt)].reverse().find((b) => b.kind === 'h2')
          : undefined;

      const sourceImg = source.images.get(imageId);
      const isValidShot = isShot(sourceImg);
      const imageUnit = source.imageUnits.get(imageId) ?? null;
      const targetChapterSources = targetChapter?.sources ? [...targetChapter.sources] : [];
      const duplicate = Boolean(imageId) && others.some((b) => b.kind === 'image' && b.imageId === imageId);
      const adjacentToImage =
        insertAt >= 0 && (others[insertAt - 1]?.kind === 'image' || others[insertAt]?.kind === 'image');
      const chapterMatched =
        isValidShot && (!imageUnit || !targetChapterSources.length || targetChapterSources.includes(imageUnit));

      const proposedCaption = typeof p.block.text === 'string' ? p.block.text.trim() : '';
      const captionLength = proposedCaption.replace(/\*/g, '').length;
      const withinLimit = captionLength <= CAPTION_MAX_LEN;
      const ungroundedTokens = proposedCaption ? findUngroundedTokens(proposedCaption, source.markdown) : [];
      const captionGrounded = !proposedCaption || Boolean(groundedCaption(proposedCaption, source.markdown));
      const captionStatus: SemanticCaptionCheckItem['status'] = !proposedCaption
        ? 'empty'
        : !withinLimit
          ? 'over_length'
          : !captionGrounded
            ? 'ungrounded'
            : 'grounded';

      caption.push({
        patchIndex,
        imageId,
        proposedCaption,
        length: captionLength,
        withinLimit,
        grounded: captionGrounded,
        ungroundedTokens,
        status: captionStatus,
      });

      const dryRun = applyPatches(working, [p], source);
      const vetError = dryRun.applied === 0 ? dryRun.skipped.join('；') || '补丁被 vetImage 拒绝' : null;

      let patchHasHallucination = false;
      if (!isValidShot) {
        patchHasHallucination = true;
        const msg = `假图或不可用图片 ID「${imageId || '(空)'}」：不属于原文可用截图，已阻断`;
        hallucination.push({
          kind: 'fake_or_invalid_image',
          severity: 'blocking',
          patchIndex,
          blockId: p.blockId,
          imageId,
          message: msg,
        });
        warnings.push(msg);
      } else {
        if (!chapterMatched) {
          patchHasHallucination = true;
          hasWrongChapter = true;
          const msg = `跨章配图阻断：截图 ${imageId} 属于原文 ${imageUnit}，但目标章 ${targetChapter?.id ?? '(未知)'} 仅覆盖 ${targetChapterSources.join('、')}`;
          hallucination.push({
            kind: 'cross_chapter_image',
            severity: 'blocking',
            patchIndex,
            blockId: p.blockId,
            imageId,
            message: msg,
          });
          warnings.push(msg);
        }
        if (duplicate || adjacentToImage) {
          patchHasHallucination = true;
          const msg = duplicate
            ? `重复插图阻断：截图 ${imageId} 已在稿件中使用，同一张图不能重复使用`
            : `相邻插图阻断：截图 ${imageId} 不能紧挨另一张截图`;
          hallucination.push({
            kind: 'duplicate_or_adjacent_image',
            severity: 'blocking',
            patchIndex,
            blockId: p.blockId,
            imageId,
            message: msg,
          });
          warnings.push(msg);
        }
      }

      if (proposedCaption && !captionGrounded) {
        patchHasHallucination = true;
        const reasonDetail = !withinLimit
          ? `超过 ${CAPTION_MAX_LEN} 字上限（${captionLength} 字）`
          : `含原文无依据词：${ungroundedTokens.join('、') || proposedCaption}`;
        const msg = `编造/超长图注阻断：截图 ${imageId || '(未知)'} 的图注「${proposedCaption}」${reasonDetail}`;
        hallucination.push({
          kind: 'ungrounded_caption',
          severity: 'blocking',
          patchIndex,
          blockId: p.blockId,
          imageId,
          message: msg,
          ungroundedTokens,
        });
        warnings.push(msg);
      }

      if (vetError && !patchHasHallucination) {
        patchHasHallucination = true;
        const msg = `结构/锚点校验未通过：${vetError}`;
        hallucination.push({
          kind: 'structure_violation',
          severity: 'blocking',
          patchIndex,
          blockId: p.blockId,
          imageId,
          message: msg,
        });
        warnings.push(msg);
      }

      const valid = dryRun.applied > 0 && !patchHasHallucination;
      image_selection.push({
        patchIndex,
        op: p.op,
        imageId,
        anchorBlockId: p.blockId,
        anchorPreview: previewText(anchorBlock),
        imageUnit,
        targetChapterId: targetChapter?.id ?? null,
        targetChapterTitle: targetChapter ? previewText(targetChapter, 30) : null,
        targetChapterSources,
        isValidShot,
        chapterMatched,
        duplicate,
        adjacentToImage,
        vetError,
        valid,
      });

      const chapterText = targetChapter
        ? `${targetChapter.id}「${previewText(targetChapter, 24)}」(sources=${targetChapterSources.join('/') || '未标'})`
        : '文首';
      summary_lines.push(
        `插图提议：在 ${p.blockId || '文首'} 后插入原文截图 ${imageId || '(空)'}（原文节 ${imageUnit ?? '未知'} → 目标章 ${chapterText}，章节匹配：${chapterMatched ? '是' : '否'}）`,
      );
      if (proposedCaption) {
        summary_lines.push(
          `图注溯源：「${proposedCaption}」（${captionLength}/${CAPTION_MAX_LEN}字，原文溯源：${captionGrounded ? '通过' : `未通过${ungroundedTokens.length ? `，缺依据词：${ungroundedTokens.join('、')}` : ''}`}）`,
        );
      } else {
        summary_lines.push(`图注溯源：（留空，无编造风险）`);
      }

      if (valid) {
        working = dryRun.blocks;
        validPatchCount++;
        validImageInserts++;
      }
      continue;
    }

    if (p.op === 'remove') {
      const prev = idx >= 0 ? working[idx] : undefined;
      const dryRun = applyPatches(working, [p], source);
      const blockedByStructure = prev?.kind === 'h2' || dryRun.applied === 0;
      const beforePrev = previewText(prev);
      const reason = blockedByStructure
        ? dryRun.skipped.join('；') || '删除被结构规则阻断'
        : `模型提议删除原文已有块 ${p.blockId}（${prev?.kind ?? 'unknown'}）`;
      dropped_content.push({
        patchIndex,
        op: 'remove',
        blockId: p.blockId,
        kind: prev?.kind ?? 'unknown',
        beforePreview: beforePrev,
        afterPreview: '',
        droppedTokens: extractGroundedClaims(fullBlockText(prev)),
        blockedByStructure,
        reason,
      });
      if (blockedByStructure) {
        const msg = `结构违规阻断：${reason}`;
        hallucination.push({
          kind: 'structure_violation',
          severity: 'blocking',
          patchIndex,
          blockId: p.blockId,
          message: msg,
        });
        warnings.push(msg);
      } else {
        const warn = `遗漏内容警告：模型提议删除已有块 ${p.blockId}（${prev?.kind}：「${beforePrev}」），请确认是否允许省略`;
        warnings.push(warn);
        working = dryRun.blocks;
        validPatchCount++;
      }
      continue;
    }

    if (p.op === 'replace') {
      const prev = idx >= 0 ? working[idx] : undefined;
      const dryRun = applyPatches(working, [p], source);
      if (dryRun.applied === 0) {
        const msg = `替换校验未通过（${p.blockId}）：${dryRun.skipped.join('；') || '补丁被拒绝'}`;
        hallucination.push({
          kind: 'structure_violation',
          severity: 'blocking',
          patchIndex,
          blockId: p.blockId,
          message: msg,
        });
        warnings.push(msg);
        continue;
      }
      const nextBlock = dryRun.blocks[idx];
      const beforeFull = fullBlockText(prev);
      const afterFull = fullBlockText(nextBlock);
      const afterSquashed = squash(afterFull);
      const droppedTokens = extractGroundedClaims(beforeFull).filter((tok) => !afterSquashed.includes(squash(tok)));
      const heavilyShrunk = beforeFull.length >= 12 && afterFull.length < beforeFull.length * 0.7;
      if (heavilyShrunk || droppedTokens.length > 0) {
        const warn = `遗漏内容警告：模型改写块 ${p.blockId} 时删减了原有内容（${beforeFull.length}→${afterFull.length}字${droppedTokens.length ? `，遗漏要点：${droppedTokens.slice(0, 4).join('、')}` : ''}），请确认是否允许省略`;
        dropped_content.push({
          patchIndex,
          op: 'replace',
          blockId: p.blockId,
          kind: prev?.kind ?? 'unknown',
          beforePreview: previewText(prev),
          afterPreview: previewText(nextBlock),
          droppedTokens,
          blockedByStructure: false,
          reason: warn,
        });
        warnings.push(warn);
      }
      working = dryRun.blocks;
      validPatchCount++;
      continue;
    }

    if (p.op === 'setBreak') {
      const prev = idx >= 0 ? working[idx] : undefined;
      const dryRun = applyPatches(working, [p], source);
      const valid = dryRun.applied > 0;
      const error = valid ? null : dryRun.skipped.join('；') || 'setBreak 被拒绝';
      layout_changes.push({
        patchIndex,
        blockId: p.blockId,
        beforeHint: prev?.breakHint ?? null,
        afterHint: p.hint ?? null,
        valid,
        error,
      });
      if (!valid) {
        const msg = `分页意图校验未通过（${p.blockId}）：${error}`;
        hallucination.push({
          kind: 'structure_violation',
          severity: 'blocking',
          patchIndex,
          blockId: p.blockId,
          message: msg,
        });
        warnings.push(msg);
      } else {
        summary_lines.push(`伴随排版：setBreak ${p.blockId}（${prev?.breakHint ?? 'auto'} → ${p.hint ?? 'auto'}）`);
        working = dryRun.blocks;
        validPatchCount++;
      }
      continue;
    }

    // 其余非图片 insert 补丁同样经生产 applyPatches 校验
    const dryRun = applyPatches(working, [p], source);
    if (dryRun.applied === 0) {
      const msg = `补丁校验未通过（${p.op} ${p.blockId}）：${dryRun.skipped.join('；') || '补丁被拒绝'}`;
      hallucination.push({
        kind: 'structure_violation',
        severity: 'blocking',
        patchIndex,
        blockId: p.blockId,
        message: msg,
      });
      warnings.push(msg);
    } else {
      working = dryRun.blocks;
      validPatchCount++;
    }
  }

  if (opts?.requireImageInsert && validImageInserts === 0 && hallucination.length === 0) {
    const msg = '语义选图提议未包含合法的原文截图插入动作，已阻断';
    hallucination.push({
      kind: 'structure_violation',
      severity: 'blocking',
      patchIndex: -1,
      message: msg,
    });
    warnings.push(msg);
  }

  if (dropped_content.length === 0) {
    summary_lines.push('遗漏检查：未删改或省略原文已有内容');
  } else {
    summary_lines.push(
      `遗漏检查：检测到 ${dropped_content.length} 处删减/省略（${dropped_content.map((d) => d.blockId).join('、')}），请人工确认`,
    );
  }

  for (const w of warnings) {
    summary_lines.push(`风险提示：${w}`);
  }

  const hasHallucination = hallucination.length > 0;
  const hasDroppedContent = dropped_content.length > 0;
  const blockedByGrounding =
    hasHallucination || validPatchCount === 0 || (opts?.requireImageInsert === true && validImageInserts === 0);
  const canConfirm = !blockedByGrounding && validPatchCount > 0;
  const defaultAllowable = canConfirm && !hasDroppedContent;

  return {
    reason: opts?.reason ?? '',
    image_selection,
    caption,
    dropped_content,
    layout_changes,
    hallucination,
    warnings,
    summary_lines,
    validPatchCount,
    validImageInserts,
    hasDroppedContent,
    hasHallucination,
    hasWrongChapter,
    blockedByGrounding,
    canConfirm,
    defaultAllowable,
  };
}

export function formatSemanticConfirmSummary(diff: SemanticImageSelectionDiff): string {
  const header = diff.blockedByGrounding
    ? '语义选图提议未通过 grounding 校验（已阻断）：'
    : diff.hasDroppedContent
      ? '已生成语义选图确认卡（含遗漏风险提示，待用户确认）：'
      : '已生成语义选图确认卡（grounding 校验通过，待用户确认）：';
  return `${header}${diff.summary_lines.join('；')}`;
}
