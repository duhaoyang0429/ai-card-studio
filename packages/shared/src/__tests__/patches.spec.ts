import { describe, expect, it } from 'vitest';
import {
  applyPatches,
  buildArticleIndex,
  codeLines,
  CodeProtection,
  splitCode,
  verifyCodeGrounding,
  type ArticleIndex,
  type CardBlock,
  type SourceImage,
} from '../index.js';

function makeImage(id: string, overrides: Partial<SourceImage> = {}): SourceImage {
  return {
    id,
    origin: `https://example.com/${id}.png`,
    url: `/static/${id}.png`,
    width: 1200,
    height: 800,
    ...overrides,
  };
}

function makeSource(): ArticleIndex {
  return {
    markdown: [
      '## 第一章 性能对比',
      'Jev 响应速度只需要 70ms，处理 1000 封邮件只花了 15.6 秒，比 DeepSeek 快了接近两倍。',
      '## 第二章 接入方式',
      '通过 TypeSafeClient 和 Vercel AI SDK 都可以直接调用。',
    ].join('\n'),
    images: new Map<string, SourceImage>([
      ['img0', makeImage('img0')],
      ['img1', makeImage('img1')],
      ['img2', makeImage('img2')],
      ['small', makeImage('small', { width: 200, height: 200 })],
      ['upload1', makeImage('upload1', { origin: 'upload:avatar.png' })],
    ]),
    imageUnits: new Map<string, string>([
      ['img0', 's0'],
      ['img1', 's0'],
      ['img2', 's1'],
    ]),
  };
}

function baseBlocks(): CardBlock[] {
  return [
    { id: 'b0', kind: 'h2', text: '性能实测对比', sources: ['s0'] },
    { id: 'b1', kind: 'p', text: '测试 1000 封邮件分类，Jev 仅耗时 15.6 秒。' },
    {
      id: 'b2',
      kind: 'stats',
      entries: [
        { label: 'Jev', value: '15.6秒', text: '每秒 64 封' },
        { label: 'DeepSeek', value: '48.9秒', text: '每秒 20 封' },
      ],
    },
    { id: 'b3', kind: 'h2', text: '快速接入方式', sources: ['s1'] },
    { id: 'b4', kind: 'p', text: '可以通过 TypeSafeClient 直接调用接口。' },
  ];
}

const codeBlock = (code: string, id = 'code'): CardBlock => ({ kind: 'code', id, code, lang: 'python' });
const indexed = (...sources: string[]) => buildArticleIndex({
  id: 'article', title: '示例', markdown: '', images: [], createdAt: '', updatedAt: '',
  blocks: sources.map((code, i) => ({ kind: 'code', code, id: 's' + i, lang: 'python' })),
});
const omitted: CardBlock = { kind: 'p', id: 'note', text: '这里只节选返回分支，省略其他代码。' };

