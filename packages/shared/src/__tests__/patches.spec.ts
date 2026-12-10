import { describe, expect, it } from 'vitest';
import {
  applyPatches,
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
