import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gitSource } from './git-entry.mjs';
import { data, sample, settings, save } from './common.mjs';

const cfg = settings();
const cases = sample(data('queries'), Math.min(cfg.limit, 100));
const req = createRequire(new URL('../../apps/mcp/package.json', import.meta.url));
const { Client } = req('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = req('@modelcontextprotocol/sdk/client/stdio.js');
// Echo publicly sourced payloads so the client can detect dropped, mismatched or mis-encoded fields.
const byId = new Map(cases.map((q) => [String(q._id), q.text]));
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const id = url.pathname.split('/')[3];
  let data;
  if (url.pathname === '/auth/login') data = { token: 'test-token' };
  else if (
    url.pathname === '/flywheel/samples' &&
    request.method === 'GET' &&
    url.searchParams.get('limit') === '3'
  ) {
    const query = url.searchParams.get('query');
    data = { matches: [{}], injectedChars: query.length, mode: 'lexical-fallback', promptContext: query };
  } else if (url.pathname.endsWith('/finalize') && request.method === 'POST' && byId.has(id)) {
    data = {
      sample: {
        id: 'sample-' + id,
        editDiff: {
          addedCount: 0,
          removedCount: 0,
          modifiedCount: 1,
          textLengthDeltaRatio: 0,
          preferenceRules: [byId.get(id)],
        },
      },
      totalSamples: 1,
    };
  } else if (url.pathname.endsWith('/brief') && byId.has(id)) {
    data = {
      deckId: id,
      title: id,
      article: 'source',
      outputSpec: '{}',
      rules: 'rules',
      flywheelContext: 'pref:' + byId.get(id),
    };
  }
  response
    .writeHead(data ? 200 : 404, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ code: data ? 0 : 404, data }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const rows = [],
  summary = {};
const dir = mkdtempSync(join(tmpdir(), 'mcp-benchmark-'));
try {
  for (const revision of ['26fa8b5', 'ed07ddc']) {
    const path = join(dir, revision + '.mjs');
    writeFileSync(path, gitSource(revision, '.cursor/skills/rednote-studio/scripts/rednote-studio-mcp.mjs'));
    const client = new Client({ name: 'benchmark', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path],
      env: {
        RCS_API_URL: 'http://127.0.0.1:' + server.address().port,
        RCS_USERNAME: 'bench',
        RCS_PASSWORD: 'bench',
      },
    });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools.map((t) => t.name);
      for (const q of cases) {
        const id = String(q._id);
        const check = async (name, args, expected) => {
          if (!tools.includes(name)) return false;
          const r = await client.callTool({ name, arguments: args });
          return !r.isError && r.content.some((c) => c.type === 'text' && c.text.includes(expected));
        };
        rows.push({
          revision,
          id,
          search: await check('search_style_samples', { query: q.text }, q.text),
          finalize: await check('finalize_deck_sample', { deckId: id }, 'sample-' + id),
          brief: await check('get_draft_brief', { deckId: id }, 'pref:' + q.text),
        });
      }
      summary[revision] = {
        tools,
        counts: Object.fromEntries(
          ['search', 'finalize', 'brief'].map((k) => [
            k,
            rows.filter((r) => r.revision === revision && r[k]).length,
          ]),
        ),
      };
    } finally {
      await client.close();
    }
  }
} finally {
  server.close();
  for (const revision of ['26fa8b5', 'ed07ddc']) rmSync(join(dir, revision + '.mjs'), { force: true });
  rmdirSync(dir);
}
save('mcp-routing', { limit: cfg.limit, provider: 'offline' }, { summary, rows });
