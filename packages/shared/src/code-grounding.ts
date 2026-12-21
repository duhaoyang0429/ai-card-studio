import { plainLines, type ArticleIndex } from './article-index.js';
import type { CardBlock, SourceRef } from './types/deck.js';
import type { CodeSourceMeta, SourceKind } from './types/source.js';

export type CodeGroundingCode =
  | 'MISSING_SOURCE_REF'
  | 'INVALID_SOURCE_REF_FILE'
  | 'INVALID_SOURCE_REF_RANGE'
  | 'SOURCE_REF_CODE_MISMATCH'
  | 'INVALID_HIGHLIGHT_LINES';

export interface CodeGroundingIssue {
  code: CodeGroundingCode;
  blockId: string;
  message: string;
}

export interface CodeGroundingSource {
  markdown?: string;
  sourceKind?: SourceKind;
  sourceMeta?: CodeSourceMeta;
  rawLines?: string[];
}

export type SourceRefCheck =
  | { ok: true; file: string; startLine: number; endLine: number }
  | { ok: false; code: 'INVALID_SOURCE_REF_FILE' | 'INVALID_SOURCE_REF_RANGE'; message: string };

export function isCodeSource(source: Pick<ArticleIndex, 'sourceKind' | 'sourceMeta'> | CodeGroundingSource | undefined): boolean {
  return !!source && (source.sourceKind === 'code' || source.sourceMeta !== undefined);
}

export function sourceRawLines(source: CodeGroundingSource): string[] {
  if (source.rawLines) return source.rawLines;
  return plainLines(source.markdown ?? '');
}

/** 比对源码文本时仅忽略 CRLF/CR 与行尾换行/空行差异。 */
export function normalizeCodeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

export function checkSourceRef(ref: unknown, meta: CodeSourceMeta): SourceRefCheck {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    return { ok: false, code: 'INVALID_SOURCE_REF_RANGE', message: 'sourceRef 必须是包含 file/startLine/endLine 的对象' };
  }
  const { file, startLine, endLine } = ref as Record<string, unknown>;
  if (typeof file !== 'string' || file !== meta.fileName) {
    return {
      ok: false,
      code: 'INVALID_SOURCE_REF_FILE',
      message: `sourceRef.file 必须是 ${meta.fileName}，实际为 ${String(file)}`,
    };
  }
  if (
    !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
    (startLine as number) < 1 || (endLine as number) < 1 ||
    (endLine as number) < (startLine as number) || (endLine as number) > meta.lineCount
  ) {
    return {
      ok: false,
      code: 'INVALID_SOURCE_REF_RANGE',
      message: `sourceRef 行号范围无效：${String(startLine)}-${String(endLine)}，源码共 ${meta.lineCount} 行（1-based）`,
    };
  }
  return { ok: true, file, startLine: startLine as number, endLine: endLine as number };
}

export type HydrationResult =
  | { ok: true; block: Partial<CardBlock> }
  | { ok: false; code: CodeGroundingCode; error: string };

/**
 * 源码模式下对 kind === 'code' 且带 sourceRef 的块做确定性水合：
 * 省略 code 时从真实源码切片补齐；手传 code 时严格比对，不一致直接拒写。
 */
