// Real-browser DOM verification for the React editor adapter:
// useDeckEditor + useDeckLayout + useAgent + Measurer running in headless Edge/Chromium.
// Zero model calls, zero external network traffic (localhost 127.0.0.1 only).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const root = resolve('.');
const viteMod = await import(pathToFileURL(resolve('apps/web/node_modules/vite/dist/node/index.js')).href);
const browser =
  process.env.BENCH_CHROME ??
  [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find(existsSync);
if (!browser) throw new Error('Set BENCH_CHROME to Edge or Chromium executable');

const workdir = mkdtempSync(join(tmpdir(), 'rcs-browser-check-'));
const entryPath = join(workdir, 'harness.tsx');
const htmlPath = join(workdir, 'index.html');
const outDir = join(workdir, 'dist');

const harnessCode = `
import React, { useEffect, useImperativeHandle, useMemo, useRef, forwardRef } from 'react';
import { createRoot } from 'react-dom/client';
import { defaultDeckSettings, takeAiSnapshot, type ArticleIndex, type CardBlock, type Deck, type DraftProposal } from '@rcs/shared';
import { useDeckEditor } from '${resolve('apps/web/src/editor/useDeckEditor.ts').replaceAll('\\', '/')}';
import { useDeckLayout } from '${resolve('apps/web/src/layout/useDeckLayout.ts').replaceAll('\\', '/')}';
import { useAgent } from '${resolve('apps/web/src/agent/useAgent.ts').replaceAll('\\', '/')}';
import { Measurer } from '${resolve('apps/web/src/render/Measurer.tsx').replaceAll('\\', '/')}';
import '${resolve('apps/web/src/render/card.css').replaceAll('\\', '/')}';
import '${resolve('apps/web/src/render/themes/index.css').replaceAll('\\', '/')}';

interface SavedPayload {
  url: string;
  body: { blocks?: CardBlock[]; aiSnapshot?: unknown };
  at: number;
}

const savedPayloads: SavedPayload[] = [];
const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('/api/decks/')) {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    savedPayloads.push({ url, body, at: performance.now() });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(input, init);
};

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn: () => boolean, timeoutMs = 4000, label = 'condition') {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (fn()) return;
    await sleep(15);
  }
  throw new Error('Timed out waiting for ' + label);
}

function makeParagraph(lines: number, tag: string) {
  return Array.from({ length: lines }, (_, i) => tag + ' 第' + (i + 1) + '行正文内容用于测试真实浏览器高度。').join('\\n');
}

function makeDeck(id: string, blocks: CardBlock[]): Deck {
  const cover = { title: '浏览器实测封面', variant: 'poster' as const };
  return {
    id,
    articleId: 'art_' + id,
    contentType: 'opinion',
    status: 'draft',
    blocks,
    cover,
    settings: { ...defaultDeckSettings(), targetCards: 4 },
    disabledBlockIds: [],
    overlays: [],
    aiSnapshot: takeAiSnapshot(cover, blocks),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeProposal(blocks: CardBlock[]): DraftProposal {
  return {
    contentType: 'opinion',
    targetCards: 4,
    rationale: '浏览器实测',
    blocks,
    cover: { title: '浏览器实测封面', variant: 'poster' },
    themeId: 'memo',
    accentId: 'red',
  };
}

interface HarnessHandle {
  getEditor: () => ReturnType<typeof useDeckEditor>;
  getLayout: () => ReturnType<typeof useDeckLayout>;
  getAgent: () => ReturnType<typeof useAgent>;
}

const Harness = forwardRef<
  HarnessHandle,
  {
    initial: Deck;
    source: ArticleIndex;
    isolatedTrial: boolean;
    measureTimeoutMs?: number;
    api: { draft: () => Promise<DraftProposal>; step: () => Promise<any> };
  }
>(function Harness({ initial, source, isolatedTrial, measureTimeoutMs, api }, ref) {
  const editor = useDeckEditor(initial);
  const layout = useDeckLayout(editor.deck, source);
  const agent = useAgent(editor.deck, editor.updateDeck, layout, source, {
    isolatedTrial,
    measureTimeoutMs,
    api,
  });

  const latest = useRef({ editor, layout, agent });
  latest.current = { editor, layout, agent };

  useImperativeHandle(ref, () => ({
    getEditor: () => latest.current.editor,
    getLayout: () => latest.current.layout,
    getAgent: () => latest.current.agent,
  }));

  return (
    <>
      <Measurer
        blocks={layout.activeBlocks}
        images={source.images}
        settings={editor.deck.settings}
        onMeasure={layout.onMeasure}
      />
      {isolatedTrial && agent.trial && (
        <Measurer
          key={agent.trial.id}
          blocks={agent.trial.blocks}
          images={source.images}
          settings={agent.trial.settings}
          onMeasure={agent.trial.onMeasure}
        />
      )}
    </>
  );
});

async function runScenario(
  name: string,
  opts: {
    initialBlocks: CardBlock[];
    draftBlocks?: CardBlock[];
    imageUrl?: string;
    imageWidth?: number;
    imageHeight?: number;
    isolatedTrial: boolean;
    measureTimeoutMs?: number;
    customApi?: { draft: () => Promise<DraftProposal>; step: () => Promise<any> };
  },
  body: (h: HarnessHandle, savedSinceStart: () => SavedPayload[]) => Promise<Record<string, unknown>>,
) {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const root = createRoot(mount);
  const savedStart = savedPayloads.length;
  const source: ArticleIndex = {
    images: opts.imageUrl
      ? new Map([['img1', { id: 'img1', origin: 'source', url: opts.imageUrl, width: opts.imageWidth, height: opts.imageHeight }]])
      : new Map(),
    imageUnits: opts.imageUrl ? new Map([['img1', 's1']]) : new Map(),
    markdown: '',
  };
  const initial = makeDeck(name, opts.initialBlocks);
  const api = opts.customApi ?? {
    draft: async () => makeProposal(opts.draftBlocks ?? opts.initialBlocks),
    step: async () => ({
      message: { role: 'assistant', toolCalls: [{ id: 'fin', name: 'finish', args: {} }] },
      finishReason: 'tool_calls',
    }),
  };
  const ref = React.createRef<HarnessHandle>();
  root.render(
    <Harness
      ref={ref}
      initial={initial}
      source={source}
      isolatedTrial={opts.isolatedTrial}
      measureTimeoutMs={opts.measureTimeoutMs}
      api={api}
    />,
  );
  try {
    await waitFor(() => Boolean(ref.current && ref.current.getLayout().settled), 4000, name + ' initial settle');
    const detail = await body(ref.current!, () => savedPayloads.slice(savedStart));
    return { name, pass: true, detail };
  } catch (err: any) {
    return { name, pass: false, error: err?.message ?? String(err) };
  } finally {
    root.unmount();
    mount.remove();
  }
}

async function main() {
  const baseThinBlocks: CardBlock[] = [
    { id: 'h0', kind: 'h2', text: '第一章 偏空页测试', sources: ['s1'] },
    { id: 'p0', kind: 'p', text: makeParagraph(8, '一') },
    { id: 'h1', kind: 'h2', text: '第二章 正常页' },
    { id: 'p1', kind: 'p', text: makeParagraph(14, '二') },
    { id: 'h2', kind: 'h2', text: '第三章 正常页' },
    { id: 'p2', kind: 'p', text: makeParagraph(14, '三') },
  ];
  const nearFullThinBlocks: CardBlock[] = [
    { id: 'h0', kind: 'h2', text: '第一章 接近阈值偏空页', sources: ['s1'] },
    { id: 'p0', kind: 'p', text: makeParagraph(12, '甲') },
    { id: 'h1', kind: 'h2', text: '第二章 正常页' },
    { id: 'p1', kind: 'p', text: makeParagraph(14, '乙') },
    { id: 'h2', kind: 'h2', text: '第三章 正常页' },
    { id: 'p2', kind: 'p', text: makeParagraph(14, '丙') },
  ];

  const results = [];

  // 1. 隔离试排：正常变好 -> 提交正式稿、更新 aiSnapshot、落盘
  results.push(
    await runScenario(
      'isolated_improve',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/fit.svg',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: true,
      },
      async (h, saved) => {
        h.getAgent().start();
        await waitFor(() => h.getAgent().state.phase === 'done', 4000, 'done');
        await sleep(950);
        const deck = h.getEditor().deck;
        const hasImage = deck.blocks.some((b) => b.kind === 'image');
        const aiHasImage = Boolean(deck.aiSnapshot?.blocks.some((b) => b.kind === 'image'));
        const savedWithImage = saved().some((s) => s.body.blocks?.some((b) => b.kind === 'image'));
        if (!hasImage || !aiHasImage || !savedWithImage) {
          throw new Error(JSON.stringify({ hasImage, aiHasImage, savedWithImage, fills: h.getLayout().report.fills }));
        }
        return {
          blocks: deck.blocks.map((b) => b.kind),
          fills: h.getLayout().report.fills,
          savedWithImage,
          aiHasImage,
        };
      },
    ),
  );

  // 2. 隔离试排：正常变差 -> 正式稿、自动保存、aiSnapshot、历史均未被污染
  results.push(
    await runScenario(
      'isolated_worse',
      {
        initialBlocks: nearFullThinBlocks,
        imageUrl: '/img/tall.svg',
        imageWidth: 936,
        imageHeight: 620,
        isolatedTrial: true,
      },
      async (h, saved) => {
        const beforeAi = JSON.stringify(h.getEditor().deck.aiSnapshot);
        h.getAgent().start();
        await waitFor(() => h.getAgent().state.phase === 'done', 4000, 'done');
        await sleep(950);
        const deck = h.getEditor().deck;
        const hasImage = deck.blocks.some((b) => b.kind === 'image');
        const savedImage = saved().some((s) => s.body.blocks?.some((b) => b.kind === 'image'));
        const aiImage = Boolean(deck.aiSnapshot?.blocks.some((b) => b.kind === 'image'));
        if (hasImage || savedImage || aiImage) {
          throw new Error(JSON.stringify({ hasImage, savedImage, aiImage, beforeAiLen: beforeAi.length }));
        }
        return {
          blocks: deck.blocks.map((b) => b.kind),
          fills: h.getLayout().report.fills,
          savedImage,
          aiImage,
          trialActive: Boolean(h.getAgent().trial),
        };
      },
    ),
  );

  // 3. 隔离试排：慢图（1000ms > 800ms autosave）加载期间用户取消 -> 无临时图残留、无自动保存污染
  results.push(
    await runScenario(
      'isolated_cancel_slow_image',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/slow-fit.svg?delay=1000',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: true,
      },
      async (h, saved) => {
        h.getAgent().start();
        await waitFor(() => Boolean(h.getAgent().trial), 2000, 'trial mounted');
        const deckDuringTrialHasImg = h.getEditor().deck.blocks.some((b) => b.kind === 'image');
        await sleep(150);
        h.getAgent().stop();
        await sleep(1100);
        const deck = h.getEditor().deck;
        const hasImage = deck.blocks.some((b) => b.kind === 'image');
        const savedImage = saved().some((s) => s.body.blocks?.some((b) => b.kind === 'image'));
        const aiImage = Boolean(deck.aiSnapshot?.blocks.some((b) => b.kind === 'image'));
        if (deckDuringTrialHasImg || hasImage || savedImage || aiImage || h.getAgent().trial !== null) {
          throw new Error(JSON.stringify({ deckDuringTrialHasImg, hasImage, savedImage, aiImage, trial: h.getAgent().trial }));
        }
        return { deckDuringTrialHasImg, hasImage, savedImage, aiImage, state: h.getAgent().state.phase };
      },
    ),
  );

  // 4. 隔离试排：测高超时（挂起图片）-> 报错失败、无临时图残留、无自动保存污染
  results.push(
    await runScenario(
      'isolated_timeout',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/hang.svg',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: true,
        measureTimeoutMs: 220,
      },
      async (h, saved) => {
        h.getAgent().start();
        await waitFor(() => h.getAgent().state.phase === 'failed', 3000, 'failed on timeout');
        await sleep(950);
        const deck = h.getEditor().deck;
        const hasImage = deck.blocks.some((b) => b.kind === 'image');
        const savedImage = saved().some((s) => s.body.blocks?.some((b) => b.kind === 'image'));
        if (hasImage || savedImage || h.getAgent().trial !== null) {
          throw new Error(JSON.stringify({ hasImage, savedImage, trial: h.getAgent().trial }));
        }
        return { phase: h.getAgent().state.phase, error: h.getAgent().state.error, hasImage, savedImage };
      },
    ),
  );

  // 5. 隔离试排期间用户手改正文 -> 首轮试排因版本变化放弃提交，用户手改完整保留
  results.push(
    await runScenario(
      'isolated_user_edit_preserved',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/slow-fit.svg?delay=350',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: true,
        customApi: (() => {
          let sawBlocksAtStep: string[] = [];
          return {
            draft: async () => makeProposal(baseThinBlocks),
            step: async (_id: string, messages: any[]) => {
              sawBlocksAtStep = messages.map((m) => String(m.content));
              return {
                message: { role: 'assistant', toolCalls: [{ id: 'fin', name: 'finish', args: {} }] },
                finishReason: 'tool_calls',
              };
            },
            getSaw: () => sawBlocksAtStep,
          } as any;
        })(),
      },
      async (h) => {
        h.getAgent().start();
        await waitFor(() => Boolean(h.getAgent().trial), 2000, 'trial mounted');
        // 用户手改同时把段落写满，验证首轮试排不会覆盖用户改稿，且后续也不会把旧草稿回滚回来
        const editedText = '用户手改保留内容\\n' + makeParagraph(14, '手改');
        h.getEditor().updateDeck((prev) => ({
          ...prev,
          blocks: prev.blocks.map((b) => (b.id === 'p0' ? { ...b, text: editedText } : b)),
        }));
        await waitFor(() => h.getAgent().state.phase === 'done', 4000, 'done after user edit');
        const deck = h.getEditor().deck;
        const p0 = deck.blocks.find((b) => b.id === 'p0')?.text;
        const hasImage = deck.blocks.some((b) => b.kind === 'image');
        if (p0 !== editedText || hasImage) {
          throw new Error(JSON.stringify({ p0Matches: p0 === editedText, hasImage }));
        }
        return { p0Preserved: true, hasImage, canUndo: h.getEditor().canUndo };
      },
    ),
  );

  // 5b. 原地暂写模式期间用户手改后停止 -> 旧任务绝不回滚用户手改
  results.push(
    await runScenario(
      'fallback_inplace_user_edit_not_rolled_back',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/slow-fit.svg?delay=800',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: false,
      },
      async (h) => {
        h.getAgent().start();
        await waitFor(() => h.getEditor().deck.blocks.some((b) => b.kind === 'image'), 2000, 'tentative image mounted');
        h.getEditor().updateDeck((prev) => ({
          ...prev,
          blocks: prev.blocks.map((b) => (b.id === 'p0' ? { ...b, text: '用户手改不许回滚' } : b)),
        }));
        await sleep(50);
        h.getAgent().stop();
        await sleep(300);
        const p0 = h.getEditor().deck.blocks.find((b) => b.id === 'p0')?.text;
        if (p0 !== '用户手改不许回滚') {
          throw new Error('User edit was rolled back: ' + p0);
        }
        return { p0, canUndo: h.getEditor().canUndo };
      },
    ),
  );

  // 6. 停止后同拍立即重启新任务 -> 旧任务晚到图片/取消不污染新任务稿件与状态
  results.push(
    await runScenario(
      'stop_and_immediate_restart',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/slow-fit.svg?delay=450',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: true,
        customApi: (() => {
          let call = 0;
          return {
            draft: async () => {
              call++;
              if (call === 1) return makeProposal(baseThinBlocks);
              return makeProposal([
                { id: 'h0', kind: 'h2', text: '新任务第一章' },
                { id: 'p0', kind: 'p', text: makeParagraph(14, '新任务') },
                { id: 'h1', kind: 'h2', text: '新任务第二章' },
                { id: 'p1', kind: 'p', text: makeParagraph(14, '新二') },
                { id: 'h2', kind: 'h2', text: '新任务第三章' },
                { id: 'p2', kind: 'p', text: makeParagraph(14, '新三') },
              ]);
            },
            step: async () => ({
              message: { role: 'assistant', toolCalls: [{ id: 'fin', name: 'finish', args: {} }] },
              finishReason: 'tool_calls',
            }),
          };
        })(),
      },
      async (h) => {
        h.getAgent().start();
        await waitFor(() => Boolean(h.getAgent().trial), 2000, 'task1 trial mounted');
        // 同步停止并立即启动任务 2
        h.getAgent().stop();
        h.getAgent().start();
        await waitFor(() => h.getAgent().state.phase === 'done' && h.getEditor().deck.blocks[0]?.text === '新任务第一章', 4000, 'task2 done');
        await sleep(600);
        const deck = h.getEditor().deck;
        const st = h.getAgent().state;
        if (deck.blocks[0]?.text !== '新任务第一章' || st.phase !== 'done' || st.note?.includes('手动停止')) {
          throw new Error(JSON.stringify({ first: deck.blocks[0]?.text, state: st }));
        }
        return { firstTitle: deck.blocks[0]?.text, phase: st.phase, note: st.note };
      },
    ),
  );

  // 7. 晚到测量（stale blocks）被忽略，只有最新 blocks 测高才放行 settled
  results.push(
    await runScenario(
      'late_measurement_ignored',
      {
        initialBlocks: baseThinBlocks,
        isolatedTrial: true,
      },
      async (h) => {
        const staleBlocks = h.getLayout().activeBlocks;
        const staleHeights = Object.fromEntries(staleBlocks.map((b) => [b.id, 123]));
        // 修改块并立即喂入旧 blocks 的晚到测量
        h.getEditor().updateDeck((prev) => ({
          ...prev,
          blocks: prev.blocks.map((b) => (b.id === 'p0' ? { ...b, text: b.text + '\\n新增一行' } : b)),
        }));
        h.getLayout().onMeasure({ heights: staleHeights, tails: {}, pictures: {}, grows: {} }, staleBlocks);
        await waitFor(() => h.getLayout().settled && h.getEditor().deck.blocks[1]?.text.includes('新增一行'), 3000, 'fresh settled');
        // 若晚到测量(height=123)被误用，page0 fill 会远低于正常值
        const fill0 = h.getLayout().report.fills[0];
        if (fill0 < 0.4) throw new Error('Stale measurement polluted layout: fill0=' + fill0);
        return { fill0, settled: h.getLayout().settled };
      },
    ),
  );

  // 8. 退回原地暂写模式（isolatedTrial: false）：取消与超时均不残留临时图、不写入自动保存与 AI 快照
  results.push(
    await runScenario(
      'fallback_inplace_cancel_and_timeout',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/slow-fit.svg?delay=1000',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: false,
      },
      async (h, saved) => {
        h.getAgent().start();
        await waitFor(() => h.getEditor().deck.blocks.some((b) => b.kind === 'image'), 2000, 'tentative image mounted');
        // 暂写期间 aiSnapshot 不可含图，且停下后应同步撤销
        const aiDuringTentativeHasImg = Boolean(h.getEditor().deck.aiSnapshot?.blocks.some((b) => b.kind === 'image'));
        h.getAgent().stop();
        await sleep(1100);
        const deckAfterStop = h.getEditor().deck;
        const hasImage = deckAfterStop.blocks.some((b) => b.kind === 'image');
        const savedImage = saved().some((s) => s.body.blocks?.some((b) => b.kind === 'image'));
        const aiImage = Boolean(deckAfterStop.aiSnapshot?.blocks.some((b) => b.kind === 'image'));
        if (aiDuringTentativeHasImg || hasImage || savedImage || aiImage) {
          throw new Error(JSON.stringify({ aiDuringTentativeHasImg, hasImage, savedImage, aiImage }));
        }
        return { aiDuringTentativeHasImg, hasImage, savedImage, aiImage };
      },
    ),
  );

  results.push(
    await runScenario(
      'fallback_inplace_timeout',
      {
        initialBlocks: baseThinBlocks,
        imageUrl: '/img/hang.svg',
        imageWidth: 936,
        imageHeight: 340,
        isolatedTrial: false,
        measureTimeoutMs: 220,
      },
      async (h, saved) => {
        h.getAgent().start();
        await waitFor(() => h.getAgent().state.phase === 'failed', 3000, 'failed on timeout');
        await sleep(950);
        const deck = h.getEditor().deck;
        const hasImage = deck.blocks.some((b) => b.kind === 'image');
        const savedImage = saved().some((s) => s.body.blocks?.some((b) => b.kind === 'image'));
        const aiImage = Boolean(deck.aiSnapshot?.blocks.some((b) => b.kind === 'image'));
        if (hasImage || savedImage || aiImage) {
          throw new Error(JSON.stringify({ hasImage, savedImage, aiImage }));
        }
        return { phase: h.getAgent().state.phase, hasImage, savedImage, aiImage };
      },
    ),
  );

  await realFetch('/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userAgent: navigator.userAgent, results }),
  });
}

main().catch((err) =>
  realFetch('/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fatal: String(err?.stack ?? err), results: [] }),
  }),
);
`;

writeFileSync(entryPath, harnessCode);
writeFileSync(
  htmlPath,
  '<!doctype html><html><head><meta charset="utf-8"><title>Adapter Check</title></head><body><script type="module" src="./harness.tsx"></script></body></html>',
);

await viteMod.build({
  root: workdir,
  configFile: false,
  logLevel: 'silent',
  resolve: {
    alias: {
      '@rcs/shared': resolve('packages/shared/src/index.ts'),
      'react/jsx-runtime': resolve('apps/web/node_modules/react/jsx-runtime.js'),
      'react/jsx-dev-runtime': resolve('apps/web/node_modules/react/jsx-dev-runtime.js'),
      'react-dom/client': resolve('apps/web/node_modules/react-dom/client.js'),
      'react-dom': resolve('apps/web/node_modules/react-dom/index.js'),
      react: resolve('apps/web/node_modules/react/index.js'),
    },
  },
  esbuild: { jsx: 'automatic' },
  build: {
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: { input: htmlPath },
  },
});

const svg = (w, h, color) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${color}"/></svg>`;

const hangingResponses = new Set();
let reportResolve;
const reportPromise = new Promise((resolveFn) => {
  reportResolve = resolveFn;
});

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/report') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      reportResolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    });
    return;
  }
  if (url.pathname === '/img/fit.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    res.end(svg(936, 340, '#93c5fd'));
    return;
  }
  if (url.pathname === '/img/tall.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    res.end(svg(936, 620, '#fca5a5'));
    return;
  }
  if (url.pathname === '/img/slow-fit.svg') {
    const delay = Number(url.searchParams.get('delay') ?? 800);
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        res.end(svg(936, 340, '#86efac'));
      }
    }, delay);
    req.on('close', () => clearTimeout(timer));
    return;
  }
  if (url.pathname === '/img/hang.svg') {
    hangingResponses.add(res);
    req.on('close', () => hangingResponses.delete(res));
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const filePath = join(outDir, rel);
  if (existsSync(filePath)) {
    const ext = rel.split('.').pop();
    const mime =
      ext === 'html'
        ? 'text/html; charset=utf-8'
        : ext === 'js'
          ? 'application/javascript; charset=utf-8'
          : ext === 'css'
            ? 'text/css; charset=utf-8'
            : 'application/octet-stream';
    import('node:fs').then(({ readFileSync }) => {
      res.writeHead(200, { 'Content-Type': mime });
      res.end(readFileSync(filePath));
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
const profileDir = join(workdir, 'profile');
const child = spawn(
  browser,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--user-data-dir=' + profileDir,
    `http://127.0.0.1:${port}/`,
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] },
);

let stderr = '';
child.stderr.on('data', (d) => {
  stderr += d.toString('utf8');
});

try {
  const report = await Promise.race([
    reportPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('Browser check timed out. stderr=' + stderr.slice(0, 600))), 35000)),
  ]);
  console.log('UserAgent:', report.userAgent);
  if (report.fatal) throw new Error('Browser fatal error: ' + report.fatal);
  console.table(report.results.map((r) => ({ scenario: r.name, pass: r.pass, error: r.error ?? '' })));
  const outPath = resolve('evals/benchmarks/card-recovery-v1.1/browser-adapter-check.json');
  writeFileSync(outPath, JSON.stringify({ verifiedAt: new Date().toISOString(), ...report }, null, 2) + '\n');
  const failed = report.results.filter((r) => !r.pass);
  assert.equal(failed.length, 0, 'Failed browser scenarios: ' + JSON.stringify(failed));
  console.log('All', report.results.length, 'real-DOM browser adapter checks passed ->', outPath);
} finally {
  for (const res of hangingResponses) res.destroy();
  child.kill('SIGKILL');
  server.close();
  if (dirname(resolve(workdir)) === resolve(tmpdir())) {
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
