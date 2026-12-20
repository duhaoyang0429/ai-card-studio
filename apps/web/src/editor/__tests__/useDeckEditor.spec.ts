import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultCover, defaultDeckSettings, type Deck } from '@rcs/shared';
import { ApiError } from '../../api/client';
import { deckApi } from '../../api/endpoints';
import { createDeckEditor } from '../useDeckEditor';

function initial(version = 15): Deck {
  return { id:'d', articleId:'a', version, settings:defaultDeckSettings(), cover:defaultCover('标题'),
    blocks:[], disabledBlockIds:[], lockedBlockIds:[], lockedPages:[], overlays:[],
    status:'ready', contentType:'opinion', createdAt:'', updatedAt:'' };
}

function fixture() {
  const agent = { running:false, stop:vi.fn() };
  const reload = vi.fn();
  const editor = createDeckEditor(initial(), reload, () => agent);
  const update = vi.spyOn(deckApi, 'update').mockResolvedValue(initial(16));
  const get = vi.spyOn(deckApi, 'get').mockResolvedValue(initial(16));
  const type = (text:string) => editor.updateDeck(d => ({ ...d, blocks:[{ id:'p', kind:'p', text }] }));
  return { ...editor, agent, reload, update, get, type };
}

function deferred() {
  let resolve!: (d:Deck) => void;
  const promise = new Promise<Deck>(done => { resolve = done; });
  return { promise, resolve };
}

