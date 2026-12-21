// Run after pnpm build. Real production UI and Edge with local mock endpoints (zero paid model calls).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const shared = createRequire(new URL('../../../apps/server/package.json', import.meta.url))('@rcs/shared');
const browser = process.env.BENCH_CHROME ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
assert(existsSync(browser));
const dist = resolve('apps/web/dist');
const html = readFileSync(join(dist, 'index.html'), 'utf8');

const sourceCode = [
  'function retry(total) {',
  '  if (total <= 0) throw new Error("timeout");',
  '  return fetchOnce(total - 1);',
  '}',
].join('\n');
const article = {
  id: 'a',
  title: '源码审查验收',
  markdown: sourceCode,
  images: [],
  createdAt: '',
  updatedAt: '',
  sourceKind: 'code',
  sourceMeta: {
    language: 'ts',
    fileName: 'retry.ts',
    instruction: '讲清楚重试逻辑',
    lineCount: 4,
    hasSyntaxError: false,
    imports: [],
    symbols: [],
  },
  blocks: [
    { id: 'sb0', kind: 'h2', text: 'retry.ts' },
    { id: 'sb1', kind: 'code', lang: 'ts', code: sourceCode },
  ],
};

const blocks = [
  { id: 'h1', kind: 'h2', text: '第一节：重试入口' },
  { id: 'p1', kind: 'p', text: '任何错误都立即失败。' + '一段说明文字。'.repeat(52) },
  { id: 'h2', kind: 'h2', text: '第二节：超时处理' },
  { id: 'p2', kind: 'p', text: '遇到超时会自动重试三次。' },
];
const initialBlocks = structuredClone(blocks);
let deck = {
  id: 'd',
  articleId: 'a',
  version: 1,
  settings: shared.defaultDeckSettings(),
  cover: shared.defaultCover('源码审查验收'),
  contentType: 'opinion',
  blocks,
  disabledBlockIds: [],
  lockedPages: [],
  lockedBlockIds: ['h1'],
  overlays: [],
  status: 'ready',
};

const issueSelected = {
  severity: 'major',
  category: 'technical_fact',
  blockId: 'p2',
  pageIndex: 1,
  sourceLines: [2, 3],
  claim: '重试条件描述不准确：当前文案写自动重试三次，源码实际按 total 递减递归',
  evidence: 'retry.ts 第 2-3 行：total <= 0 抛超时，否则 fetchOnce(total - 1)',
  suggestion: '改为按剩余次数递归，并在 total 为 0 时抛出超时错误',
};
const issueUnselected = {
  severity: 'critical',
  category: 'technical_fact',
  blockId: 'p1',
  pageIndex: 0,
  sourceLines: [1],
  claim: '未被勾选的第二条审查意见不应发给模型',
  evidence: 'retry.ts 第 1 行',
  suggestion: '不应出现在 /step 请求中',
};
const reviewReport = {
  verdict: 'needs_fix',
  summary: '发现 2 处与源码不一致的说明',
  issues: [issueSelected, issueUnselected],
  checkedAtCanvasVersion: 0,
  sourceVersion: 'offline-src-v1',
  usage: { promptTokens: 1200, completionTokens: 300 },
};

const revisedText = '遇到超时会按剩余次数递归重试，次数耗尽再抛出超时错误。';
const finishSummary = '已按审查意见修正第 2 页超时与重试说明';
const stepActions = [
  {
    name: 'revise_blocks',
    args: {
      reason: '按独立审查意见修订重试说明',
      patches: [{ op: 'replace', blockId: 'p2', block: { kind: 'p', text: revisedText } }],
    },
  },
  {
    name: 'revise_blocks',
    args: {
      reason: '尝试篡改锁定标题（必须被拦截）',
      patches: [{ op: 'replace', blockId: 'h1', block: { kind: 'h2', text: '被篡改的标题' } }],
    },
  },
  { name: 'finish', args: { summary: finishSummary } },
];

const saves = [];
const stepBodies = [];
const reviewBodies = [];
const bad = [];
let draftCalls = 0;