describe('split_code', () => {
  it('原文索引保留缩进、连续空行、混合换行与最终换行符', () => {
    const raw = '  def run():\r\n\r\n\tpass\n\nreturn\r';
    expect(indexed(raw).codeBlocks.get('s0')).toEqual({
      id: 's0', lang: 'python', lines: ['  def run():\r\n', '\r\n', '\tpass\n', '\n', 'return\r'],
    });
    expect(codeLines(raw).join('')).toBe(raw);
    expect(codeLines('')).toEqual([]);
    expect(codeLines('end')).toEqual(['end']);
  });

  it('切片保持 ID、语言和原始行尾，后续块不重复批注与分页意图，可再次切分', () => {
    const raw = 'def run():\r\n\r\n\tok\n  next\nend';
    const before: CardBlock[] = [
      { kind: 'p', id: 'n0', text: '例子' },
      { ...codeBlock(raw), breakHint: 'join', note: 'review' },
    ];
    const guard = new CodeProtection(before, indexed(raw), 'verbatim_full');
    const step = splitCode(before, { blockId: 'code', afterLines: [1, 4] });
    expect(step.applied).toBe(1);
    expect(step.skipped).toEqual([]);
    expect(step.blocks.slice(1).map(x => x.code)).toEqual(['def run():\r\n', '\r\n\tok\n  next\n', 'end']);
    expect(step.blocks[1]).toMatchObject({ id: 'code', breakHint: 'join', note: 'review' });
    expect(step.blocks[2]?.lang).toBe('python');
    expect(step.blocks[2]?.breakHint).toBeUndefined();
    expect(step.blocks[2]?.note).toBeUndefined();
    guard.recordSplit(before, step.blocks, 'code');
    const middle = step.blocks[2]!.id;
    const next = splitCode(step.blocks, { blockId: middle, afterLines: [2] });
    guard.recordSplit(step.blocks, next.blocks, middle);
    expect(guard.describe()).toContain(next.blocks[3]!.id);
    expect(guard.describe()).toContain('s0');
    expect(next.blocks.map(b => b.code).join('')).toBe(raw);
    expect(new Set(next.blocks.map(b => b.id)).size).toBe(5);
    expect(guard.violations(next.blocks)).toEqual([]);
    expect(before[1]?.code).toBe(raw);
  });

  it('拒绝越界、重复、乱序、浮点、非代码和不存在的目标，整批零写入', () => {
    const blocks = [codeBlock('x\ny\nz\n'), omitted];
    for (const afterLines of [undefined, '', [], [0], [3], [1, 1], [2, 1], [1, 2.5], [1, '2'], [1, 4]]) {
      const result = splitCode(blocks, { blockId: 'code', afterLines });
      expect(result.applied).toBe(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.blocks).toBe(blocks);
    }
    for (const blockId of ['note', 'missing']) {
      expect(splitCode(blocks, { blockId, afterLines: [1] }).applied).toBe(0);
    }
    expect(splitCode([codeBlock('x\n')], { blockId: 'code', afterLines: [1] }).applied).toBe(0);
  });

  it('切点落在末尾空行时，拆出的代码块仍通过源码溯源校验', () => {
    const raw = 'one\ntwo\n\nthree\nfour';
    const source = buildArticleIndex({
      id: 'a', title: 'Demo.java', markdown: raw, images: [], createdAt: '', updatedAt: '',
      sourceKind: 'code',
      sourceMeta: { language: 'java', fileName: 'Demo.java', lineCount: 5, hasSyntaxError: false, imports: [], symbols: [] },
      blocks: [{ id: 'sb1', kind: 'code', lang: 'java', code: raw }],
    });
    const before: CardBlock[] = [{
      id: 'code', kind: 'code', lang: 'java', code: raw,
      sourceRef: { file: 'Demo.java', startLine: 1, endLine: 5 },
    }];
    const result = splitCode(before, { blockId: 'code', afterLines: [3] });
    expect(result.applied).toBe(1);
    const parts = result.blocks as CardBlock[];
    expect(parts.map((b) => b.code)).toEqual(['one\ntwo\n\n', 'three\nfour']);
    expect(parts.map((b) => b.sourceRef)).toEqual([
      { file: 'Demo.java', startLine: 1, endLine: 3 },
      { file: 'Demo.java', startLine: 4, endLine: 5 },
    ]);
    expect(verifyCodeGrounding(parts, source)).toEqual([]);
  });
});

