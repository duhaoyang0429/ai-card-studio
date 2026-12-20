import {
  computeSourceVersion,
  isCodeSource,
  observationPage,
  plainLines,
  sourceUnits,
  type CodeSourceMeta,
  type CodeSymbol,
  type ReadObservation,
  type SourceArticle,
  type SourceBlock,
  type SourceToolName,
} from '@rcs/shared';

const MAX_RANGE_LINES = 120;
const MAX_QUERY_HITS = 20;
const MAX_CONTEXT_LINES = 5;

function blockText(b: SourceBlock): string {
  switch (b.kind) {
    case 'code':
      return `[code|${b.id}|${b.lang ?? ''}]\n${b.code ?? ''}`;
    case 'image':
      return `[image|${b.id}|${b.imageId ?? ''}] ${b.text ?? ''}`;
    case 'ul':
    case 'ol':
      return `[${b.kind}|${b.id}]\n${(b.items ?? []).join('\n')}`;
    default:
      return `[${b.kind}|${b.id}] ${b.text ?? ''}`;
  }
}

function formatNumberedLine(lineNo: number, text: string): string {
  return `${lineNo} | ${text}`;
}

function symbolOutline(meta: CodeSourceMeta): string {
  const lines: string[] = [];
  lines.push(`${meta.fileName}（${meta.language}，共 ${meta.lineCount} 行）`);
  if (meta.instruction) lines.push(`创作要求：${meta.instruction}`);
  lines.push(`语法错误：${meta.hasSyntaxError ? '有（大纲为容错解析结果）' : '无'}`);
  if (meta.imports.length) {
    lines.push('imports：');
    for (const imp of meta.imports) lines.push(`  ${imp}`);
  }
  lines.push('符号大纲：');
  for (const symbol of meta.symbols) {
    const annotations = symbol.annotations?.length ? ' ' + symbol.annotations.join(' ') : '';
    lines.push(`[${symbol.id}] ${symbol.kind} ${symbol.name} L${symbol.startLine}-L${symbol.endLine}${annotations}`);
    lines.push(`  签名：${symbol.signature}`);
    if (symbol.calls?.length) lines.push(`  调用：${symbol.calls.join(', ')}`);
  }
  return lines.join('\n');
}

function parseContextLines(raw: unknown, fallback: number): number | string {
  if (raw === undefined) return fallback;
  if (!Number.isSafeInteger(raw) || (raw as number) < 0 || (raw as number) > MAX_CONTEXT_LINES) {
    return `contextLines 必须是 0 到 ${MAX_CONTEXT_LINES} 的整数`;
  }
  return raw as number;
}