export function hydrateCodeBlock(
  block: Partial<CardBlock>,
  kind: CardBlock['kind'] | undefined,
  source: CodeGroundingSource | undefined,
): HydrationResult {
  if (kind !== 'code' || !source || !isCodeSource(source) || !source.sourceMeta) return { ok: true, block };
  if (block.sourceRef === undefined || block.sourceRef === null) return { ok: true, block };
  const meta = source.sourceMeta;
  const checked = checkSourceRef(block.sourceRef, meta);
  if (!checked.ok) return { ok: false, code: checked.code, error: checked.message };
  const rawLines = sourceRawLines(source);
  if (rawLines.length < checked.endLine) {
    return { ok: false, code: 'SOURCE_REF_CODE_MISMATCH', error: '源码行数与 sourceMeta 不一致，无法水合' };
  }
  const slice = rawLines.slice(checked.startLine - 1, checked.endLine).join('\n');
  const lang = block.lang ?? meta.language;
  if (typeof block.code !== 'string' || block.code === '') {
    return { ok: true, block: { ...block, code: slice, lang } };
  }
  if (normalizeCodeText(block.code) !== normalizeCodeText(slice)) {
    return {
      ok: false,
      code: 'SOURCE_REF_CODE_MISMATCH',
      error: `块 ${block.id ?? ''} 的 code 与 ${meta.fileName} 第 ${checked.startLine}-${checked.endLine} 行真实源码不一致；请省略 code 仅传 sourceRef`,
    };
  }
  return { ok: true, block: { ...block, code: slice, lang } };
}

/** 确定性源码溯源校验器：仅对源码模式生效，不影响 Markdown 稿。 */
export function verifyCodeGrounding(
  blocks: CardBlock[],
  source: CodeGroundingSource | ArticleIndex | undefined,
  disabledBlockIds: string[] = [],
): CodeGroundingIssue[] {
  if (!source || !isCodeSource(source) || !source.sourceMeta) return [];
  const meta = source.sourceMeta;
  const rawLines = sourceRawLines(source);
  const hidden = new Set(disabledBlockIds);
  const issues: CodeGroundingIssue[] = [];
  const push = (code: CodeGroundingCode, blockId: string, message: string) => {
    issues.push({ code, blockId, message });
  };

  for (const block of blocks) {
    if (hidden.has(block.id)) continue;
    const isCode = block.kind === 'code';
    const hasRef = block.sourceRef !== undefined && block.sourceRef !== null;
    if (!isCode && !hasRef && block.highlightLines === undefined) continue;

    let checked: SourceRefCheck | undefined;
    if (isCode && (!hasRef || typeof block.sourceRef !== 'object' || Array.isArray(block.sourceRef))) {
      push('MISSING_SOURCE_REF', block.id, `代码块 ${block.id} 缺少 sourceRef，请标注 ${meta.fileName} 的真实源码行范围`);
    } else if (hasRef) {
      checked = checkSourceRef(block.sourceRef, meta);
      if (!checked.ok) push(checked.code, block.id, `块 ${block.id}：${checked.message}`);
    }

    if (block.highlightLines !== undefined) {
      const lines = block.highlightLines;
      const validShape = Array.isArray(lines) && lines.every((n) => Number.isSafeInteger(n));
      if (!validShape) {
        push('INVALID_HIGHLIGHT_LINES', block.id, `块 ${block.id} 的 highlightLines 必须全部是整数行号`);
      } else if (!checked || !checked.ok) {
        push('INVALID_HIGHLIGHT_LINES', block.id, `块 ${block.id} 的 highlightLines 缺少合法 sourceRef 作为范围依据`);
      } else if (lines.some((n) => n < checked.startLine || n > checked.endLine)) {
        push(
          'INVALID_HIGHLIGHT_LINES',
          block.id,
          `块 ${block.id} 的 highlightLines 必须落在 ${checked.startLine}-${checked.endLine} 内`,
        );
      }
    }

    if (isCode && checked?.ok) {
      const expected = rawLines.slice(checked.startLine - 1, checked.endLine).join('\n');
      if (normalizeCodeText(block.code ?? '') !== normalizeCodeText(expected)) {
        push(
          'SOURCE_REF_CODE_MISMATCH',
          block.id,
          `代码块 ${block.id} 的内容与 ${meta.fileName} 第 ${checked.startLine}-${checked.endLine} 行真实源码不一致`,
        );
      }
    }
  }
  return issues;
}

export function formatCodeGroundingIssue(issue: CodeGroundingIssue): string {
  return `${issue.code} ${issue.blockId} ${issue.message}`;
}

export function isSourceRef(value: unknown): value is SourceRef {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