describe('CodeProtection', () => {
  const raw = 'def run(x):\n\n    check(x)\n    return {"x": x}';
  const initial = [codeBlock(raw)];
  const source = indexed(raw);

  it('严格模式检查删除、改写、空行、隐藏、重复、乱序及切到一行中间', () => {
    const guard = new CodeProtection(initial, source, 'verbatim_full');
    const { blocks } = splitCode(initial, { blockId: 'code', afterLines: [2] });
    guard.recordSplit(initial, blocks, 'code');
    const [a, b] = blocks as [CardBlock, CardBlock];
    expect(guard.violations(blocks)).toEqual([]);
    expect(guard.violations(blocks, [b.id])[0]).toContain('第 3 行');
    expect(guard.violations([...blocks, { ...b, id: 'copy' }], [b.id])).toHaveLength(1);
    expect(guard.violations([a, { ...b, code: '    check(x)\n    return (x,)' }])[0]).toContain('第 4 行');
    for (const bad of [
      [], [a], [b, a], [a, b, { ...b, id: 'copy' }], [a, { ...b, kind: 'p' as const }],
      [{ ...a, code: 'def run(x):\n' }, b], [{ ...a, code: 'def' }, { ...b, code: raw.slice(3) }],
      [{ ...a, code: a.code!.replace(/\n/g, '\r\n') }, b], [a, omitted],
    ]) expect(guard.violations(bad)[0]).toContain('CODE_FIDELITY');
  });

  it('允许手工切成原始行，拒绝添加伪造代码和调换两个独立代码组', () => {
    const guard = new CodeProtection(initial, source, 'verbatim_full');
    const manual = [codeBlock('def run(x):\n\n'), codeBlock('    check(x)\n    return {"x": x}', 'new')];
    expect(guard.violations(manual)).toEqual([]);
    expect(guard.violations([...manual, codeBlock('return 0', 'bad')])).toHaveLength(1);
    const both = [...initial, codeBlock('pass', 'b')];
    const groups = new CodeProtection(both, indexed(raw, 'pass'), 'verbatim_full');
    expect(groups.violations(both)).toEqual([]);
    expect(groups.violations([...both].reverse())).toHaveLength(1);
  });

  it('节选必须可见标明省略范围，批注、隐藏标签或其他章节不算', () => {
    const guard = new CodeProtection(initial, source, 'excerpt_allowed');
    const excerpt = codeBlock('    check(x)');
    expect(guard.violations([excerpt, omitted])).toEqual([]);
    expect(guard.violations([excerpt, { id: 'a', kind: 'cards', entries: [{ label: '代码节选', title: '示例' }] }])).toEqual([]);
    expect(guard.violations([{ ...excerpt, note: '省略' }])).toHaveLength(1);
    expect(guard.violations([excerpt, omitted], ['note'])).toHaveLength(1);
    expect(guard.violations([excerpt, { kind: 'h2', id: 'section', text: '其他' }, omitted])).toHaveLength(1);
    expect(guard.violations([excerpt, { ...omitted, text: '没有省略' }])).toHaveLength(1);
    expect(guard.violations([excerpt, { ...omitted, text: '去重时只保留第一次出现的记录' }])).toHaveLength(1);
  });

  it('一段只能摘连续原行，多段允许留空缺，不允许重叠、倒序或改写', () => {
    const guard = new CodeProtection(initial, source, 'excerpt_allowed');
    const start = codeBlock('def run(x):');
    const end = codeBlock('    return {"x": x}', 'tail');
    expect(guard.violations([start, end, omitted])).toEqual([]);
    for (const parts of [
      [codeBlock(start.code + '\n' + end.code)], [end, start], [start, { ...start, id: 'copy' }],
      [codeBlock('    return (x,)')], [codeBlock('return {"x": x}')], [codeBlock('def run')],
    ]) expect(guard.violations([...parts, omitted])).toHaveLength(1);
  });

  it('不对缺源、同文多源、已节选稿谎报全文保真，允许补回可核对的原文', () => {
    for (const index of [makeSource(), indexed(raw, raw)]) {
      const guard = new CodeProtection(initial, index, 'verbatim_full');
      expect(guard.describe()).toContain('未绑定');
      expect(guard.violations(initial)).toEqual([]);
      expect(guard.violations([codeBlock('pass')])).toHaveLength(1);
    }
    const excerpt = [codeBlock('def run(x):')];
    const guard = new CodeProtection(excerpt, source, 'excerpt_allowed');
    expect(guard.describe()).toContain('未绑定');
    expect(guard.violations(initial)).toEqual([]);
    expect(guard.violations([codeBlock('def run(x):\nreturn (x,)'), omitted])).toHaveLength(1);
    const added = new CodeProtection([], source, 'excerpt_allowed');
    expect(added.violations(initial)).toEqual([]);
    expect(added.violations([codeBlock('invented'), omitted])).toHaveLength(1);
  });

  it('已截断的预览稿可改用可核验的原文末行，但不能任意改写或只留空行', () => {
    const preview = [codeBlock('header\none\npartial…')];
    const index = indexed('header\none\npartial\n\nlast');
    const guard = new CodeProtection(preview, index);
    const final = [codeBlock('last'), omitted];
    expect(guard.violations(preview)).toEqual([]);
    expect(guard.violations(final)).toEqual([]);
    expect(guard.describe(final)).toContain('1行');
    expect(guard.violations([codeBlock('edited'), omitted])).toHaveLength(1);
    expect(guard.violations([codeBlock('\n'), omitted])).toHaveLength(1);
  });
});

