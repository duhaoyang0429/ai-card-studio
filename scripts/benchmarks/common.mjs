import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';

export const out = 'evals/benchmarks/';
export const data = (name) => JSON.parse(readFileSync(out + 'data/' + name + '.json', 'utf8'));
export function settings(extraProviders = [], extraOptions = {}) {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      ...extraOptions,
    },
  });
  const limit = Number(values.limit ?? Infinity);
  if (values.limit && (!Number.isSafeInteger(limit) || limit < 1)) throw Error('Expected positive --limit');
  const env = {
    ...(existsSync('apps/server/.env') ? parseEnv(readFileSync('apps/server/.env', 'utf8')) : {}),
    ...process.env,
  };
  const provider = values.provider ?? 'configured';
  if (!['configured', 'deepseek', 'dashscope', ...extraProviders].includes(provider))
    throw Error('Unknown provider');
  const defaults =
    provider === 'dashscope'
      ? ['https://dashscope.aliyuncs.com/compatible-mode/v1', env.DASHSCOPE_API_KEY, 'qwen-plus']
      : provider === 'deepseek'
        ? [
            'https://api.deepseek.com/v1',
            env.DEEPSEEK_API_KEY ?? (/api\.deepseek\.com/.test(env.LLM_BASE_URL) && env.LLM_API_KEY),
            'deepseek-flash',
          ]
        : [env.LLM_BASE_URL, env.LLM_API_KEY, env.LLM_MODEL];
  return {
    options: values,
    limit,
    provider,
    model: values.model ?? defaults[2],
    requestedModel: values.model,
    base: defaults[0]?.replace(/\/+$/, ''),
    key: defaults[1],
    env,
  };
}
export function sample(rows, count) {
  const a = [...rows];
  let seed = 42;
  for (let i = a.length - 1; i > 0; i--) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const j = Math.floor((seed / 4294967296) * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, count);
}
export const sum = (a) => a.reduce((x, y) => x + y, 0);
export const mean = (a) => (a.length ? sum(a) / a.length : null);
export const p95 = (a) => [...a].sort((x, y) => x - y)[Math.ceil(0.95 * a.length) - 1] ?? null;
export function save(name, cfg, result) {
  const tag = [name, cfg.provider, cfg.model, Number.isFinite(cfg.limit) ? 'limit' + cfg.limit : 'full']
    .filter(Boolean)
    .join('-')
    .replace(/[^\w.-]/g, '_');
  const path = out + tag + '.json';
  writeFileSync(
    path + '.tmp',
    JSON.stringify({ seed: 42, provider: cfg.provider, model: cfg.model, ...result }, null, 2),
  );
  renameSync(path + '.tmp', path);
  console.log(path, result.summary);
}
export async function mapped(rows, fn, concurrency = 8) {
  const result = [];
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(rows.length, concurrency) }, async () => {
      while (cursor < rows.length) {
        const i = cursor++;
        result[i] = await fn(rows[i], i);
      }
    }),
  );
  return result;
}
export async function chat(cfg, messages, maxTokens = 160) {
  if (!cfg.key || !cfg.base || !cfg.model) throw Error('Missing provider credentials, endpoint or model');
  const start = performance.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(cfg.base + '/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(120000),
      headers: { Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature: 0,
        max_tokens: maxTokens,
        response_format: { type: 'json_object' },
        ...(new URL(cfg.base).hostname === 'api.deepseek.com' ? { thinking: { type: 'disabled' } } : {}),
      }),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (!res.ok) throw Error('Chat HTTP ' + res.status);
    const body = await res.json();
    if (!Number.isFinite(body.usage?.prompt_tokens)) throw Error('Missing prompt token usage');
    const choice = body.choices[0];
    return {
      answer: choice.message.content,
      actualModel: body.model,
      finish: choice.finish_reason,
      usage: body.usage,
      ms: performance.now() - start,
    };
  }
}
