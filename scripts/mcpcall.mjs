#!/usr/bin/env node
// 一个最小的 MCP 客户端：通过 stdio 启动本项目的 MCP 服务，调用一次工具后退出。
// 不用打开 Cursor 这类外部 AI 工具，就能验证 MCP 服务是否正常。
//
// 用法（先启动后端，账号默认读取 apps/server/.env）：
//   node scripts/mcpcall.mjs list                                列出所有工具
//   node scripts/mcpcall.mjs list_articles                       调用不带参数的工具
//   node scripts/mcpcall.mjs get_layout '{"deckId":"d_xxx"}'     参数直接写 JSON
//   node scripts/mcpcall.mjs submit_draft @draft.json            参数从文件读取
//
// 优先启动打包好的 .cursor/skills/rednote-studio/scripts/rednote-studio-mcp.mjs，
// 没有打包时改用 tsx 直接运行 apps/mcp/src/index.ts。

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// SDK 装在 apps/mcp 下，从那里解析依赖
const requireFromMcp = createRequire(join(root, 'apps/mcp/package.json'));
const load = (id) => import(pathToFileURL(requireFromMcp.resolve(id)).href);
const { Client } = await load('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = await load('@modelcontextprotocol/sdk/client/stdio.js');

const [, , tool = 'list', rawArgs] = process.argv;

function parseArgs(raw) {
  if (!raw) return {};
  const text = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw;
  return JSON.parse(text);
}

const bundled = join(root, '.cursor/skills/rednote-studio/scripts/rednote-studio-mcp.mjs');
const server = existsSync(bundled)
  ? { command: process.execPath, args: [bundled] }
  : { command: process.execPath, args: [requireFromMcp.resolve('tsx/cli'), join(root, 'apps/mcp/src/index.ts')] };

// 打包后的 MCP 服务找不到仓库里的 .env，这里把后端地址和账号用环境变量传过去
function readEnvFile(path) {
  if (!existsSync(path)) return {};
  const env = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}
const fileEnv = readEnvFile(join(root, 'apps/server/.env'));
const env = {
  ...process.env,
  RCS_API_URL: process.env.RCS_API_URL ?? `http://localhost:${fileEnv.PORT || 18472}/api`,
  RCS_USERNAME: process.env.RCS_USERNAME ?? fileEnv.ADMIN_USERNAME ?? '',
  RCS_PASSWORD: process.env.RCS_PASSWORD ?? fileEnv.ADMIN_PASSWORD ?? '',
};

const transport = new StdioClientTransport({ ...server, env, cwd: root, stderr: 'inherit' });
const client = new Client({ name: 'mcpcall', version: '0.1.0' });

try {
  await client.connect(transport);
  if (tool === 'list') {
    const { tools } = await client.listTools();
    for (const t of tools) console.log(`${t.name.padEnd(20)} ${t.description?.split('\n')[0] ?? ''}`);
  } else {
    const result = await client.callTool({ name: tool, arguments: parseArgs(rawArgs) });
    for (const part of result.content ?? []) {
      console.log(part.type === 'text' ? part.text : JSON.stringify(part));
    }
    if (result.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}