describe('applyPatches', () => {
  it('applies valid replace, insert, setBreak, and remove patches in sequence', () => {
    const source = makeSource();
    const res = applyPatches(
      baseBlocks(),
      [
        { op: 'replace', blockId: 'b1', block: { text: '实测 1000 封邮件，Jev 耗时 15.6 秒。' } },
        { op: 'insert', blockId: 'b1', block: { kind: 'image', imageId: 'img0', text: 'Jev 处理 1000 封邮件耗时 15.6 秒' } },
        { op: 'setBreak', blockId: 'b3', hint: 'join' },
        { op: 'remove', blockId: 'b4' },
      ],
      source,
    );

    expect(res.applied).toBe(4);
    expect(res.skipped).toEqual([]);
    expect(res.blocks.find((b) => b.id === 'b1')?.text).toBe('实测 1000 封邮件，Jev 耗时 15.6 秒。');
    expect(res.blocks.find((b) => b.kind === 'image')?.imageId).toBe('img0');
    expect(res.blocks.find((b) => b.id === 'b3')?.breakHint).toBe('join');
    expect(res.blocks.some((b) => b.id === 'b4')).toBe(false);
  });

  it('blocks structural violations: removing h2, changing h2 kind, duplicate h2, or heading inside paragraph', () => {
    const source = makeSource();
    const res = applyPatches(
      baseBlocks(),
      [
        { op: 'remove', blockId: 'b0' },
        { op: 'replace', blockId: 'b0', block: { kind: 'p', text: '降级成段落' } },
        { op: 'insert', blockId: 'b4', block: { kind: 'h2', text: '性能实测对比' } },
        { op: 'insert', blockId: 'b4', block: { kind: 'p', text: '## 伪装成正文的标题\n正文内容' } },
      ],
      source,
    );

    expect(res.applied).toBe(0);
    expect(res.skipped).toHaveLength(4);
    expect(res.skipped[0]).toContain('不能删掉章节标题');
    expect(res.skipped[1]).toContain('不能把标题');
    expect(res.skipped[2]).toContain('已经存在');
    expect(res.skipped[3]).toContain('段落里不能写章节标题');
  });

  it('rejects duplicate paragraphs and components with overlapping facts', () => {
    const source = makeSource();
    const res = applyPatches(
      baseBlocks(),
      [
        {
          op: 'insert',
          blockId: 'b1',
          block: { kind: 'p', text: '测试 1000 封邮件分类，Jev 仅耗时 15.6 秒，顺便加一句尾巴。' },
        },
        {
          op: 'insert',
          blockId: 'b2',
          block: {
            kind: 'stats',
            entries: [
              { label: '最快的模型', value: '15.6秒', text: '换个标签' },
              { label: '对照组', value: '48.9秒', text: '换个说法' },
            ],
          },
        },
      ],
      source,
    );

    expect(res.applied).toBe(0);
    expect(res.skipped).toHaveLength(2);
    expect(res.skipped.every((msg) => msg.includes('内容重复'))).toBe(true);
  });

  it('enforces image vetting rules: min size, no upload images, no duplicates, no adjacent images, no cross-chapter images', () => {
    const source = makeSource();
    const res = applyPatches(
      baseBlocks(),
      [
        // 小图和用户上传图不允许插入
        { op: 'insert', blockId: 'b1', block: { kind: 'image', imageId: 'small' } },
        { op: 'insert', blockId: 'b1', block: { kind: 'image', imageId: 'upload1' } },
        // s1 章节的 img2 不能插进只讲 s0 的第一章
        { op: 'insert', blockId: 'b1', block: { kind: 'image', imageId: 'img2' } },
        // 合法插入 img0
        { op: 'insert', blockId: 'b1', block: { kind: 'image', imageId: 'img0' } },
        // 同一张 img0 重复插入被拒
        { op: 'insert', blockId: 'b2', block: { kind: 'image', imageId: 'img0' } },
      ],
      source,
    );

    expect(res.applied).toBe(1);
    expect(res.skipped).toHaveLength(4);
    expect(res.skipped[0]).toContain('不是可用的截图');
    expect(res.skipped[1]).toContain('不是可用的截图');
    expect(res.skipped[2]).toContain('不能拿来给别的章节配图');
    expect(res.skipped[3]).toContain('同一张图不能用两次');

    // 紧挨着已有图片插入另一张合法 s0 截图 img1 也会被拒
    const imgBlock = res.blocks.find((b) => b.kind === 'image')!;
    const adjacent = applyPatches(
      res.blocks,
      [
        { op: 'insert', blockId: imgBlock.id, block: { kind: 'image', imageId: 'img1' } },
        { op: 'setBreak', blockId: imgBlock.id, hint: 'break' },
      ],
      source,
    );
    expect(adjacent.applied).toBe(0);
    expect(adjacent.skipped[0]).toContain('不能紧挨着另一张截图');
    expect(adjacent.skipped[1]).toContain('不能和它的说明文字分页');
  });

  it('strips ungrounded image captions while still applying the image block and reporting a note', () => {
    const source = makeSource();
    const res = applyPatches(
      baseBlocks(),
      [
        {
          op: 'insert',
          blockId: 'b1',
          block: { kind: 'image', imageId: 'img0', text: '图中 GPT-99 跑了 9999 分' },
        },
      ],
      source,
    );

    expect(res.applied).toBe(1);
    const inserted = res.blocks.find((b) => b.kind === 'image');
    expect(inserted?.text).toBe('');
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]).toContain('已清空');
  });

  it('reports skipped reasons for missing target blocks or invalid empty inserts', () => {
    const source = makeSource();
    const res = applyPatches(
      baseBlocks(),
      [
        { op: 'replace', blockId: 'missing', block: { text: 'hello' } },
        { op: 'remove', blockId: 'missing' },
        { op: 'insert', blockId: 'b1', block: { kind: 'stats', entries: [] } },
      ],
      source,
    );

    expect(res.applied).toBe(0);
    expect(res.skipped).toHaveLength(3);
  });
});