const tick = () => vi.advanceTimersByTimeAsync(800);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('编辑器保存与外部更新', () => {
  it('单飞保存，合并在途输入，第二次 PATCH 使用第一次返回的版本且不覆盖新内容', async () => {
    const e = fixture(), first = deferred(), second = deferred();
    e.update.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    e.type('甲');
    await tick();
    e.type('乙');
    e.type('丙');
    await tick();
    expect(e.update).toHaveBeenCalledTimes(1);
    expect(e.update.mock.calls[0]![1].expectedVersion).toBe(15);
    first.resolve(initial(16));
    await vi.advanceTimersByTimeAsync(0);
    expect(e.update.mock.calls[1]![1]).toMatchObject({ expectedVersion:16, blocks:[{ text:'丙' }] });
    expect(e.snapshot().saveState).toBe('saving');
    second.resolve(initial(17));
    await tick();
    expect(e.snapshot()).toMatchObject({ saveState:'saved', deck:{ version:17, blocks:[{ text:'丙' }] } });
    expect(e.update).toHaveBeenCalledTimes(2);
  });

  it('409 保留冲突详情，继续编辑可复制最新本地内容但绝不静默重试', async () => {
    const e = fixture();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard:{ writeText } });
    e.update.mockRejectedValueOnce(new ApiError('冲突',409,{
      code:'DECK_VERSION_CONFLICT', expectedVersion:15, currentVersion:16,
    }));
    e.type('本地');
    await tick();
    expect(e.snapshot()).toMatchObject({ saveState:'conflict', conflict:{
      reason:'http_409', expectedVersion:15, currentVersion:16,
    } });
    e.type('冲突后补充');
    e.retrySave();
    e.externalRevision(17);
    await tick();
    expect(e.update).toHaveBeenCalledTimes(1);
    expect(e.get).not.toHaveBeenCalled();
    await e.copyLocalDraft();
    expect(JSON.parse(writeText.mock.calls[0]![0]).blocks[0].text).toBe('冲突后补充');
    await e.reloadLatest();
    expect(e.reload).toHaveBeenCalledWith(initial(16));
  });

  it('请求在途期间又有输入，409 不会触发排队中的下一次提交', async () => {
    const e = fixture();
    let reject!: (error:Error) => void;
    e.update.mockReturnValueOnce(new Promise<Deck>((_, fail) => { reject = fail; }));
    e.type('旧输入');
    await tick();
    e.type('最新输入');
    reject(new ApiError('版本冲突', 409));
    await tick();
    expect(e.update).toHaveBeenCalledTimes(1);
    expect(e.snapshot()).toMatchObject({ saveState:'conflict', deck:{ blocks:[{ text:'最新输入' }] } });
  });

  it('普通网络错误允许显式重试，保留版本与最新内容', async () => {
    const e = fixture();
    e.update.mockRejectedValueOnce(new Error('offline'));
    e.type('本地输入');
    await tick();
    expect(e.snapshot().saveState).toBe('error');
    e.retrySave();
    await tick();
    expect(e.update.mock.calls[1]![1]).toMatchObject({ expectedVersion:15, blocks:[{ text:'本地输入' }] });
    expect(e.snapshot()).toMatchObject({ saveState:'saved', deck:{ version:16 } });
  });

  it('编辑区卸载后旧稿的 GET 不能重挂旧工作区', async () => {
    const e = fixture(), get = deferred();
    const unmount = e.mount();
    e.get.mockReturnValueOnce(get.promise);
    const pending = e.externalRevision(16);
    unmount();
    get.resolve(initial(16));
    await pending;
    expect(e.reload).not.toHaveBeenCalled();
  });

  it('防抖期间收到外部更新，保留本地、不发送旧稿', async () => {
    const e = fixture();
    e.type('尚未保存');
    expect(e.snapshot().saveState).toBe('pending');
    e.externalRevision(16);
    await tick();
    expect(e.update).not.toHaveBeenCalled();
    expect(e.snapshot()).toMatchObject({ saveState:'conflict', deck:{ blocks:[{ text:'尚未保存' }] } });
  });

  it('在途响应晚于外部通知，不能清掉冲突', async () => {
    const e = fixture(), first = deferred();
    e.update.mockReturnValueOnce(first.promise);
    e.type('发送中');
    await tick();
    expect(e.snapshot().saveState).toBe('saving');
    e.externalRevision(17);
    first.resolve(initial(16));
    await tick();
    expect(e.snapshot()).toMatchObject({ saveState:'conflict', deck:{ blocks:[{ text:'发送中' }] } });
    expect(e.reload).not.toHaveBeenCalled();
  });

  it('保存失败后收到通知，保留文本并禁用普通重试', async () => {
    const e = fixture();
    e.update.mockRejectedValueOnce(new Error('offline'));
    e.type('离线改动');
    await tick();
    expect(e.snapshot().saveState).toBe('error');
    e.externalRevision(16);
    e.retrySave();
    await tick();
    expect(e.snapshot()).toMatchObject({ saveState:'conflict', deck:{ blocks:[{ text:'离线改动' }] } });
    expect(e.update).toHaveBeenCalledTimes(1);
  });

  it('Agent 在运行时优先停止，后续 Agent 更新不再覆盖现场', async () => {
    const e = fixture();
    e.agent.running = true;
    e.updateAgentDeck(d => ({ ...d, status:'generating' }), { persist:false });
    e.externalRevision(16);
    e.updateAgentDeck(d => ({ ...d, status:'ready' }));
    await tick();
    expect(e.agent.stop).toHaveBeenCalledOnce();
    expect(e.snapshot()).toMatchObject({ saveState:'conflict', deck:{ status:'generating' }, userEditSeq:0 });
    expect(e.reload).not.toHaveBeenCalled();
  });

  it('已保存时可自动重载，忽略已见旧版本', async () => {
    const e = fixture();
    await e.externalRevision(15);
    expect(e.get).not.toHaveBeenCalled();
    await e.externalRevision(16);
    expect(e.reload).toHaveBeenCalledWith(initial(16));
  });

  it('自动重载等待期间发生输入，迟到的 GET 不覆盖本地', async () => {
    const e = fixture(), get = deferred();
    e.get.mockReturnValueOnce(get.promise);
    const pending = e.externalRevision(16);
    e.type('新输入');
    get.resolve(initial(16));
    await pending;
    expect(e.reload).not.toHaveBeenCalled();
    expect(e.snapshot()).toMatchObject({ saveState:'conflict', deck:{ blocks:[{ text:'新输入' }] } });
  });

  it('历史恢复锁字段，版本不回退，用户编辑序号排除 Agent 更新', async () => {
    const e = fixture();
    e.updateAgentDeck(d => ({ ...d, status:'generating' }), { persist:false });
    const page = { id:'lock', pageIndex:0, blockIds:['p'], metricsKey:'36|100|theme|true' };
    e.updateDeck(d => ({ ...d, lockedBlockIds:['p'], lockedPages:[page] }));
    await tick();
    expect(e.update.mock.calls[0]![1]).toMatchObject({ lockedBlockIds:['p'], lockedPages:[page] });
    e.undo();
    expect(e.snapshot().deck).toMatchObject({ version:16, lockedBlockIds:[], lockedPages:[] });
    e.redo();
    expect(e.snapshot()).toMatchObject({ userEditSeq:3, deck:{ version:16, lockedBlockIds:['p'], lockedPages:[page] } });
  });
});
