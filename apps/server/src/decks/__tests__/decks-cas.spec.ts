import 'reflect-metadata';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { ArgumentsHost } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultCover, defaultDeckSettings, type Deck } from '@rcs/shared';
import { api, ApiError } from '../../../../web/src/api/client';
import { AllExceptionsFilter } from '../../common/all-exceptions.filter';
import { DecksController } from '../decks.controller';
import { DecksService, type DeckPatch } from '../decks.service';

const user = { id: 'owner', username: 'owner', role: 'user' };

// In-memory double for Prisma's conditional update. No database or model credentials.
function fixture() {
  const row = {
    id:'d', articleId:'a', version:15, contentType:'opinion', settings:defaultDeckSettings(),
    blocks:[], disabledBlockIds:[], cover:defaultCover('测试'), status:'ready', createdAt:new Date(), updatedAt:new Date(),
  };
  type Where = { id: string; article: { userId:string }; version?:number };
  const owns = (w: Where) => w.id === row.id && w.article.userId === user.id;
  const deck = {
    findFirst: vi.fn(async ({ where }: { where:Where }) => owns(where) ? { ...row } : null),
    updateMany: vi.fn(async ({ where, data }: { where:Where; data:{ version:{ increment:number } } }) => {
      if (!owns(where) || (where.version !== undefined && where.version !== row.version)) return { count:0 };
      Object.assign(row, data, { version:row.version + data.version.increment });
      return { count:1 };
    }),
  };
  const service = new DecksService({ deck, $transaction: (fn: Function) => fn({ deck }) } as never, {} as never);
  return { row, deck, service, controller:new DecksController(service, {} as never) };
}

afterEach(() => vi.unstubAllGlobals());

describe('Deck CAS', () => {
  it('两个 v15 经 HTTP 同时写入，仅成功一次，409 经过过滤器和浏览器客户端仍保留版本详情', async () => {
    const { controller, deck, row } = fixture();
    const app = express();
    const filter = new AllExceptionsFilter();
    app.use(express.json());
    app.patch('/api/decks/:id', async (req, res) => {
      try {
        const saved = await controller.update(user, req.params.id, req.body);
        res.json({ code:0, data:saved, message:'' });
      } catch (err) {
        filter.catch(err, { switchToHttp: () => ({ getResponse: () => res }) } as ArgumentsHost);
      }
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const send = globalThis.fetch;
      vi.stubGlobal('fetch', (path:string, init:RequestInit) => send(base + path, init));
      vi.stubGlobal('localStorage', { getItem: () => null });
      const results = await Promise.allSettled(['first', 'second'].map(id =>
        api.patch<Deck>('/decks/d', { expectedVersion:15, lockedBlockIds:[id] })));
      const ok = results.filter(r => r.status === 'fulfilled');
      const failed = results.filter(r => r.status === 'rejected');
      expect(ok).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(row.version).toBe(16);
      expect(ok[0].value.version).toBe(16);
      expect(row).toMatchObject({ lockedBlockIds:ok[0].value.lockedBlockIds });
      expect(failed[0].reason).toBeInstanceOf(ApiError);
      expect(failed[0].reason).toMatchObject({ status:409, details:{
        code:'DECK_VERSION_CONFLICT', expectedVersion:15, currentVersion:16,
      } });
      expect(deck.updateMany).toHaveBeenCalledTimes(2);
      for (const [call] of deck.updateMany.mock.calls) {
        expect(call.where).toEqual({ id:'d', article:{ userId:'owner' }, version:15 });
        expect(call.data.version).toEqual({ increment:1 });
      }
      await expect(api.patch('/decks/d', {})).rejects.toMatchObject({ status:400, details:null });
      await expect(api.patch('/decks/missing', { expectedVersion:15 })).rejects.toMatchObject({ status:404, details:null });
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('错误归属返回 404，不暴露版本；内部兼容写入也会递增', async () => {
    const { service, row } = fixture();
    await expect(service.update('d','other',{ expectedVersion:12 })).rejects.toMatchObject({ status:404 });
    expect(row.version).toBe(15);
    await expect(service.update('d','owner',{})).resolves.toMatchObject({ version:16, lockedBlockIds:[], lockedPages:[] });
  });

  it('保存锁字段，非法版本、重复 ID、空页及错误缩放都不会落库', async () => {
    const { service, deck } = fixture();
    const page = { id:'page', pageIndex:0, blockIds:['p'], metricsKey:'36|100|a|true', imageScales:{ p:1 } };
    for (const patch of [
      { expectedVersion:null }, { expectedVersion:0 }, { expectedVersion:1.2 }, { expectedVersion:'15' },
      { lockedBlockIds:['x','x'] }, { lockedBlockIds:[' '] }, { lockedPages:[page,page] },
      { lockedPages:[null] }, { lockedPages:[{ ...page, blockIds:[] }] },
      { lockedPages:[{ ...page, imageScales:{ p:0 } }] }, { lockedPages:[{ ...page, pageIndex:-1 }] },
    ]) {
      await expect(service.update('d','owner',patch as DeckPatch)).rejects.toMatchObject({ status:400 });
    }
    expect(deck.updateMany).not.toHaveBeenCalled();
    await expect(service.update('d','owner',{ expectedVersion:15, lockedPages:[page] }))
      .resolves.toMatchObject({ version:16, lockedPages:[page] });
  });
});