it('M3.1 回归：Markdown 模式 replace 代码块仅改 lang 时保留原有 code', () => {
  const source = makeSource();
  const blocks: CardBlock[] = [codeBlock('print("keep")\nreturn 0', 'c')];
  const res = applyPatches(blocks, [
    { op: 'replace', blockId: 'c', block: { lang: 'python3' } },
  ], source);
  expect(res.applied).toBe(1);
  expect(res.skipped).toEqual([]);
  expect(res.blocks[0]).toMatchObject({
    id: 'c', kind: 'code', lang: 'python3', code: 'print("keep")\nreturn 0',
  });
});

it('M3.1 源码模式：revise_blocks 仅传 sourceRef 自动水合，篡改 code 硬拒写', () => {
  const raw = 'line1\nline2\nline3\nline4\nline5';
  const meta = {
    language: 'java' as const, fileName: 'Demo.java', lineCount: 5, hasSyntaxError: false,
    imports: [], symbols: [],
  };
  const source = buildArticleIndex({
    id: 'a', title: 'Demo.java', markdown: raw, images: [], createdAt: '', updatedAt: '',
    sourceKind: 'code', sourceMeta: meta,
    blocks: [{ id: 'sb0', kind: 'h2', text: 'Demo.java' }, { id: 'sb1', kind: 'code', lang: 'java', code: raw }],
  });
  const blocks: CardBlock[] = [{ id: 'p', kind: 'p', text: '讲解' }];
  const inserted = applyPatches(blocks, [
    { op: 'insert', blockId: 'p', block: { kind: 'code', sourceRef: { file: 'Demo.java', startLine: 2, endLine: 4 } } },
  ], source);
  expect(inserted.applied).toBe(1);
  const created = inserted.blocks[1]!;
  expect(created).toMatchObject({ code: 'line2\nline3\nline4', lang: 'java' });
  expect(created.sourceRef).toEqual({ file: 'Demo.java', startLine: 2, endLine: 4 });

  const tampered = applyPatches(inserted.blocks, [
    { op: 'replace', blockId: created.id, block: { code: 'line2\nHACKED\nline4' } },
  ], source);
  expect(tampered.applied).toBe(0);
  expect(tampered.skipped[0]).toContain('不一致');
  expect(tampered.blocks[1]!.code).toBe('line2\nline3\nline4');

  const wrongFile = applyPatches(inserted.blocks, [
    { op: 'insert', blockId: 'p', block: { kind: 'code', sourceRef: { file: 'Other.java', startLine: 1, endLine: 2 } } },
  ], source);
  expect(wrongFile.applied).toBe(0);
  expect(wrongFile.skipped[0]).toContain('Other.java');
});