function readCodeSource(
  article: SourceArticle,
  meta: CodeSourceMeta,
  args: Record<string, unknown>,
  page: (text: string, unit?: string) => ReadObservation,
): ReadObservation {
  const lines = plainLines(article.markdown);
  const total = Math.min(meta.lineCount, lines.length);
  const lineText = (lineNo: number) => lines[lineNo - 1] ?? '';
  const { symbolId, startLine, endLine, query, contextLines } = args;

  const hasSymbol = symbolId !== undefined;
  const hasRange = startLine !== undefined || endLine !== undefined;
  const hasQuery = query !== undefined;
  const modes = [hasSymbol, hasRange, hasQuery].filter(Boolean).length;
  if (modes === 0) {
    return { ok: false, error: '源码模式请提供 symbolId、startLine+endLine 或 query 之一' };
  }
  if (modes > 1) {
    return { ok: false, error: 'symbolId、startLine+endLine、query 三种读取方式不能同时使用' };
  }

  const context = parseContextLines(contextLines, hasQuery ? 1 : 0);
  if (typeof context === 'string') return { ok: false, error: context };

  if (hasSymbol) {
    if (typeof symbolId !== 'string' || !symbolId.trim()) {
      return { ok: false, error: '请提供有效的 symbolId，例如 sym_2' };
    }
    const symbol: CodeSymbol | undefined = meta.symbols.find((s) => s.id === symbolId);
    if (!symbol) return { ok: false, error: '符号编号不存在，请先用 outline_source 查看 symbolId' };
    const from = Math.max(1, symbol.startLine - context);
    const to = Math.min(total, symbol.endLine + context);
    const rows: string[] = [`[${meta.fileName} ${symbol.id} ${symbol.name} L${from}-L${to}]`];
    for (let n = from; n <= to; n++) rows.push(formatNumberedLine(n, lineText(n)));
    return page(rows.join('\n'), symbol.id);
  }

  if (hasRange) {
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) {
      return { ok: false, error: 'startLine 和 endLine 必须是整数，且需要成对传入' };
    }
    const from = startLine as number;
    const to = endLine as number;
    if (from < 1 || from > total || to < 1 || to > total) {
      return { ok: false, error: `行号超出范围，${meta.fileName} 共 ${meta.lineCount} 行（1-based）` };
    }
    if (to < from) return { ok: false, error: 'endLine 必须大于等于 startLine' };
    if (to - from + 1 > MAX_RANGE_LINES) {
      return { ok: false, error: `单次最多读取 ${MAX_RANGE_LINES} 行，请缩小行号区间后分次读取` };
    }
    const rows: string[] = [`[${meta.fileName} L${from}-L${to}]`];
    for (let n = from; n <= to; n++) rows.push(formatNumberedLine(n, lineText(n)));
    return page(rows.join('\n'), `L${from}-${to}`);
  }

  if (typeof query !== 'string' || !query.trim()) {
    return { ok: false, error: 'query 必须是非空字符串' };
  }
  const hits: number[] = [];
  let totalHits = 0;
  for (let i = 0; i < total; i++) {
    if (lineText(i + 1).includes(query)) {
      totalHits++;
      if (hits.length < MAX_QUERY_HITS) hits.push(i + 1);
    }
  }
  const unit = `query:${query.slice(0, 40)}`;
  if (!hits.length) {
    return page(`[${meta.fileName} query=${JSON.stringify(query)}] 未找到字面量匹配行`, unit);
  }
  const numbers = new Set<number>();
  for (const hit of hits) {
    const from = Math.max(1, hit - context);
    const to = Math.min(total, hit + context);
    for (let n = from; n <= to; n++) numbers.add(n);
  }
  const sorted = [...numbers].sort((a, b) => a - b);
  const rows = [`[${meta.fileName} query=${JSON.stringify(query)}] 命中 ${totalHits} 行${totalHits > MAX_QUERY_HITS ? `（仅显示前 ${MAX_QUERY_HITS} 条命中）` : ''}`];
  let previous = 0;
  for (const n of sorted) {
    if (previous && n > previous + 1) rows.push('--');
    rows.push(formatNumberedLine(n, lineText(n)));
    previous = n;
  }
  return page(rows.join('\n'), unit);
}

/** 沿用初稿 sources 的章节编号，不按正文长度过滤，纯代码或纯图片章节同样可读。 */
export function observeSource(article: SourceArticle, name: SourceToolName, args: unknown): ReadObservation {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '工具参数必须是对象' };
  }
  const { offset = 0, unitId } = args as Record<string, unknown>;
  const page = (text: string, unit?: string) => {
    const result = observationPage(text, offset, unit);
    if (result.ok) result.data.sourceVersion = computeSourceVersion(article);
    return result;
  };

  if (isCodeSource(article) && article.sourceMeta) {
    if (name === 'outline_source') return page(symbolOutline(article.sourceMeta));
    if (name !== 'read_source') return { ok: false, error: '不支持的原文工具' };
    return readCodeSource(article, article.sourceMeta, args as Record<string, unknown>, page);
  }

  const units = sourceUnits(article.blocks);
  if (name === 'outline_source') {
    return page(units.map((u) => `[${u.id}] ${u.title}（${u.blockIds.length} 块，${u.imageIds.length} 图）`).join('\n'));
  }
  if (name !== 'read_source') return { ok: false, error: '不支持的原文工具' };
  const unit = units.find((u) => u.id === unitId);
  if (!unit) return { ok: false, error: '章节编号不存在，请先用 outline_source 查看 unitId' };
  const ids = new Set(unit.blockIds);
  const blocks = article.blocks.filter((b) => ids.has(b.id)).map(blockText);
  return page([`[${unit.id}] ${unit.title}`, ...blocks].join('\n'), unit.id);
}
