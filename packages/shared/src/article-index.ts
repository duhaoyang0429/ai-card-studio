import { imageUnits, sourceUnits } from './outline.js';
import type { SourceArticle, SourceImage } from './types/source.js';

/** 排版体检和修版补丁都要对照的原文信息，打开一篇文章时算一次 */
export interface ArticleIndex {
  images: Map<string, SourceImage>;
  markdown: string;
  /** 截图 id → 它在原文里所属的节（SourceUnit.id） */
  imageUnits: Map<string, string>;
  /** 老的离线夹具可能没有索引，此时只校验初始稿件。 */
  codeBlocks?: Map<string, IndexedCode>;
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

export function buildArticleIndex(article: SourceArticle): ArticleIndex & { codeBlocks: Map<string, IndexedCode> } {
  const codeBlocks = new Map<string, IndexedCode>();
  for (const { kind, id, code, lang } of article.blocks) {
    if (kind === 'code' && code) codeBlocks.set(id, { id, lang, lines: codeLines(code) });
  }
  return {
    codeBlocks,
    images: new Map(article.images.map((img) => [img.id, img])),
    markdown: article.markdown,
    imageUnits: imageUnits(sourceUnits(article.blocks)),
  };
}
