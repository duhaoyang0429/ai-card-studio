import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultCover, defaultDeckSettings, metricsKeyOfSettings, type Deck } from '@rcs/shared';
import { StudioApi } from '../../../../mcp/src/api';
import { describeLayout } from '../../../../mcp/src/layout';
import { ExternalDraftService } from '../external-draft.service';
import { AgentController } from '../agent.controller';
import { versionConflict } from '../../decks/decks.service';

const user = { id:'owner', role:'user', username:'owner' };
const blocks = [{ kind:'p' as const, text:'正文内容' }];
const draft = { contentType:'opinion' as const, blocks };
const patches = [{ op:'replace' as const, blockId:'p', block:{ text:'改动后的内容' } }];

function fixture() {
  let saved: Deck = {
    id:'d', articleId:'a', version:15, contentType:'opinion', createdAt:'', updatedAt:'',
    cover:defaultCover('标题'), settings:defaultDeckSettings(), blocks:[{ id:'p', ...blocks[0] }],
    disabledBlockIds:[], overlays:[], status:'ready', lockedBlockIds:[], lockedPages:[],
  };
  const article = { id:'a', title:'标题', blocks:[{ id:'s', ...blocks[0] }], images:[], markdown:'' };
  const decks = {
    get: vi.fn(async () => saved),
    update:vi.fn(async (_id:string, _user:string, { expectedVersion, ...patch }: Partial<Deck> & { expectedVersion:number }) => {
      if (saved.version !== expectedVersion) throw versionConflict(expectedVersion, saved.version);
      return saved = { ...saved, ...patch, version:saved.version + 1 };
    }),
  };
  const layouts = { layout:vi.fn(), markExternalChange:vi.fn() };
  const service = new ExternalDraftService({ systemPrompt:async () => '' } as never,
    { get:async () => article } as never, decks as never, layouts as never,
    { retrieveForArticle:async () => ({ promptContext:'' }) } as never, { get:() => 'http://localhost' } as never);
  const controller = new AgentController({} as never, service);
  return { service, decks, layouts, controller };
}

afterEach(() => vi.unstubAllGlobals());