async function exercise() {
  const waitFor = async (test, label) => {
    for (let i = 0; i < 240; i++) {
      const el = test();
      if (el) return el;
      await new Promise(r => setTimeout(r, 50));
    }
    throw Error(label + ' / ' + document.body.innerText.slice(0, 500));
  };
  const find = name => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === name);
  const findByText = text => [...document.querySelectorAll('button')].find(b => b.textContent.includes(text));
  const get = selector => document.querySelector(selector);
  const saved = () => waitFor(() => get('.save-status')?.textContent.includes('已保存') ? get('.save-status') : null, 'save');
  try {
    await waitFor(() => get('#rail-1'), 'layout ready');

    // 1. 打开 AI 助手页签
    (await waitFor(() => [...document.querySelectorAll('.st-dock button')].find(b => b.textContent.trim() === 'AI 助手'), 'assistant dock')).click();
    await waitFor(() => get('.asst-review-run') && get('.asst-safe'), 'assistant panel');
    if (!get('.asst-safe').textContent.includes('已锁定 1 块 · 0 页')) {
      throw Error('lock summary missing: ' + get('.asst-safe').textContent);
    }

    // 2. 运行独立技术审查并渲染 2 条 issues
    get('.asst-review-run').click();
    await waitFor(() => document.querySelectorAll('.asst-issue').length === 2, 'two issues');
    const issues = [...document.querySelectorAll('.asst-issue')];
    if (!issues[0].textContent.includes('L2–L3') || !issues[0].textContent.includes('重要')) throw Error('issue 1 display');
    if (!issues[1].textContent.includes('L1') || !issues[1].textContent.includes('严重')) throw Error('issue 2 display');
    if (!get('.asst-report').textContent.includes('1500 Token')) throw Error('usage missing');
    if (!get('.asst-verdict').textContent.includes('发现 2 处待核验')) throw Error('verdict missing');

    // 3. 点击第 1 条「定位」→ 画布滚动并选中目标块
    const canvas = get('.st-canvas');
    const scrollBefore = canvas.scrollLeft;
    issues[0].querySelector('.asst-locate').click();
    await waitFor(() => get('[data-block-id="p2"] .is-on'), 'select p2');
    await waitFor(() => canvas.scrollLeft > scrollBefore + 20 ? canvas : null, 'canvas scrolled');
    if (!get('.st-dock button.is-on')?.textContent.includes('AI 助手')) throw Error('tab switched away from assistant');

    // 4. 仅勾选第 1 条并让 AI 修订
    const boxes = () => [...document.querySelectorAll('.asst-issue input[type="checkbox"]')];
    if (!boxes()[0].checked || !boxes()[1].checked) throw Error('default checks wrong');
    boxes()[1].click();
    const fixButton = await waitFor(() => findByText('按选中意见让 AI 修订（已选 1 条）'), 'fix button');
    fixButton.click();

    await waitFor(() => {
      const el = get('.asst-summary');
      return el && el.textContent.includes('已按审查意见修正第 2 页超时与重试说明') ? el : null;
    }, 'instruct done');

    const p2Text = () => get('[data-block-id="p2"]')?.textContent ?? '';
    await waitFor(() => p2Text().includes('按剩余次数递归重试') ? true : null, 'p2 revised');
    if ((get('[data-block-id="h1"]')?.textContent ?? '').includes('被篡改')) throw Error('locked h1 changed');

    const details = await waitFor(() => get('details.asst-trace'), 'trace details');
    if (details.open) throw Error('trace should be collapsed by default');
    if (!details.querySelector('summary').textContent.includes('执行轨迹（3 步）')) {
      throw Error('trace count: ' + details.querySelector('summary').textContent);
    }
    details.querySelector('summary').click();
    await waitFor(() => {
      const d = get('details.asst-trace');
      return d && d.open && d.textContent.includes('revise_blocks') && d.textContent.includes('blocked') &&
        d.textContent.includes('LOCKED_CONTENT_VIOLATION') ? d : null;
    }, 'trace expanded');

    // 5. 撤销上次改动 → 整轮回滚
    await saved();
    (await waitFor(() => {
      const btn = find('撤销上次改动');
      return btn && !btn.disabled ? btn : null;
    }, 'undo button')).click();
    await waitFor(() => p2Text().includes('遇到超时会自动重试三次。') ? true : null, 'canvas rolled back');
    if (p2Text().includes('按剩余次数递归重试')) throw Error('revised text still present after undo');
    await new Promise(r => setTimeout(r, 1000));
    await saved();
    await fetch('/result', { method: 'POST', body: JSON.stringify({ ok: true }) });
  } catch (e) {
    await fetch('/result', { method: 'POST', body: JSON.stringify({ error: String(e) }) });
  }
}

