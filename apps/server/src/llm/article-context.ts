import {
  isCodeSource,
  isCoreUnit,
  isShot,
  plainLines,
  sourceUnits,
  type CodeSourceMeta,
  type SourceArticle,
  type SourceUnit,
} from '@rcs/shared';

/** 初稿阶段随请求注入的源码头部窗口；超出部分由模型在修版阶段用 read_source 补读。 */
export const CODE_DRAFT_SOURCE_LINES = 400;

/**
 * 把原文压成给模型看的紧凑文本。
 * 不用 JSON 是因为同样的信息 JSON 要多花近一倍的 token，而模型读这种带标记的行式文本同样准确。
 * 图片一行里带上 id 和原始尺寸，模型据此判断它在版面上会占多大地方。
 * 表情包这类小图直接不给模型看：它看不到画面，给了就会被当成截图配上编出来的图注。
 * 每一节开头标上节号，末尾再列一遍章节清单：长文的后半部分模型最容易草草略过，有清单才能逐节对账。
 * 源码模式的素材改为注入创作要求、AST 符号大纲和带 1-based 行号的真实源码。
 */
export function renderArticleContext(article: SourceArticle): string {
  if (isCodeSource(article) && article.sourceMeta) {
    return renderCodeArticleContext(article, article.sourceMeta);
  }

  const imageById = new Map(article.images.map((img) => [img.id, img]));
  const units = sourceUnits(article.blocks);
  const unitStarts = new Map(units.map((u) => [u.blockIds[0], u]));
  const lines: string[] = [`标题：${article.title}`, ''];

  for (const b of article.blocks) {
    const unit = unitStarts.get(b.id);
    if (unit) lines.push(`〔${unit.id}｜${unitLabel(unit)}〕`);

    switch (b.kind) {
      case 'image': {
        const img = b.imageId ? imageById.get(b.imageId) : undefined;
        if (!isShot(img)) break;
        // 模型看不到图，没有图说时要明确告诉它，否则它会照着上下文编一个
        const alt = b.text ? ` ${b.text}` : ' （原文没给图说）';
        lines.push(`[${b.kind}|${img.id}|${img.width}x${img.height}]${alt}`);
        break;
      }
      case 'ul':
      case 'ol':
        lines.push(`[${b.kind}] ${(b.items ?? []).join(' / ')}`);
        break;
      case 'code':
        lines.push(`[code|${b.lang ?? ''}] ${truncate(b.code ?? '', 400)}`);
        break;
      default:
        lines.push(`[${b.kind}] ${b.text ?? ''}`);
    }
  }

  const usable = article.images.filter(isShot);
  lines.push('', `可用配图：${usable.length ? usable.map((i) => i.id).join('、') : '无'}`);
  lines.push('', '原文章节清单（标「核心」的每一节都必须被某个 h2 的 sources 覆盖）：');
  lines.push(...units.map((u) => `${u.id} ${u.title}（${unitLabel(u)}）`));

  return lines.join('\n');
}

/** AST 符号大纲：初稿、探索提示词和独立审查共用同一份确定性结构。 */
export function renderCodeOutline(meta: CodeSourceMeta): string {
  const lines: string[] = [];
  lines.push(`${meta.fileName}（${meta.language}，共 ${meta.lineCount} 行）`);
  lines.push(`语法错误：${meta.hasSyntaxError ? '有（大纲为容错解析结果）' : '无'}`);
  if (meta.imports.length) {
    lines.push('imports：');
    for (const imp of meta.imports) lines.push(`  ${imp}`);
  }
  lines.push('符号大纲：');
  for (const symbol of meta.symbols) {
    const annotations = symbol.annotations?.length ? ' ' + symbol.annotations.join(' ') : '';
    lines.push(
      `[${symbol.id}] ${symbol.kind} ${symbol.name} L${symbol.startLine}-L${symbol.endLine}${annotations}`,
    );
    lines.push(`  签名：${symbol.signature}`);
    if (symbol.calls?.length) lines.push(`  调用：${symbol.calls.join(', ')}`);
  }
  return lines.join('\n');
}

/** 真实源码的 1-based 行号文本；maxLine 可限制头部窗口。 */
export function renderNumberedSource(markdown: string, maxLine?: number): string {
  const lines = plainLines(markdown);
  const limit = maxLine === undefined ? lines.length : Math.min(lines.length, maxLine);
  const out: string[] = [];
  for (let i = 0; i < limit; i++) out.push(`${i + 1} | ${lines[i] ?? ''}`);
  return out.join('\n');
}

/** 初稿用：源码不超过 400 行时给全文，超过时只给大纲和头部窗口，并明确提示修版期按需补读。 */
export function renderCodeArticleContext(article: SourceArticle, meta: CodeSourceMeta): string {
  const sourceLines = plainLines(article.markdown).length;
  const total = Math.min(meta.lineCount, sourceLines);
  const head = Math.min(total, CODE_DRAFT_SOURCE_LINES);
  const sections = [
    `源码讲解素材：${meta.fileName}（${meta.language}，共 ${meta.lineCount} 行）`,
    `创作要求：${meta.instruction?.trim() || '（未提供，请围绕源码关键机制、边界和风险设计讲解）'}`,
    '',
    renderCodeOutline(meta),
    '',
    head < total
      ? `真实源码（1-based 行号，仅展示前 ${head} 行；其余 ${total - head} 行未随请求提供，请在修版阶段用 read_source 按 symbolId/startLine+endLine/query 补读，禁止猜测未显示的实现）：`
      : '真实源码（1-based 行号）：',
    renderNumberedSource(article.markdown, head),
  ];
  if (meta.hasSyntaxError) {
    sections.push('', '注意：源码存在局部语法错误，大纲为容错解析结果；不得据此编造缺失实现。');
  }
  return sections.join('\n');
}

/** 探索修版用：只给文件名、行数、创作要求和读码指引，绝不注入源码正文。 */
export function renderCodeStepContext(meta: CodeSourceMeta): string {
  return [
    `源码讲解模式：${meta.fileName}（${meta.language}，共 ${meta.lineCount} 行）`,
    `创作要求：${meta.instruction?.trim() || '（未提供）'}`,
    '源码正文未随请求提供。请先用 outline_source 查看符号大纲，再用 read_source 按 symbolId、startLine+endLine 或 query 读取带真实 1-based 行号的源码。',
  ].join('\n');
}

function unitLabel(u: SourceUnit): string {
  const parts = [`约 ${u.chars} 字`];
  if (u.imageIds.length) parts.push(`${u.imageIds.length} 张图`);
  parts.push(isCoreUnit(u) ? '核心' : '可略');
  return parts.join('，');
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…（代码已截断）`;
}
