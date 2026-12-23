import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  builtinRevisionSkillMarkdown,
  parseRevisionSkillMarkdown,
  resolveRevisionSkill,
  type AgentMessage,
  type RevisionSkill,
  type RevisionSkillTrace,
  type SourceArticle,
} from '@rcs/shared';
import { DEFAULT_PROMPTS } from '../../prompts/default-prompts';
import { AgentController, StepDto } from '../agent.controller';
import { AgentService } from '../agent.service';
import { AGENT_TOOLS, EXPLORE_TOOLS } from '../tools';

const baselineMd = builtinRevisionSkillMarkdown('baseline');

function tempSkill(marker: string, id = 'temp-' + marker.toLowerCase()): RevisionSkill {
  let md = baselineMd
    .replace('\nid: baseline\n', `\nid: ${id}\n`)
    .replace('\nversion: 1.0.0\n', '\nversion: 9.0.0-test\n')
    .replace(
      '优先核实影响结论的数值、名称、条件和例外。证据足够就立即修改已定位的问题，不要等逐页读完再动手。保留无关内容及封面，避免反复润色。',
      `REPLACED_WORK_${marker}`,
    )
    .replace('你拿到的是刚才那份稿的真实排版体检结果，不是估算。', `REPLACED_REVISE_${marker}`)
    .replace('在当前画布代码块的指定行后原样切分，保留缩进、空行、换行符和语言。选择切点即可，不要重抄代码。可按新块 ID 继续拆分。', `REPLACED_TOOL_${marker}`);
  md = md.replace('## todo.preview_hint\n\n', `## todo.preview_hint\n\nREPLACED_PREVIEW_${marker} `);
  return parseRevisionSkillMarkdown(md, `unit-test:${id}.md`);
}

const article: SourceArticle = {
  id: 'article-1', title: '重试机制', markdown: '', images: [], createdAt: '', updatedAt: '',
  blocks: [{ id: 'a', kind: 'h2', text: '重试条件' }, { id: 'b', kind: 'p', text: '只在超时后重试。' }],
};

const user = { id: 'user-1', username: 'tester', role: 'user' };

function harness(customRevise?: string) {
  const calls: Array<{ messages: AgentMessage[]; opts: Record<string, unknown> }> = [];
  const chat = vi.fn(async (messages: AgentMessage[], opts: Record<string, unknown> = {}) => {
    calls.push({ messages: structuredClone(messages), opts });
    return { message: { role: 'assistant', content: 'ok' }, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 }, model: 'offline' };
  });
  const get = (key: string) => (key === 'revise' && customRevise !== undefined
    ? customRevise
    : DEFAULT_PROMPTS.find((p) => p.key === key)!.content);
  const prompts = {
    get: async (key: string) => get(key),
    getResolved: async (key: string) => ({
      content: get(key),
      custom: key === 'revise' && customRevise !== undefined,
    }),
  };
  const service = new AgentService(
    { chat } as never,
    prompts as never,
    { get: async () => article } as never,
    { get: async () => ({ id: 'deck-1', articleId: article.id }) } as never,
    { retrieveForArticle: async () => ({ mode: 'none', matches: [], injectedChars: 0, promptContext: '' }) } as never,
  );
  const controller = new AgentController(service, {} as never);
  return { service, controller, calls, chat };
}