const { promise, resolve: finish, reject: fail } = Promise.withResolvers();
const server = createServer(async (req, res) => {
  const url = req.url;
  const reply = (value, mime = 'application/json') => {
    res.writeHead(200, { 'content-type': mime, 'Cache-Control': 'no-store' });
    res.end(mime === 'application/json' ? JSON.stringify({ code: 0, data: value }) : value);
  };
  try {
    if (url === '/decks/d') {
      return reply(html
        .replace('<head>', '<head><script>localStorage.setItem("rcs.token","offline");localStorage.setItem("rcs.agentMode","explore")</script>')
        .replace('</body>', '<script>(' + exercise.toString() + ')()</script></body>'), 'text/html; charset=utf-8');
    }
    if (/^\/assets\/[\w.-]+$/.test(url)) {
      return reply(readFileSync(join(dist, 'assets', basename(url))),
        url.endsWith('.js') ? 'text/javascript' : url.endsWith('.css') ? 'text/css' : 'application/octet-stream');
    }
    const parts = [];
    for await (const bytes of req) parts.push(bytes);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
    if (url === '/result') { reply({}); finish(body); return; }
    if (url === '/api/auth/me') return reply({ id: 'u', username: 'local', role: 'user' });
    if (url === '/api/articles/a') return reply(article);
    if (url === '/api/decks/d/sync') return reply({ externalRevision: null, deckVersion: deck.version });
    if (url === '/api/decks/d/layout') return reply({ ok: true });
    if (url === '/api/decks/d') {
      if (req.method === 'PATCH') {
        assert.equal(body.expectedVersion, deck.version);
        saves.push(body);
        deck = { ...deck, ...body, version: deck.version + 1 };
      }
      return reply(deck);
    }
    if (url === '/api/agent/decks/d/draft') {
      draftCalls++;
      res.writeHead(500).end();
      return;
    }
    if (url === '/api/agent/decks/d/review') {
      reviewBodies.push(body);
      return reply(reviewReport);
    }
    if (url === '/api/agent/decks/d/step') {
      stepBodies.push(body);
      const i = stepBodies.length - 1;
      const action = stepActions[i];
      assert.ok(action, 'Unexpected extra step ' + (i + 1));
      return reply({
        message: { role: 'assistant', toolCalls: [{ id: 'tool' + i, name: action.name, args: action.args }] },
        finishReason: 'tool_calls',
        usage: { promptTokens: 120, completionTokens: 30 },
        latencyMs: 1,
      });
    }
    if (url.startsWith('/api/')) bad.push(url);
    res.writeHead(404).end();
  } catch (error) {
    res.writeHead(500).end();
    fail(error);
  }
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const profile = mkdtempSync(join(tmpdir(), 'studio-assistant-'));
const child = spawn(browser, ['--headless=new', '--window-size=1440,980', '--disable-gpu', '--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-first-run', '--disable-extensions', '--disable-sync',
  '--user-data-dir=' + profile, 'http://127.0.0.1:' + server.address().port + '/decks/d'], { windowsHide: true, stdio: 'ignore' });

const timer = setTimeout(() => fail(Error('Timeout, steps ' + stepBodies.length + ' ' + bad.join())), 60000);
try {
  const result = await promise;
  assert(result.ok, result.error);
  assert.deepEqual(bad, []);
  assert.equal(draftCalls, 0, 'instruct must skip api.draft()');

  // 审查请求携带当前画布与源码稿
  assert.equal(reviewBodies.length, 1);
  assert.equal(reviewBodies[0].blocks.length, 4);
  assert.deepEqual(reviewBodies[0].disabledBlockIds, []);

  // /step 共 3 轮，全部强制 explore，且只包含勾选的审查意见
  assert.equal(stepBodies.length, 3);
  assert(stepBodies.every(body => body.mode === 'explore'));
  const firstPrompt = JSON.stringify(stepBodies[0].messages);
  assert(firstPrompt.includes(issueSelected.claim), 'selected issue must reach /step');
  assert(firstPrompt.includes(issueSelected.suggestion), 'selected issue suggestion must reach /step');
  assert(!firstPrompt.includes(issueUnselected.claim), 'unselected issue must not reach /step');
  assert(firstPrompt.includes('用户指令（必须完成，不可忽略）'));
  assert(firstPrompt.includes('[优先核验·独立审查]'));

  // 锁定块未被篡改且锁仍保留
  assert.deepEqual(deck.lockedBlockIds, ['h1']);
  assert.equal(deck.blocks.find(b => b.id === 'h1').text, '第一节：重试入口');

  // 撤销后画布完整回滚到修订前
  assert.deepEqual(deck.blocks, initialBlocks);
  assert.equal(saves.at(-1).blocks.find(b => b.id === 'p2').text, '遇到超时会自动重试三次。');
  console.log('PASS Edge AI assistant review/locate/selected-revise/trace/undo with locked block protection');
} finally {
  clearTimeout(timer);
  child.kill();
  server.close();
  server.closeAllConnections();
  if (dirname(resolve(profile)) === resolve(tmpdir()) && basename(profile).startsWith('studio-assistant-')) {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}