describe('外部写稿版本传递', () => {
  it('读取 v15 后浏览器先保存为 v16，旧初稿、补章、补丁均被拒绝', async () => {
    const { service, decks, layouts, controller } = fixture();
    const { deckVersion: expectedVersion } = await service.brief('d', user.id);
    expect(expectedVersion).toBe(15);
    const layout = await service.layout('d', user.id);
    expect(layout.deckVersion).toBe(15);
    expect(describeLayout(layout)).toContain('deckVersion: 15');
    await decks.update('d', user.id, { expectedVersion, blocks:[{ kind:'p', id:'p', text:'用户手改' }] });
    for (const submit of [
      () => controller.importDraft(user,'d',{ draft, expectedVersion }),
      () => controller.supplement(user,'d',{ blocks, expectedVersion }),
      () => controller.revise(user,'d',{ patches, expectedVersion }),
    ]) {
      await expect(submit()).rejects.toMatchObject({ status:409,
        response:{ code:'DECK_VERSION_CONFLICT', expectedVersion:15, currentVersion:16 } });
    }
    expect(decks.update).toHaveBeenCalledTimes(1);
    expect((await decks.get()).blocks[0].text).toBe('用户手改');
    expect(layouts.markExternalChange).not.toHaveBeenCalled();
  });

  it('提交期间发生竞争时仍使用调用方版本，冲突不会广播成功', async () => {
    const { service, decks, layouts } = fixture();
    decks.update.mockRejectedValueOnce(versionConflict(15,16));
    await expect(service.revise('d',user.id,patches,15)).rejects.toMatchObject({ status:409 });
    expect(decks.update).toHaveBeenCalledWith('d', user.id, expect.objectContaining({ expectedVersion:15 }));
    expect(layouts.markExternalChange).not.toHaveBeenCalled();
  });

  it('三条写路径透传版本，并返回实际保存后的版本', async () => {
    const { controller, decks, layouts } = fixture();
    await expect(controller.revise(user,'d',{ patches, expectedVersion:15 })).resolves.toMatchObject({ deckVersion:16 });
    await expect(controller.importDraft(user,'d',{ draft, expectedVersion:16 })).resolves.toMatchObject({ deckVersion:17 });
    await expect(controller.supplement(user,'d',{ blocks, expectedVersion:17 })).resolves.toMatchObject({ deckVersion:18 });
    expect(decks.update.mock.calls.map(c => c[2].expectedVersion)).toEqual([15,16,17]);
    expect(layouts.markExternalChange).toHaveBeenCalledTimes(3);
  });

  it('拒绝遗漏版本及非法版本', async () => {
    const { service, decks } = fixture();
    for (const v of [undefined, null, -1, 0, 1.1, '15'] as number[]) {
      await expect(service.importDraft('d',user.id,draft,v)).rejects.toMatchObject({ status:400 });
      await expect(service.supplement('d',user.id,blocks,v)).rejects.toMatchObject({ status:400 });
      await expect(service.revise('d',user.id,patches,v)).rejects.toMatchObject({ status:400 });
    }
    expect(decks.get).not.toHaveBeenCalled();
  });

  it('MCP 客户端发送指定版本，遇到 409 提示重新读取且不重试', async () => {
    const send = vi.fn(async (url:string, _init:RequestInit) => url.endsWith('/auth/login')
      ? Response.json({ code:0, data:{token:'local'} })
      : Response.json({ code:409, data:{expectedVersion:15,currentVersion:16} }, {status:409}));
    vi.stubGlobal('fetch', send);
    const api = new StudioApi({ apiUrl:'http://localhost', username:'test', password:'test' } as never);
    for (const submit of [
      () => api.importDraft('d',draft,15), () => api.supplement('d',blocks,15), () => api.revise('d',patches,15),
    ]) await expect(submit()).rejects.toThrow(/409.*15.*16.*get_deck/);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls.slice(1).map(c => JSON.parse(String(c[1].body)).expectedVersion)).toEqual([15,15,15]);
  });
});

describe('MCP 锁定保护', () => {
  it('有页面锁时拒绝全部写入口，不广播变更，过期版本仍优先返回 409', async () => {
    const { controller, decks, layouts } = fixture();
    const deck = await decks.get();
    deck.lockedPages = [{ id:'lock', pageIndex:0, blockIds:['p'], metricsKey:metricsKeyOfSettings(deck.settings) }];
    const before = structuredClone(deck);
    const expectedVersion = 15;
    for (const submit of [
      () => controller.importDraft(user,'d',{ draft, expectedVersion }),
      () => controller.supplement(user,'d',{ blocks, expectedVersion }),
      () => controller.revise(user,'d',{ patches, expectedVersion }),
    ]) await expect(submit()).rejects.toMatchObject({ status:400, response:{ code:'DECK_HAS_LOCKED_PAGES' } });
    await expect(controller.revise(user,'d',{ patches, expectedVersion:14 })).rejects.toMatchObject({ status:409 });
    expect(await decks.get()).toEqual(before);
    expect(decks.update).not.toHaveBeenCalled();
    expect(layouts.markExternalChange).not.toHaveBeenCalled();
  });

  it('内容锁拒绝整体导入和定点修改，允许不影响原块的补章', async () => {
    const { service, decks } = fixture();
    const deck = await decks.get();
    deck.lockedBlockIds = ['p'];
    const original = structuredClone(deck.blocks[0]);
    for (const submit of [
      () => service.importDraft('d',user.id,draft,15),
      () => service.revise('d',user.id,patches,15),
    ]) await expect(submit()).rejects.toMatchObject({ status:400, response:{code:'LOCKED_CONTENT_VIOLATION'} });
    expect(decks.update).not.toHaveBeenCalled();
    await service.supplement('d',user.id,blocks,15);
    expect(await decks.get()).toMatchObject({version:16,lockedBlockIds:['p']});
    expect((await decks.get()).blocks).toContainEqual(original);
  });
});
