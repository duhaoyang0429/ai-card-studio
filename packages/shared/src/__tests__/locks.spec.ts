import { describe, expect, it } from 'vitest';
import { defaultDeckSettings } from '../defaults.js';
import { checkContentLocks, checkLockedBlocks, checkPageLocks, metricsKeyOfSettings } from '../locks.js';
import type { CardBlock, LayoutPage } from '../index.js';

const settings = defaultDeckSettings();
const before: CardBlock[] = [{ id:'p', kind:'p', text:'说明' }, { id:'img', kind:'image', imageId:'src' }];
const spec = { id:'lock', pageIndex:0, blockIds:['p','img'], metricsKey:metricsKeyOfSettings(settings),
  imageScales:{ img:0.8 } };
const page: LayoutPage = { index:1, blockIds:['p','img'], section:'测试', continued:false, fill:0.91,
  overflow:false, imageScales:{ img:0.8 } };
const check = (pages: LayoutPage[], after = before, fontSize = settings.fontSize) =>
  checkPageLocks(before, after, pages, { ...settings, fontSize }, [spec]);

describe('锁定约束', () => {
  it.each(['replace','remove','setBreak','split_code'])('%s 命中内容或锁页均拒绝整批', op => {
    const intents = [{ op:'insert',blockId:'p' }, { op, blockId:'img' }];
    for (const out of [checkContentLocks(before, intents, ['img']), checkContentLocks(before, intents, [], [spec])]) {
      expect(out).toEqual({ ok:false, code:'LOCKED_CONTENT_VIOLATION', blockIds:['img'] });
    }
  });
  it('允许以锁定块为插入锚点，拒绝目标稿替换、删除或重复锁定 ID', () => {
    expect(checkContentLocks(before, [{ op:'insert',blockId:'p' }], ['p']).ok).toBe(true);
    for (const after of [[], [...before,...before], [{ ...before[0]!, text:'变化' }]]) {
      expect(checkLockedBlocks(before, after, ['p']).ok).toBe(false);
    }
  });
  it('允许向后整体顺移及 0.001 内浮点差', () => {
    expect(check([{ ...page, index:0, blockIds:['new'] }, { ...page, imageScales:{img:0.801} }])).toEqual({ok:true});
  });
  it('拒绝顺序变化、并入、拆开、丢页、字号变化和文字漂移', () => {
    for (const ids of [['img','p'], ['p','img','new'], ['p'], []]) {
      expect(check([{ ...page, blockIds:ids }])).toMatchObject({
        ok:false, code:'LOCKED_PAGE_VIOLATION', pageIndex:0, expectedBlockIds:spec.blockIds,
        actualBlockIds:ids, reason:expect.any(String),
      });
    }
    expect(check([page], before, settings.fontSize + 1).ok).toBe(false);
    expect(check([page], [{ ...before[0]!, text:'说明 ' }, before[1]!]).ok).toBe(false);
  });
  it('缺省缩放按 1 处理，既不能移除原缩放也不能偷偷增加缩放', () => {
    expect(check([{ ...page, imageScales:{ img:0.8011 } }]).ok).toBe(false);
    expect(check([{ ...page, imageScales:undefined }]).ok).toBe(false);
    expect(checkPageLocks(before,before,[page],settings,[{ ...spec,imageScales:undefined }]).ok).toBe(false);
  });
});