describe('P1 修版 Skill 服务端选择与追踪', () => {
  it('StepDto 白名单校验 revisionSkillId，只接受安全标识而非文件路径', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const parse = (revisionSkillId?: unknown) => pipe.transform(
      { mode: 'explore', messages: [], revisionSkillId, extra: 'discard' }, { type: 'body', metatype: StepDto },
    );
    for (const id of [undefined, 'baseline', 'temp-skill_1']) {
      const dto = await parse(id);
      expect(dto.revisionSkillId).toBe(id);
      expect(dto).not.toHaveProperty('extra');
    }
    for (const bad of ['../baseline', 'skills/revision/baseline.md', 'Baseline', '', 'a/b', 'a b', 1, null, ['baseline']]) {
      await expect(parse(bad), String(bad)).rejects.toThrow(BadRequestException);
    }
  });

  it('Controller 把 revisionSkillId 作为请求级参数传给 AgentService', async () => {
    const step = vi.fn(async () => ({}));
    const controller = new AgentController({ step } as never, {} as never);
    await controller.step(user, 'deck-1', {
      messages: [], mode: 'explore', stepPhase: 'work', enablePreviewVariants: true,
      enableDelegateReview: false, revisionSkillId: 'temp-skill_1',
    } as never);
    expect(step).toHaveBeenCalledWith(
      'deck-1', user.id, [], undefined, 'explore', 'work', true, false, 'temp-skill_1',
    );
  });

  it('不传参数时使用产品默认 baseline，返回完整版本追踪字段', async () => {
    const { service, calls } = harness();
    const response = await service.step('deck-1', user.id, [], 'offline-model', 'explore', 'work', true, false);
    const baseline = resolveRevisionSkill('baseline');
    expect(response.revisionSkill).toEqual(baseline.metadata);
    expect(Object.keys(response.revisionSkill!)).toEqual([
      'revisionSkillId', 'revisionSkillVersion', 'revisionSkillHash', 'revisionSkillSource', 'revisionSkillChars',
    ]);
    const system = calls[0]!.messages[0]!.content!;
    expect(system).toContain('优先核实影响结论的数值、名称、条件和例外。');
    expect(calls[0]!.opts.tools).toBe(EXPLORE_TOOLS);
  });

  it('未知 Skill 或非法标识显式 400 拒绝，不调用模型、不回退', async () => {
    const { service, chat } = harness();
    await expect(service.step('deck-1', user.id, [], undefined, 'explore', 'work', true, false, 'missing-candidate'))
      .rejects.toThrow(BadRequestException);
    await expect(service.step('deck-1', user.id, [], undefined, 'explore', 'work', true, false, 'missing-candidate'))
      .rejects.toThrow(/修版 Skill 不存在：missing-candidate/);
    await expect(service.step('deck-1', user.id, [], undefined, 'explore', 'work', true, false, '../baseline'))
      .rejects.toThrow(/id 不合法/);
    expect(chat).not.toHaveBeenCalled();
  });

  it('临时 Skill 实际改变探索 system prompt 与工具描述，工具集合和 Schema 不变', async () => {
    const skill = tempSkill('ALPHA');
    const { service, calls } = harness();
    const baseline = harness();
    await baseline.service.step('deck-1', user.id, [], 'm', 'explore', 'work', true, false);
    const response = await service.step('deck-1', user.id, [], 'm', 'explore', 'work', true, false, skill);
    expect(response.revisionSkill).toEqual(skill.metadata);
    expect(response.revisionSkill!.revisionSkillId).toBe('temp-alpha');
    expect(response.revisionSkill!.revisionSkillVersion).toBe('9.0.0-test');
    const system = calls[0]!.messages[0]!.content!;
    expect(system).toContain('REPLACED_WORK_ALPHA');
    expect(system).toContain('REPLACED_REVISE_ALPHA');
    expect(system).not.toContain('优先核实影响结论的数值、名称、条件和例外。');
    const tools = calls[0]!.opts.tools as typeof EXPLORE_TOOLS;
    const baseTools = baseline.calls[0]!.opts.tools as typeof EXPLORE_TOOLS;
    expect(tools.map((t) => t.function.name)).toEqual(baseTools.map((t) => t.function.name));
    expect(tools.map((t) => [t.function.name, t.function.parameters]))
      .toEqual(baseTools.map((t) => [t.function.name, t.function.parameters]));
    expect(tools.find((t) => t.function.name === 'split_code')!.function.description).toBe('REPLACED_TOOL_ALPHA');
    expect(baseTools.find((t) => t.function.name === 'split_code')!.function.description).not.toContain('REPLACED_TOOL_ALPHA');
  });

  it('legacy 模式不受 Skill 影响，不注入探索策略也不返回 Skill 元数据', async () => {
    const skill = tempSkill('LEGACY');
    const withSkill = harness();
    const without = harness();
    const a = await withSkill.service.step('deck-1', user.id, [], 'm', 'legacy', 'work', true, false, skill);
    const b = await without.service.step('deck-1', user.id, [], 'm', 'legacy');
    expect(a).toEqual(b);
    expect(a).not.toHaveProperty('revisionSkill');
    expect(withSkill.calls[0]).toEqual(without.calls[0]);
    expect(withSkill.calls[0]!.messages[0]!.content).not.toContain('REPLACED_');
    expect(withSkill.calls[0]!.opts.tools).toBe(AGENT_TOOLS);
    // draft 阶段同样不受影响
    const draftPrompt = await withSkill.service.systemPrompt('draft');
    expect(draftPrompt).toContain('你要把一篇长图文改写成一组小红书图片卡片。');
    expect(draftPrompt).not.toContain('REPLACED_');
  });

  it('用户自定义 revise 提示词优先且不重复注入；未自定义时使用 Skill 的 revise 基线', async () => {
    const skill = tempSkill('CUSTOM');
    const custom = '## 用户自定义修版规则\n只修用户指出的问题。\n\n只改有问题的页，改完调用 measure_layout。指标达标或这一轮已经改不动，立刻 finish。不要空转。';
    const customRun = harness(custom);
    await customRun.service.step('deck-1', user.id, [], 'm', 'explore', 'work', true, false, skill);
    const system = customRun.calls[0]!.messages[0]!.content!;
    expect(system).toContain('## 用户自定义修版规则');
    expect(system).toContain('REPLACED_WORK_CUSTOM');
    expect(system).not.toContain('REPLACED_REVISE_CUSTOM');
    expect(system.split('只修用户指出的问题。').length - 1).toBe(1);
    expect(system).not.toContain('只改有问题的页，改完调用 measure_layout。指标达标或这一轮已经改不动，立刻 finish。不要空转。');
    // 外部 Agent 简报与重置仍读取用户配置
    expect(await customRun.service.systemPrompt('revise')).toContain('## 用户自定义修版规则');

    const defaultRun = harness();
    await defaultRun.service.step('deck-1', user.id, [], 'm', 'explore', 'work', true, false, skill);
    const defaultSystem = defaultRun.calls[0]!.messages[0]!.content!;
    expect(defaultSystem).toContain('REPLACED_REVISE_CUSTOM');
    expect(defaultSystem).not.toContain('## 用户自定义修版规则');
    expect(defaultSystem.split('REPLACED_REVISE_CUSTOM').length - 1).toBe(1);
  });

  it('不同 Revise Skill 并发请求互相隔离', async () => {
    const a = tempSkill('CONCA', 'temp-conc-a');
    const b = tempSkill('CONCB', 'temp-conc-b');
    const seen = new Map<string, string>();
    const chat = vi.fn(async (messages: AgentMessage[], opts: Record<string, unknown> = {}) => {
      await new Promise((r) => setTimeout(r, 5));
      seen.set(String(opts.model), messages[0]!.content!);
      return { message: { role: 'assistant', content: 'ok' }, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
    });
    const service = new AgentService(
      { chat } as never,
      {
        get: async (key: string) => DEFAULT_PROMPTS.find((p) => p.key === key)!.content,
        getResolved: async (key: string) => ({ content: DEFAULT_PROMPTS.find((p) => p.key === key)!.content, custom: false }),
      } as never,
      { get: async () => article } as never,
      { get: async () => ({ id: 'deck-1', articleId: article.id }) } as never,
      { retrieveForArticle: async () => ({ mode: 'none', matches: [], injectedChars: 0, promptContext: '' }) } as never,
    );
    const [ra, rb] = await Promise.all([
      service.step('deck-1', user.id, [], 'model-a', 'explore', 'work', true, false, a),
      service.step('deck-1', user.id, [], 'model-b', 'explore', 'work', true, false, b),
    ]);
    expect(seen.get('model-a')).toContain('REPLACED_WORK_CONCA');
    expect(seen.get('model-a')).not.toContain('REPLACED_WORK_CONCB');
    expect(seen.get('model-b')).toContain('REPLACED_WORK_CONCB');
    expect(seen.get('model-b')).not.toContain('REPLACED_WORK_CONCA');
    expect(ra.revisionSkill?.revisionSkillId).toBe('temp-conc-a');
    expect(rb.revisionSkill?.revisionSkillId).toBe('temp-conc-b');
    expect(ra.revisionSkill?.revisionSkillHash).not.toBe(rb.revisionSkill?.revisionSkillHash);
  });
});
