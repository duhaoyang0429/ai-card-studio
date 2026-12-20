import { codeLines, type ArticleIndex, type IndexedCode } from './article-index.js';
import { CARD_BLOCK_KINDS, hasContent, tidyBlock } from './blocks.js';
import { hydrateCodeBlock, isCodeSource } from './code-grounding.js';
import { groundedCaption, isShot } from './images.js';
import type { BlockPatch, CodeFidelity } from './types/agent.js';
import type { CardBlock, CardBlockKind } from './types/deck.js';

/** 段首一行像「7、排行榜」「## 标题」，说明模型把章节标题写进了正文 */
const HEADING_LINE = /^\s*(#{1,4}\s|\d{1,2}\s*[、.．]\s*\S[^\n]{0,30}\n)/;

const isHeadingKind = (k: CardBlockKind | undefined) => k === 'h2' || k === 'h3';

/** 修版只能调内容和分页，不能改章节结构，否则会出现章节重复、截图串节 */
function structureViolation(
  blocks: CardBlock[],
  prev: CardBlock | undefined,
  next: Partial<CardBlock>,
): string | null {
  const kind = next.kind ?? prev?.kind;
  if (prev && isHeadingKind(prev.kind) && !isHeadingKind(kind)) {
    return `不能把标题 ${prev.id} 改成 ${kind}，要合并章节请改 breakHint`;
  }
  if (!prev && isHeadingKind(kind) && blocks.some((b) => isHeadingKind(b.kind) && b.text === next.text)) {
    return `标题「${next.text}」已经存在，不要重复插入`;
  }
  if ((kind === 'p' || kind === 'quote') && next.text && HEADING_LINE.test(next.text)) {
    return `段落里不能写章节标题「${next.text.split('\n')[0]}」`;
  }
  if (!isHeadingKind(kind)) {
    const head = fingerprint({ ...next, kind });
    const dup = blocks.find(
      (b) => b !== prev && b.kind === kind && ((head.length >= DUP_PREFIX && fingerprint(b) === head) || sameFacts(b, next)),
    );
    if (dup) return `和已有的块 ${dup.id} 内容重复，不要再插一遍`;
  }
  return null;
}

/**
 * 组件换个标签重插一遍是模型最常见的重复方式：数字和标题没变，只是「GPT-6 Astra」改叫「最聪明」。
 * 所以按条目里的数字和标题比，六成以上相同就算同一个组件
 */
function sameFacts(a: Partial<CardBlock>, b: Partial<CardBlock>): boolean {
  const facts = (x: Partial<CardBlock>) =>
    new Set(
      [...(x.entries ?? []).map((e) => e.value ?? e.title), ...(x.rows ?? []).flat()]
        .filter((v): v is string => Boolean(v?.trim()))
        .map((v) => v.replace(/\s|\*/g, '')),
    );
  const fa = facts(a);
  const fb = facts(b);
  const smaller = Math.min(fa.size, fb.size);
  if (smaller < 2) return false;
  const shared = [...fa].filter((v) => fb.has(v)).length;
  return shared / smaller >= 0.6;
}

/** 开头这么多字都一样就算重复。模型重复插入时往往整段照抄 */
const DUP_PREFIX = 16;

/** 块里所有能印出来的字连起来取开头。组件没有 text，要把条目和表格的字也算进来，否则重复插一张表拦不住 */
function fingerprint(b: Partial<CardBlock>): string {
  const parts = [
    b.text,
    ...(b.items ?? []),
    ...(b.entries ?? []).flatMap((e) => [e.label, e.title, e.value, e.text]),
    ...(b.rows ?? []).flat(),
  ];
  return parts.filter(Boolean).join('').replace(/\s|\*/g, '').slice(0, DUP_PREFIX);
}

type Vetted = { block: CardBlock; note?: string } | { error: string };

/**
 * 截图块的硬规则：只能用原文里够大的截图，同一张图全篇只出现一次，两张截图不能连着放，
 * 只能放进 sources 含它原文所在节的章节，图注里的具体内容原文必须有。
 * 模型看不到图，这几条不在代码里卡住，它会为了凑张数把表情包当成表格截图、给同一张图换个图注再插一遍、
 * 把没地方放的截图一张接一张堆在最后。
 *
 * others 是除它以外的块，at 是它落在 others 里的位置
 */
function vetImage(others: CardBlock[], at: number, block: CardBlock, source: ArticleIndex): Vetted {
  if (block.kind !== 'image') return { block };
  if (!isShot(source.images.get(block.imageId ?? ''))) {
    return { error: `${block.imageId} 不是可用的截图（不存在，或是表情包、图标这类小图）` };
  }
  const dup = others.find((b) => b.kind === 'image' && b.imageId === block.imageId);
  if (dup) return { error: `截图 ${block.imageId} 已经在块 ${dup.id} 用过，同一张图不能用两次` };
  if (others[at - 1]?.kind === 'image' || others[at]?.kind === 'image') {
    return { error: `截图 ${block.imageId} 不能紧挨着另一张截图，两张图之间要隔着介绍它的段落或组件` };
  }

  const unit = source.imageUnits.get(block.imageId!);
  const chapter = others
    .slice(0, at)
    .reverse()
    .find((b) => b.kind === 'h2');
  if (unit && chapter?.sources?.length && !chapter.sources.includes(unit)) {
    return {
      error: `截图 ${block.imageId} 在原文属于 ${unit}，而 ${chapter.id} 这一章讲的是 ${chapter.sources.join('、')}，不能拿来给别的章节配图`,
    };
  }

  if (block.text?.trim() && !groundedCaption(block.text, source.markdown)) {
    return {
      block: { ...block, text: '' },
      note: `${block.id} 的图注超过 40 字或写了原文里没有的名称、数字，已清空。图注只能复述原文前后文，不要描述你看不到的画面细节`,
    };
  }
  return { block };
}

/** 新块的 id 要避开现有 id，否则替换和删除会误伤 */
function makeIdFactory(existing: CardBlock[]) {
  const used = new Set(existing.map((b) => b.id));
  let n = 0;
  return () => {
    let id: string;
    do {
      id = `n${(n++).toString(36)}`;
    } while (used.has(id));
    used.add(id);
    return id;
  };
}

export interface PatchResult {
  blocks: CardBlock[];
  applied: number;
  /** 引用了不存在的块之类的问题要回报给模型，不然它会以为改动生效了 */
  skipped: string[];
}

/** 一次切片对应一次写入。先校验全部切点，再从当前稿直接复制原始字符。 */
export function splitCode(blocks: CardBlock[], args: unknown): PatchResult {
  const fail = (reason: string): PatchResult => ({ blocks, applied: 0, skipped: [reason] });
  if (!args || typeof args !== 'object') return fail('需要 blockId 和 afterLines');
  const { blockId, afterLines } = args as Record<string, unknown>;
  if (typeof blockId !== 'string' || !blockId.trim()) return fail('请指定有效的代码块 ID');
  const index = blocks.findIndex(b => b.id === blockId);
  const block = blocks[index];
  if (!block || block.kind !== 'code' || typeof block.code !== 'string' || !block.code ||
      blocks.some((b, i) => i !== index && b.id === blockId)) return fail('目标必须是唯一的非空代码块');

  const lines = codeLines(block.code);
  if (lines.length < 2) return fail('单行代码不能再切分');
  if (!Array.isArray(afterLines) || !afterLines.length || afterLines.length >= lines.length ||
      [...afterLines].some((n, i) => !Number.isSafeInteger(n) || n <= (afterLines[i - 1] ?? 0) || n >= lines.length)) {
    return fail('afterLines 需要严格递增的整数，范围 1 至 ' + (lines.length - 1));
  }

  const nextId = makeIdFactory(blocks);
  const { breakHint: _hint, note: _note, ...continuation } = block;
  const ref = block.sourceRef;
  const highlights = block.highlightLines;
  let start = 0;
  const parts = [...afterLines, lines.length].map(end => {
    const base = start ? { ...continuation, id: nextId() } : block;
    const code = lines.slice(start, end).join('');
    const part: CardBlock = { ...base, code };
    if (ref) {
      const absStart = ref.startLine + start;
      const absEnd = ref.startLine + end - 1;
      part.sourceRef = { ...ref, startLine: absStart, endLine: absEnd };
      if (highlights) {
        const kept = highlights.filter((n) => n >= absStart && n <= absEnd);
        if (kept.length) part.highlightLines = kept;
        else delete part.highlightLines;
      }
    }
    start = end;
    return part;
  });
  return { blocks: [...blocks.slice(0, index), ...parts, ...blocks.slice(index + 1)], applied: 1, skipped: [] };
}

export interface CodeProtectionSnapshot {
  groups: CodeGroup[];
  lengths: Map<string, number>;
}

function cloneProtection({groups, lengths}: CodeProtectionSnapshot): CodeProtectionSnapshot {
  const copy = (code: IndexedCode) => ({ ...code, lines:[...code.lines] });
  return {
    groups: groups.map(g => ({
      ...g, original:copy(g.original), reference:g.reference && copy(g.reference), memberBlockIds:[...g.memberBlockIds],
    })),
    lengths:new Map(lengths),
  };
}

interface CodeGroup {
  original: IndexedCode;
  memberBlockIds: string[];
  sourceCodeId?: string;
  /** 初稿只引用部分内容时，允许回到可信原文重新取证，但不能声称原稿已与全文绑定。 */
  reference?: IndexedCode;
}

/** 返回连续行片段的结束位置。摘录末行可不携带下一行之前的分隔符。 */
function fragmentEnd(source: string[], fragment: string[], from = 0): number {
  if (!fragment.length) return -1;
  for (let start = from; start + fragment.length <= source.length; start++) {
    if (fragment.every((line, i) => {
      const ref = source[start + i]!;
      return line === ref || (i === fragment.length - 1 && start + i + 1 < source.length &&
        line === ref.replace(/(?:\r\n|\r|\n)$/, ''));
    })) return start + fragment.length;
  }
  return -1;
}

function isOmissionLabel(block: CardBlock): boolean {
  // 忽略 note、源码、隐藏字段和其他章节的说明。
  let fields: (string | undefined)[];
  switch (block.kind) {
    case 'code': case 'image': return false;
    case 'ol': case 'ul': fields = block.items ?? []; break;
    case 'table': fields = block.rows?.flat() ?? []; break;
    case 'stats': case 'chart':
      fields = [block.kind === 'chart' ? block.label : undefined,
        ...block.entries?.flatMap(e => [e.label, e.value, e.text]) ?? []]; break;
    case 'cards': case 'flow': case 'steps':
      fields = block.entries?.flatMap(e => [block.kind === 'cards' ? e.label : undefined, e.title, e.text]) ?? []; break;
    default: fields = [block.kind === 'callout' ? block.label : undefined, block.text];
  }
  return fields.some(v => v &&
    /(?<!不|未|无|没有)(?:节选|省略|摘录|摘出|摘取|截取|(?:仅展示|只保留).{0,12}(?:代码|片段|行))|\b(?:excerpt|omitted)\b/i.test(v));
}

/** 映射仅在本轮运行有效。校验读取最终可见块，不信任模型报的 ID、行号和摘要。 */
export class CodeProtection {
  private readonly groups: CodeGroup[] = [];
  private readonly sources: IndexedCode[];
  private readonly lengths = new Map<string, number>();

  constructor(blocks: CardBlock[], source: ArticleIndex | undefined, private readonly mode: CodeFidelity = 'excerpt_allowed') {
    this.sources = [...(source?.codeBlocks?.values() ?? [])];
    for (const { id, kind, lang, code } of blocks) {
      if (kind !== 'code' || !code) continue;
      const lines = codeLines(code);
      const matches = this.sources.filter(s => s.lines.join('') === code);
      const bound = matches.length === 1 ? matches[0] : undefined;
      // 兼容初稿只有预览前缀的情形。候选只作额外的逐行校验基准，不覆盖初稿基准。
      const refs = bound ? [] : this.sources.filter(s => (!lang || !s.lang || s.lang === lang) &&
        (fragmentEnd(s.lines, lines) >= 0 || (lines.length > 2 && lines[0]?.trim() &&
          lines[0] === s.lines[0] && lines[1] === s.lines[1])));
      this.groups.push({ original: { id, lang, lines }, memberBlockIds: [id],
        sourceCodeId: bound?.id, reference: bound ?? (refs.length === 1 ? refs[0] : undefined) });
      this.lengths.set(id, lines.length);
    }
  }

  snapshot(): CodeProtectionSnapshot {
    return cloneProtection({ groups: this.groups, lengths: this.lengths });
  }

  restore(snap: CodeProtectionSnapshot): void {
    const { groups, lengths } = cloneProtection(snap);
    this.groups.splice(0, this.groups.length, ...groups);
    this.lengths.clear();
    for (const [id, length] of lengths) this.lengths.set(id, length);
  }

  recordSplit(before: CardBlock[], after: CardBlock[], blockId: string): void {
    const first = before.findIndex(b => b.id === blockId);
    const group = this.groups.find(g => g.memberBlockIds.includes(blockId));
    if (!group || first < 0 || after.length <= before.length) return;
    const parts = after.slice(first, first + after.length - before.length + 1);
    group.memberBlockIds.splice(group.memberBlockIds.indexOf(blockId), 1, ...parts.map(b => b.id));
    for (const b of parts) this.lengths.set(b.id, codeLines(b.code ?? '').length);
  }

  describe(blocks?: CardBlock[]): string {
    const current = blocks && new Map(blocks.map(b => [b.id, b]));
    return this.groups.map(group => {
      const ids = group.memberBlockIds.map(id => {
        const block = current?.get(id);
        if (current && block?.kind !== 'code') return id + '(已移除)';
        const count = block ? codeLines(block.code ?? '').length : this.lengths.get(id)!;
        return id + '(' + count + '行' + (count > 1 ? '，切点1~' + (count - 1) : '') + ')';
      });
      return ids.join('、') + ' → ' + (group.sourceCodeId ?? '未绑定完整原文，基准为初稿');
    }).join('；');
  }

  violations(blocks: CardBlock[], disabledBlockIds: string[] = []): string[] {
    if (!this.groups.length && !blocks.some(b => b.kind === 'code')) return [];
    const hidden = new Set(disabledBlockIds);
    const marked = new Set<number>();
    const parts = new Map<CodeGroup, { lines: string[]; section: number }[]>();
    const groups = [...this.groups];
    const error = (id: string, line: number, reason: string) =>
      ['CODE_FIDELITY ' + id + ' 第 ' + line + ' 行 ' + reason];
    let section = 0;
    let previous = -1;
    for (const block of blocks) {
      const { id, kind, code, lang } = block;
      if (hidden.has(id)) {
        if (this.mode === 'verbatim_full') {
          const owner = this.groups.find(g => g.memberBlockIds.includes(id));
          if (owner) {
            const offset = parts.get(owner)?.reduce((n, part) => n + part.lines.length, 0) ?? 0;
            return error(owner.original.id, offset + 1, '受保护的代码块已隐藏');
          }
        }
        continue;
      }
      if (kind === 'h2') section++;
      if (kind !== 'code') {
        if (isOmissionLabel(block)) marked.add(section);
        continue;
      }
      if (!code || typeof code !== 'string') return error(id, 1, '代码为空');
      const lines = codeLines(code);
      let group = groups.find(g => g.memberBlockIds.includes(id));
      if (!group) {
        // 手动插入的拆分块也要参与拼回。全新代码只能来自可核验的原文。
        const matches = groups.filter(g => fragmentEnd(g.original.lines, lines) >= 0 ||
          (g.reference && fragmentEnd(g.reference.lines, lines) >= 0));
        group = matches.find(g => g === groups[previous]) ?? matches[0];
        if (!group) {
          const ref = this.sources.find(s => fragmentEnd(s.lines, lines) >= 0);
          if (!ref) return error(id, 1, '新增代码不是原文连续行');
          group = { original: ref, sourceCodeId: ref.id, memberBlockIds: [id] };
          groups.push(group);
        }
      }
      const rank = this.groups.indexOf(group);
      if (rank >= 0 && rank < previous) return error(id, 1, '代码组乱序');
      if (rank >= 0) previous = rank;
      if (group.original.lang && lang !== group.original.lang) return error(id, 1, '代码语言发生变化');
      if (!parts.has(group)) parts.set(group, []);
      parts.get(group)!.push({ lines, section });
    }

    for (const group of groups) {
      const { id, lines } = group.original;
      const actual = parts.get(group) ?? [];
      if (!actual.length) return error(id, 1, '代码组已删除或隐藏');
      const joined = actual.flatMap(part => part.lines);
      let diff = 0;
      while (diff < lines.length && joined[diff] === lines[diff]) diff++;
      if (diff === lines.length && diff === joined.length) continue;
      if (this.mode === 'verbatim_full') return error(id, diff + 1, '须按行完整保留代码，请使用 split_code');

      const sources = group.reference && !group.sourceCodeId ? [lines, group.reference.lines] : [lines];
      if (sources.some(ref => joined.length === ref.length && joined.every((l, i) => l === ref[i]))) continue;
      const valid = sources.some(ref => {
        let cursor = 0;
        return actual.every(part => (cursor = fragmentEnd(ref, part.lines, cursor)) >= 0);
      });
      if (!valid || !joined.some(l => l.trim())) return error(id, diff + 1, '请按原顺序引用不重复的连续原行，禁止改写');
      if (actual.some(part => !marked.has(part.section))) return error(id, diff + 1, '请在同章正文标注代码节选或说明省略范围');
    }
    return [];
  }
}

export function applyPatches(blocks: CardBlock[], patches: BlockPatch[], source: ArticleIndex): PatchResult {
  const nextId = makeIdFactory(blocks);
  let out = [...blocks];
  let applied = 0;
  const skipped: string[] = [];

  /** 截图不合规就拒掉；图注编造只清图注，块照样生效 */
  const vetted = (block: CardBlock, others: CardBlock[], at: number): CardBlock | null => {
    const res = vetImage(others, at, block, source);
    if ('error' in res) {
      skipped.push(res.error);
      return null;
    }
    if (res.note) skipped.push(res.note);
    return res.block;
  };

  for (const p of patches) {
    const index = out.findIndex((b) => b.id === p.blockId);

    switch (p.op) {
      case 'replace': {
        if (index === -1) {
          skipped.push(`replace 引用了不存在的块 ${p.blockId}`);
          break;
        }
        const prev = out[index]!;
        const sanitized = sanitize(p.block);
        const hydrationInput: Partial<CardBlock> = { ...prev, ...sanitized, id: prev.id };
        // 仅源码模式下携带 sourceRef 的代码块允许省略 code 交由真实切片水合；其余场景保留旧 code
        if (sanitized.code === undefined && isCodeSource(source) && hydrationInput.sourceRef != null) {
          delete hydrationInput.code;
        }
        const hydrated = hydrateCodeBlock(hydrationInput, sanitized.kind ?? prev.kind, source);
        if (!hydrated.ok) {
          skipped.push(hydrated.error);
          break;
        }
        const violation = structureViolation(out, prev, hydrated.block);
        if (violation) {
          skipped.push(violation);
          break;
        }
        const others = out.filter((_, i) => i !== index);
        const hydratedBlock = { ...hydrated.block, id: prev.id, kind: hydrated.block.kind ?? prev.kind } as CardBlock;
        const next = vetted(hydratedBlock, others, index);
        if (!next) break;
        out[index] = next;
        applied++;
        break;
      }

      case 'remove': {
        if (index === -1) {
          skipped.push(`remove 引用了不存在的块 ${p.blockId}`);
          break;
        }
        if (out[index]!.kind === 'h2') {
          skipped.push(`不能删掉章节标题 ${p.blockId}，原文每一节都要有卡片讲到；这一页太空就 setBreak join 并进上一页`);
          break;
        }
        out.splice(index, 1);
        applied++;
        break;
      }

      case 'insert': {
        const kind = p.block?.kind;
        if (!kind || !CARD_BLOCK_KINDS.includes(kind)) {
          skipped.push(`insert 缺少合法的 kind`);
          break;
        }
        const hydrated = hydrateCodeBlock({ kind, ...sanitize(p.block) }, kind, source);
        if (!hydrated.ok) {
          skipped.push(hydrated.error);
          break;
        }
        const candidate: Partial<CardBlock> = { ...hydrated.block, kind };
        if (!hasContent(candidate)) {
          skipped.push(`insert 的 ${kind} 块没有内容，组件块要带 entries 或 rows`);
          break;
        }
        if (p.blockId && index === -1) {
          skipped.push(`insert 的锚点块 ${p.blockId} 不存在`);
          break;
        }
        const violation = structureViolation(out, undefined, candidate);
        if (violation) {
          skipped.push(violation);
          break;
        }
        const block = vetted({ ...candidate, kind, id: nextId() } as CardBlock, out, index + 1);
        if (!block) break;
        out.splice(index + 1, 0, block);
        applied++;
        break;
      }

      case 'setBreak': {
        if (index === -1) {
          skipped.push(`setBreak 引用了不存在的块 ${p.blockId}`);
          break;
        }
        const { breakHint: _drop, ...rest } = out[index]!;
        if (p.hint === 'break' && rest.kind === 'image') {
          skipped.push(`截图 ${p.blockId} 不能和它的说明文字分页，要换页请把 break 加在说明段上`);
          break;
        }
        out[index] = p.hint ? { ...rest, breakHint: p.hint } : rest;
        applied++;
        break;
      }

      default:
        skipped.push(`未知操作 ${String((p as BlockPatch).op)}`);
    }
  }

  return { blocks: out, applied, skipped };
}

function sanitize(block: Partial<CardBlock> | undefined): Partial<CardBlock> {
  return block ? tidyBlock(block) : {};
}
