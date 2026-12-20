import { imageUnits, sourceUnits } from './outline.js';
import type { CodeSourceMeta, SourceArticle, SourceImage, SourceKind } from './types/source.js';

/** 排版体检和修版补丁都要对照的原文信息，打开一篇文章时算一次 */
export interface ArticleIndex {
  /** 旧离线夹具可缺省，buildArticleIndex 总会填入。 */
  sourceVersion?: string;
  images: Map<string, SourceImage>;
  markdown: string;
  /** 截图 id → 它在原文里所属的节（SourceUnit.id） */
  imageUnits: Map<string, string>;
  /** 老的离线夹具可能没有索引，此时只校验初始稿件。 */
  codeBlocks?: Map<string, IndexedCode>;
  codeUnits?: Map<string, string>;
  /** 源码讲解模式：'code' 时启用 sourceRef 水合与溯源校验 */
  sourceKind?: SourceKind;
  sourceMeta?: CodeSourceMeta;
  /** 源码模式下的原始行（不含行尾），与 sourceMeta 的 1-based 行号一一对应 */
  rawLines?: string[];
}

export interface IndexedCode {
  id: string;
  lang?: string;
  lines: string[];
}

/** 每个元素包含它自己的行尾。最后一个换行符不额外产生一行。 */
export function codeLines(code: string): string[] {
  return code.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
}

/** 按行拆出不含行尾的纯文本行，保持与 codeLines 相同的行数口径。 */
export function plainLines(code: string): string[] {
  return codeLines(code).map((line) => line.replace(/(?:\r\n|\r|\n)$/, ''));
}

export function buildArticleIndex(article: SourceArticle): ArticleIndex & { sourceVersion: string; codeBlocks: Map<string, IndexedCode> } {
  const units = sourceUnits(article.blocks);
  const byBlock = new Map(units.flatMap(u => u.blockIds.map(id => [id, u.id] as const)));
  const codeBlocks = new Map<string, IndexedCode>();
  for (const { kind, id, code, lang } of article.blocks) {
    if (kind === 'code' && code) codeBlocks.set(id, { id, lang, lines: codeLines(code) });
  }
  const codeMode = article.sourceKind === 'code' || article.sourceMeta !== undefined;
  return {
    sourceVersion: computeSourceVersion(article),
    codeBlocks, codeUnits:byBlock,
    images: new Map(article.images.map((img) => [img.id, img])),
    markdown: article.markdown,
    imageUnits: imageUnits(units),
    ...(codeMode ? {
      sourceKind: article.sourceKind ?? 'code' as const,
      ...(article.sourceMeta !== undefined && { sourceMeta: article.sourceMeta }),
      rawLines: plainLines(article.markdown),
    } : {}),
  };
}

/** 只对素材内容做版本指纹，不包含访问时间。对象键顺序不影响结果，块顺序影响结果。 */
export function computeSourceVersion({ id, title, markdown, blocks, images, sourceKind, sourceMeta }: SourceArticle): string {
  const base = [id, title, markdown, blocks, images];
  const text = JSON.stringify(
    sourceKind === 'code' || sourceMeta !== undefined ? [...base, sourceKind, sourceMeta] : base,
    (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v,
  );
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b);
  }
  return [a, b].map(n => (n >>> 0).toString(16).padStart(8, '0')).join('');
}

/** 提示只指向唯一可定位的原文章节，绝不把省略标记当成代码错误。 */
export function truncatedFromSourceUnit(code: string | undefined, source?: ArticleIndex): string | undefined {
  if (!source?.codeBlocks || !code || !/(?:…|\.\.\.)$/.test(code)) return;
  const prefix = code.replace(/(?:…|\.\.\.)$/, '');
  if (!prefix.trim()) return;
  const matches = new Set<string | undefined>();
  for (const block of source.codeBlocks.values()) {
    const original = block.lines.join('');
    if (original === code) return;
    if (original.length > prefix.length && original.startsWith(prefix)) matches.add(source.codeUnits?.get(block.id));
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}
