#!/usr/bin/env node
// 导入示例文章和两份示例卡片稿，用于在未配置 LLM_API_KEY 时直接预览卡片排版效果。
//
// 用法（先启动后端）：
//   node scripts/seed-demo.mjs
//
// 会导入两篇同样的 Jev 文章：
//   - 「Jev 示例 · AI 初稿」：AI 交上来的原始初稿，有偏空页和被挤到下一页的提示框
//   - 「Jev 示例 · 修版后」：修版以后的版本，每一页都排满了
//
// 账号默认读取 apps/server/.env 里的 ADMIN_USERNAME / ADMIN_PASSWORD，
// 也可以用环境变量 RCS_API、RCS_USERNAME、RCS_PASSWORD 覆盖。

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function readEnvFile(path) {
  if (!existsSync(path)) return {};
  const env = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"\n]*)"?\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

const fileEnv = readEnvFile(join(root, 'apps/server/.env'));
const API = process.env.RCS_API ?? `http://localhost:${fileEnv.PORT || 18472}/api`;
const WEB = process.env.RCS_WEB ?? 'http://localhost:18473';
const username = process.env.RCS_USERNAME ?? fileEnv.ADMIN_USERNAME ?? 'admin';
const password = process.env.RCS_PASSWORD ?? fileEnv.ADMIN_PASSWORD;

let token = '';

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error(`连不上后端 ${API}，请先执行 pnpm dev 启动项目`);
  }
  const json = await res.json().catch(() => ({}));
  if (json.code !== 0) throw new Error(`${method} ${path} 失败：${json.message ?? res.status}`);
  return json.data;
}

async function seed(title, deckFile) {
  const markdown = readFileSync(join(root, 'examples/jev.md'), 'utf8');
  const article = await call('POST', '/articles', { markdown, title });
  const deck = await call('POST', '/decks', { articleId: article.id });
  const demo = JSON.parse(readFileSync(join(root, 'examples', deckFile), 'utf8'));
  await call('PATCH', `/decks/${deck.id}`, {
    contentType: demo.contentType,
    settings: demo.settings,
    cover: demo.cover,
    blocks: demo.blocks,
    disabledBlockIds: demo.disabledBlockIds,
    overlays: demo.overlays,
    status: 'ready',
  });
  console.log(`${title}：${WEB}/decks/${deck.id}`);
}

if (!password) {
  console.error('没有找到登录密码：请先复制 apps/server/.env.example 为 apps/server/.env，或者设置 RCS_PASSWORD');
  process.exit(1);
}

try {
  const login = await call('POST', '/auth/login', { username, password });
  token = login.token;
  console.log('正在导入示例文章，第一次要转存几十张配图，大约需要十几秒……');
  await seed('Jev 示例 · AI 初稿', 'jev-deck-draft.json');
  await seed('Jev 示例 · 修版后', 'jev-deck-final.json');
  console.log('导入完成，在浏览器里打开上面的链接，或者回到首页查看。');
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
