import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveDecider } from '../card-recovery-live.mjs';

const opts = { model: 'deepseek-flash', maxCalls: 3 };
const state = { fontSize: 36, hints: {} };
const messages = [{ role: 'user', content: 'measured' }];
const usage = { prompt_tokens: 1042, completion_tokens: 13 };
const mockFetch = vi.fn();
function response(content: string, finish_reason = 'stop') {
  return { ok: true, json: async () => ({ usage, choices: [{ finish_reason, message: { content } }] }) };
}

describe('paid card recovery adapter (mock transport)', () => {
  beforeEach(() => {
    mockFetch.mockReset().mockResolvedValue(response('{"op":"font","size":34,"extra":"discard"}'));
    vi.stubGlobal('fetch', mockFetch);
    vi.stubEnv('CARD_RECOVERY_PAID', 'yes');
    vi.stubEnv('DEEPSEEK_API_KEY', 'mock');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('requires explicit opt-in, credentials, supported model and a finite integer cap', () => {
    for (const maxCalls of [0, -1, 1.5, Infinity, NaN])
      expect(() => liveDecider({ ...opts, maxCalls })).toThrow(/maxCalls/);
    expect(() => liveDecider({ ...opts, model: 'other' })).toThrow(/model/);
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    expect(() => liveDecider(opts)).toThrow(/DEEPSEEK_API_KEY/);
    vi.stubEnv('CARD_RECOVERY_PAID', 'no');
    expect(() => liveDecider(opts)).toThrow(/disabled/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('shares only identical prompts and state, even for concurrent arms', async () => {
    const decide = liveDecider(opts);
    const [a, b] = await Promise.all([decide(messages, state), decide(messages, state)]);
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(init.redirect).toBe('error');
    const payload = JSON.parse(init.body);
    expect(payload).toMatchObject({ model: opts.model, max_tokens: 128, temperature: 0 });
    expect(payload.messages.slice(1)).toEqual([...messages, { role: 'user', content: JSON.stringify(state) }]);
    const promptHash = createHash('sha256').update(JSON.stringify(payload.messages)).digest('hex');
    expect(a).toEqual({ action: { op: 'font', size: 34 }, usage, cached: false, promptHash });
    expect(b).toEqual({ ...a, cached: true });
    expect((await decide(messages, { ...state, hints: { x: 'join' } })).cached).toBe(false);
    expect((await decide([...messages, ...messages], state)).cached).toBe(false);
    await expect(decide(messages, { ...state, fontSize: 34 })).rejects.toThrow(/cap/);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('limits UTF-8 input before sending and charges HTTP failures without retries', async () => {
    const decide = liveDecider({ ...opts, maxCalls: 1 });
    await expect(decide([{ role: 'user', content: '页'.repeat(11000) }], state)).rejects.toThrow(/Input cap/);
    mockFetch.mockResolvedValueOnce({ ok: false, status: 429 });
    await expect(decide(messages, state)).rejects.toThrow(/HTTP 429/);
    await expect(decide(messages, state)).rejects.toThrow(/request cap/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('treats malformed, truncated and disallowed actions as invalid', async () => {
    const decide = liveDecider(opts);
    mockFetch.mockResolvedValueOnce(response('{'))
      .mockResolvedValueOnce(response('{"op":"finish"}', 'length'))
      .mockResolvedValueOnce(response('{"op":"font","size":31}'));
    for (const fontSize of [36, 34, 32])
      expect((await decide(messages, { ...state, fontSize })).action).toBeNull();
  });
});
