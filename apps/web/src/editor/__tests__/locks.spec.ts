import { describe, expect, it } from 'vitest';
import { defaultCover, defaultDeckSettings, type Deck, type LayoutPage } from '@rcs/shared';
import { clearStaleLocks, staleLocks, toggleBlockLock, togglePageLock } from '../locks';

const deck: Deck = {
  id:'d', articleId:'a', contentType:'opinion', cover:defaultCover('locked'),settings:defaultDeckSettings(),
  blocks:[{id:'i',kind:'image',imageId:'img'},{id:'p',kind:'p',text:'sample'}],
  disabledBlockIds:[],overlays:[],lockedBlockIds:[],lockedPages:[],
  version:1,status:'ready',createdAt:'',updatedAt:'',
};
const page: LayoutPage = {index:0,section:'',blockIds:['i'],fill:0.83,overflow:false,continued:false,imageScales:{i:0.75}};

describe('编辑台锁定操作',()=>{
  it('锁页记录独立的块序与图片缩放，整页顺移仍可按成员解锁',()=>{
    const copy=structuredClone(page);
    const locked=togglePageLock(deck,copy);
    copy.blockIds.push('p');
    copy.imageScales!.i = 0.6;
    expect(locked.lockedPages[0]).toMatchObject({blockIds:['i'],imageScales:{i:0.75}});
    const moved={...page,index:1};
    expect(staleLocks(locked,[moved]).count).toBe(0);
    expect(togglePageLock(locked,moved)).toEqual(deck);
  });
  it('手动改布局后只清理失效锁，保留独立内容锁',()=>{
    const locked=togglePageLock(toggleBlockLock(deck,'p'),page);
    const moved={...page,blockIds:['i','p']};
    expect(togglePageLock(locked,moved)).toBe(locked);
    for(const pages of [[moved],[],[{...page,imageScales:{i:0.8}}]]) {
      const stale=staleLocks(locked,pages);
      expect(stale.count).toBe(1);
      expect(clearStaleLocks(locked,stale)).toEqual(toggleBlockLock(deck,'p'));
    }
  });
  it('删除块后允许清理孤立锁，禁止锁定缺失块或空页',()=>{
    const locked=toggleBlockLock(deck,'p');
    expect(toggleBlockLock(locked,'p')).toEqual(deck);
    const deleted={...locked,blocks:locked.blocks.slice(0,1)};
    const stale=staleLocks(deleted,[page]);
    expect(clearStaleLocks(deleted,stale).lockedBlockIds).toEqual([]);
    expect(toggleBlockLock(deck,'missing')).toBe(deck);
    expect(togglePageLock(deck,{...page,blockIds:[]})).toBe(deck);
  });
});
