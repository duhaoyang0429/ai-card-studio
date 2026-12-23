import { NotFoundException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROMPTS } from '../default-prompts';
import { PromptsService } from '../prompts.service';

interface Row {
  key: string;
  title: string;
  content: string;
  custom: boolean;
}

function fakePrisma(initial: Row[] = []) {
  const rows = new Map(initial.map((row) => [row.key, { ...row }]));
  const prisma = {
    prompt: {
      findUnique: async ({ where }: { where: { key: string } }) => rows.get(where.key) ?? null,
      findMany: async () => [...rows.values()].sort((a, b) => a.key.localeCompare(b.key)),
      create: async ({ data }: { data: { key: string; title: string; content: string } }) => {
        const row = { ...data, custom: false };
        rows.set(data.key, row);
        return row;
      },
      update: async ({ where, data }: { where: { key: string }; data: Partial<Row> }) => {
        const next = { ...rows.get(where.key)!, ...data };
        rows.set(where.key, next);
        return next;
      },
    },
  };
  return { prisma, rows };
}

describe('PromptsService 与修版 Skill 的兼容边界', () => {
  it('DEFAULT_PROMPTS 的 revise 来自 baseline Skill，draft 保持原样', () => {
    const revise = DEFAULT_PROMPTS.find((p) => p.key === 'revise')!;
    expect(revise.content).toContain('只改有问题的页，改完调用 measure_layout。指标达标或这一轮已经改不动，立刻 finish。不要空转。');
    expect(revise.content.startsWith('你拿到的是刚才那份稿的真实排版体检结果，不是估算。')).toBe(true);
    const draft = DEFAULT_PROMPTS.find((p) => p.key === 'draft')!;
    expect(draft.content).toContain('你要把一篇长图文改写成一组小红书图片卡片。');
    expect(draft.content).not.toContain('只改有问题的页');
    expect(DEFAULT_PROMPTS.map((p) => p.key)).toEqual(['style', 'draft', 'cover', 'coverArt', 'revise']);
  });

  it('onModuleInit 创建缺失行、刷新未自定义行，但不覆盖用户自定义提示词', async () => {
    const customRow: Row = {
      key: 'revise', title: '用户标题', content: '## 用户自定义修版规则\n只修用户指出的问题。', custom: true,
    };
    const staleRow: Row = { key: 'draft', title: '旧标题', content: '旧初稿', custom: false };
    const { prisma, rows } = fakePrisma([customRow, staleRow]);
    const service = new PromptsService(prisma as never);
    await service.onModuleInit();

    expect(rows.get('revise')).toEqual(customRow);
    expect(await service.get('revise')).toBe(customRow.content);
    expect(await service.getResolved('revise')).toEqual({ content: customRow.content, custom: true });
    const draftSeed = DEFAULT_PROMPTS.find((p) => p.key === 'draft')!;
    expect(rows.get('draft')).toMatchObject({ title: draftSeed.title, content: draftSeed.content, custom: false });
    expect(await service.getResolved('draft')).toEqual({ content: draftSeed.content, custom: false });
    for (const key of ['style', 'cover', 'coverArt']) expect(rows.has(key)).toBe(true);

    // 非自定义 revise 行被刷新成出厂基线（来自 Skill）
    const fresh = fakePrisma([{ key: 'revise', title: '旧', content: '旧基线', custom: false }]);
    await new PromptsService(fresh.prisma as never).onModuleInit();
    expect(fresh.rows.get('revise')).toMatchObject({
      custom: false,
      content: DEFAULT_PROMPTS.find((p) => p.key === 'revise')!.content,
    });
  });

  it('update 标记自定义、reset 恢复 Skill 基线并保留编辑/重置能力', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new PromptsService(prisma as never);
    await service.onModuleInit();
    const updated = await service.update('revise', '## 用户新规则');
    expect(updated).toMatchObject({ content: '## 用户新规则', custom: true });
    expect(await service.getResolved('revise')).toEqual({ content: '## 用户新规则', custom: true });
    const reset = await service.reset('revise');
    expect(reset).toMatchObject({
      custom: false,
      content: DEFAULT_PROMPTS.find((p) => p.key === 'revise')!.content,
    });
    await expect(service.update('missing', 'x')).rejects.toThrow(NotFoundException);
    await expect(service.reset('missing')).rejects.toThrow(NotFoundException);
    expect(rows.get('revise')?.custom).toBe(false);
  });

  it('没有数据库行时 get/getResolved 回退到出厂基线并标记 custom=false', async () => {
    const { prisma } = fakePrisma();
    const service = new PromptsService(prisma as never);
    const seed = DEFAULT_PROMPTS.find((p) => p.key === 'style')!.content;
    expect(await service.get('style')).toBe(seed);
    expect(await service.getResolved('style')).toEqual({ content: seed, custom: false });
  });
});
