import type { Deck } from '@rcs/shared';
import { clearStaleLocks, staleLocks, toggleBlockLock, togglePageLock } from '../../editor/locks';
import type { UpdateDeck } from '../../editor/useDeckEditor';
import type { DeckLayout } from '../../layout/useDeckLayout';
import { Icon } from '../../ui/icons';

export function LockControls({ deck, layout, index, selectedId, disabled, updateDeck }: {
  deck: Deck; layout: DeckLayout; index: number; selectedId: string | null; disabled: boolean; updateDeck: UpdateDeck;
}) {
  const page = layout.pages[index - 1];
  const locks = deck.lockedPages ?? [];
  const ids = deck.lockedBlockIds ?? [];
  if (!page && !ids.length && !locks.length) return null;
  const selected = selectedId && page?.blockIds.includes(selectedId) ? selectedId : undefined;
  const pageLocked = !!page && locks.some(l => JSON.stringify(l.blockIds) === JSON.stringify(page.blockIds));
  const blockLocked = !!selected && ids.includes(selected);
  // 全部隐藏或删除时测高不会 settled，仍须让用户移除旧锁。
  const measurable = layout.settled || !layout.activeBlocks.length;
  const stale = measurable ? staleLocks(deck, layout.pages) : undefined;
  const busy = disabled || !measurable;
  const overlap = !pageLocked && locks.some(l => l.blockIds.some(id => page?.blockIds.includes(id)));
  return (
    <section className="pane-sec ai-locks" aria-label="AI 改稿保护">
      <h3><Icon name="lock" size={14} /> AI 改稿保护
        <span className="pane-count" aria-live="polite">{locks.length} 页 · {ids.length} 块</span>
      </h3>
      {page && <div className="pane-acts">
        <button type="button" className="act" aria-pressed={pageLocked} disabled={busy || overlap}
          onClick={() => updateDeck(prev => prev === deck ? togglePageLock(prev, page) : prev)}>
          {pageLocked && <Icon name="check" size={14} />}{pageLocked ? '解锁本页' : '锁定本页'}
        </button>
        <button type="button" className="act" aria-pressed={blockLocked} disabled={busy || !selected}
          onClick={() => selected && updateDeck(prev => toggleBlockLock(prev, selected))}>
          {blockLocked && <Icon name="check" size={14} />}{blockLocked ? '解锁此块' : '锁定此块'}
        </button>
      </div>}
      <p className="pane-hint">{pageLocked ? 'AI 会保留本页内容和排版。整页可以随前文顺移。' :
        selected ? '锁块保留内容，锁页同时保留排版。你仍可手动编辑。' :
        '选中正文块即可锁定内容。锁定只约束 AI 改稿。'}</p>
      {!!stale?.count && <p className="lock-alert" role="alert">手改后有 {stale.count} 处锁定与当前稿不符。
        <button type="button" disabled={busy} onClick={() => updateDeck(prev =>
          prev === deck ? clearStaleLocks(prev, stale) : prev)}>移除失效锁定</button>
      </p>}
      {!!(locks.length || ids.length) && <details className="lock-list">
        <summary>管理全部锁定</summary>
        {locks.map(lock => {
          const match = layout.pages.find(p => JSON.stringify(p.blockIds) === JSON.stringify(lock.blockIds));
          return <button type="button" key={lock.id} disabled={disabled} onClick={() => updateDeck(prev =>
            ({ ...prev, lockedPages:prev.lockedPages.filter(p => p.id !== lock.id) }))}>
            <span>{match ? '第 '+(match.index+2)+' 张' : '原第 '+(lock.pageIndex+2)+' 张'} · {lock.blockIds.length} 块</span>解锁
          </button>;
        })}
        {ids.map(id => {
          const block = layout.blockMap.get(id);
          return <button type="button" key={id} disabled={disabled} onClick={() => updateDeck(prev =>
            ({ ...prev, lockedBlockIds:prev.lockedBlockIds.filter(k => k !== id) }))}>
            <span>{block?.text || block?.code || block?.items?.join(' ') || id}</span>解锁
          </button>;
        })}
      </details>}
    </section>
  );
}