it('M3.1 源码模式：split_code 切分 sourceRef 区间并分流 highlightLines', () => {
  const raw = 'a\nb\nc\nd\ne\nf';
  const meta = {
    language: 'java' as const, fileName: 'Demo.java', lineCount: 6, hasSyntaxError: false,
    imports: [], symbols: [],
  };
  const source = buildArticleIndex({
    id: 'a', title: 'Demo.java', markdown: raw, images: [], createdAt: '', updatedAt: '',
    sourceKind: 'code', sourceMeta: meta,
    blocks: [{ id: 'sb1', kind: 'code', lang: 'java', code: raw }],
  });
  const before: CardBlock[] = [{
    id: 'code', kind: 'code', lang: 'java', code: raw,
    sourceRef: { file: 'Demo.java', startLine: 1, endLine: 6, symbol: 'Demo.run' },
    highlightLines: [2, 6],
  }];
  const result = splitCode(before, { blockId: 'code', afterLines: [2, 4] });
  expect(result.applied).toBe(1);
  const parts = result.blocks as CardBlock[];
  expect(parts.map((b) => b.code)).toEqual(['a\nb\n', 'c\nd\n', 'e\nf']);
  expect(parts.map((b) => b.sourceRef)).toEqual([
    { file: 'Demo.java', startLine: 1, endLine: 2, symbol: 'Demo.run' },
    { file: 'Demo.java', startLine: 3, endLine: 4, symbol: 'Demo.run' },
    { file: 'Demo.java', startLine: 5, endLine: 6, symbol: 'Demo.run' },
  ]);
  expect(parts[0]!.highlightLines).toEqual([2]);
  expect(parts[1]!.highlightLines).toBeUndefined();
  expect(parts[2]!.highlightLines).toEqual([6]);
  expect(verifyCodeGrounding(parts, source)).toEqual([]);
});

it('CodeProtection 保存和恢复都深拷贝行、成员及长度，恢复后可选择不同切点', () => {
  const raw = 'start\r\n\n  middle\nend';
  const before = [codeBlock(raw)];
  const guard = new CodeProtection(before, indexed(raw), 'verbatim_full');
  const cp = guard.snapshot();
  const first = splitCode(before, { blockId:'code', afterLines:[1,2] });
  guard.recordSplit(before, first.blocks, 'code');
  expect(cp.groups[0]!.memberBlockIds).toEqual(['code']);
  expect(cp.lengths.size).toBe(1);
  guard.restore(cp);
  cp.lengths.clear();
  cp.groups[0]!.original.lines[0] = 'changed';
  cp.groups[0]!.memberBlockIds.push('fake');
  expect(guard.snapshot().lengths.get('code')).toBe(4);
  expect(guard.describe()).not.toContain('fake');
  const second = splitCode(before, { blockId:'code', afterLines:[3] });
  guard.recordSplit(before, second.blocks, 'code');
  expect(guard.violations(second.blocks)).toEqual([]);
  expect(second.blocks.map(b => b.code).join('')).toBe(raw);
});
