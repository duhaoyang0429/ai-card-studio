import type { CardBlock, DeckSettings, LockedPageSpec } from './types/deck.js';
import type { LayoutPage } from './types/layout.js';

export function metricsKeyOfSettings(s: DeckSettings): string {
  return `${s.fontSize}|${s.imageScale}|${s.themeId}|${s.marker}`;
}

type Intent = { op: string; blockId: string };
type ContentResult = { ok: true } | { ok: false; code: 'LOCKED_CONTENT_VIOLATION'; blockIds: string[] };

export function checkContentLocks(before: CardBlock[], patches: readonly Intent[],
  lockedBlockIds: string[] = [], lockedPages: LockedPageSpec[] = []): ContentResult {
  const ids = new Set([...lockedBlockIds, ...lockedPages.flatMap(page => page.blockIds)]);
  const existing = new Set(before.map(b => b.id));
  const hits = new Set([...ids].filter(id => !existing.has(id)));
  for (const p of patches) {
    // insert 的 blockId 是插入锚点，页归属变化由真实试排判定。
    if (p && p.op !== 'insert' && ids.has(p.blockId)) hits.add(p.blockId);
  }
  return hits.size ? { ok:false, code:'LOCKED_CONTENT_VIOLATION', blockIds:[...hits] } : { ok:true };
}

function preserved(before: CardBlock[], after: CardBlock[], id: string) {
  const a = before.filter(b => b.id === id);
  const b = after.filter(b => b.id === id);
  return a.length === 1 && b.length === 1 && JSON.stringify(a[0]) === JSON.stringify(b[0]);
}

/** 整稿导入、恢复及清洗产生的间接变化没有可靠的补丁意图，按实际目标稿复核。 */
export function checkLockedBlocks(before: CardBlock[], after: CardBlock[], ids: string[] = []): ContentResult {
  const blockIds = ids.filter(id => !preserved(before, after, id));
  return blockIds.length ? { ok:false, code:'LOCKED_CONTENT_VIOLATION', blockIds } : { ok:true };
}

export function checkPageLocks(before: CardBlock[], after: CardBlock[], pages: LayoutPage[],
  settings: DeckSettings, lockedPages: LockedPageSpec[] = []) {
  for (const spec of lockedPages) {
    const matches = pages.filter(p => p.blockIds.some(id => spec.blockIds.includes(id)));
    const page = matches[0];
    const fail = (reason: string) => ({
      ok:false as const, code:'LOCKED_PAGE_VIOLATION' as const, pageIndex:spec.pageIndex, pageId:spec.id,
      expectedBlockIds:spec.blockIds, actualBlockIds:page?.blockIds ?? [],
      actualSummary:matches.map(p => ({ index:p.index, blockIds:p.blockIds })), reason,
    });
    if (metricsKeyOfSettings(settings) !== spec.metricsKey) return fail('字号、图片宽度、主题或标记发生变化');
    if (!spec.blockIds.every(id => preserved(before, after, id))) return fail('锁页成员块缺失、重复或内容变化');
    if (matches.length !== 1 || !page || JSON.stringify(page.blockIds) !== JSON.stringify(spec.blockIds)) {
      return fail('分页导致锁页成员或顺序变化');
    }
    const ids = new Set([...Object.keys(spec.imageScales ?? {}), ...Object.keys(page.imageScales ?? {})]);
    for (const id of ids) {
      const delta = Math.abs((page.imageScales?.[id] ?? 1) - (spec.imageScales?.[id] ?? 1));
      if (!Number.isFinite(delta) || delta > 0.001 + Number.EPSILON) return fail('图片缩放变化：' + id);
    }
  }
  return { ok:true as const };
}
