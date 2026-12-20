import { checkPageLocks, metricsKeyOfSettings, type Deck, type LayoutPage } from '@rcs/shared';

export function toggleBlockLock(deck: Deck, id: string): Deck {
  const ids = deck.lockedBlockIds ?? [];
  if (ids.includes(id)) return { ...deck, lockedBlockIds:ids.filter(k => k !== id) };
  if (!deck.blocks.some(b => b.id === id)) return deck;
  return { ...deck, lockedBlockIds:[...ids, id] };
}

export function togglePageLock(deck: Deck, page: LayoutPage): Deck {
  const locks = deck.lockedPages ?? [];
  const same = locks.find(l => JSON.stringify(l.blockIds) === JSON.stringify(page.blockIds));
  if (same) return { ...deck, lockedPages:locks.filter(l => l.id !== same.id) };
  if (!page.blockIds.length || locks.some(l => l.blockIds.some(id => page.blockIds.includes(id)))) return deck;
  return { ...deck, lockedPages:[...locks, {
    id:crypto.randomUUID?.() ?? 'page-'+crypto.getRandomValues(new Uint32Array(4)).join('-'),
    pageIndex:page.index, blockIds:[...page.blockIds],
    metricsKey:metricsKeyOfSettings(deck.settings),
    ...(page.imageScales && { imageScales:{...page.imageScales} }),
  }] };
}

// 手改可以让原来的整页拆散。此时按原成员识别失效锁，不能按旧页码误解锁另一页。
export function staleLocks(deck: Deck, pages: LayoutPage[]) {
  const blocks = (deck.lockedBlockIds ?? []).filter(id => !deck.blocks.some(b => b.id === id));
  const pageIds = (deck.lockedPages ?? []).filter(lock =>
    !checkPageLocks(deck.blocks, deck.blocks, pages, deck.settings, [lock]).ok).map(lock => lock.id);
  return { blocks, pageIds, count:blocks.length + pageIds.length };
}

export function clearStaleLocks(deck: Deck, stale: ReturnType<typeof staleLocks>): Deck {
  return { ...deck, lockedBlockIds:deck.lockedBlockIds.filter(id => !stale.blocks.includes(id)),
    lockedPages:deck.lockedPages.filter(p => !stale.pageIds.includes(p.id)) };
}
