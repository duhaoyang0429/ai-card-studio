// Real Chromium layout for text-only synthetic revision cases. One isolated React
// root per run. Only the caller's Node callbacks may contact a model provider.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const web = resolve(repo, 'apps/web');

// This function is bundled into the browser with the imports below. No Node
// configuration, service clients, credentials, database or editor autosave.
function browserMain() {
  const events = new EventSource('tasks');
  events.onerror = () => events.close(); // Never replay a paid run after disconnect.
  events.onmessage = ({ data }) => runCase(JSON.parse(data));

  async function runCase({ token, id, article, mode, options }) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const trialHost = document.createElement('div');
    document.body.appendChild(trialHost);
    const trialRoot = createRoot(trialHost);
    const send = async (method, payload) => {
      const response = await fetch(token + '/' + method, {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw Error('Local benchmark callback unavailable');
      return response.json();
    };

    try {
      const source = buildArticleIndex(article);
      let state, initialSnapshot;
      let deck = { id, articleId: article.id, settings: defaultDeckSettings() };
      const decisions = [];
      const { initialDeck, trackCommits, ...runOptions } = options;
      const committedStates = [];
      if (initialDeck) deck = { ...deck, ...initialDeck };
      let currentPages = [], currentMeasurements, commits = 0;
      const trialPages = [];
      const checkpoint = () => ({ blocks: deck.blocks, cover: deck.cover, settings: deck.settings,
        lockedBlockIds: deck.lockedBlockIds, lockedPages: deck.lockedPages, aiSnapshot: deck.aiSnapshot,
        disabledBlockIds:deck.disabledBlockIds, overlays:deck.overlays, contentType:deck.contentType });
      const render = async (target, candidate) => {
        const { settings, contentType } = candidate;
        const blocks = candidate.blocks.filter(b => !candidate.disabledBlockIds?.includes(b.id));
        const metrics = await new Promise((done, fail) => {
          const timer = setTimeout(() => fail(Error('DOM measurement timed out')), 15000);
          const onMeasure = (value) => { clearTimeout(timer); done(value); };
          target.render(createElement(Measurer, { blocks, settings, images: source.images, onMeasure }));
        });
        const pages = paginate(blocks, metrics);
        const snapshot = buildSnapshot(pages, blocks, contentType, settings, imageUsage(blocks, source));
        return { snapshot, pages, metrics };
      };
      const measure = async () => {
        const { snapshot, pages, metrics } = await render(root, deck);
        currentPages = pages;
        currentMeasurements = metrics;
        initialSnapshot ??= snapshot;
        return snapshot;
      };
      const ctx = {
        checkpoint, measure,
        currentPages: () => currentPages,
        currentMeasurements: () => currentMeasurements,
        previewCandidate: async candidate => {
          const trial = await render(trialRoot, candidate);
          trialPages.push(trial.pages.map(p => p.blockIds));
          return trial;
        },
        commitCandidate(base, candidate) {
          if (deck.blocks !== base.blocks || deck.settings !== base.settings) return false;
          deck = { ...deck, ...candidate };
          if (trackCommits) committedStates.push(structuredClone(checkpoint()));
          commits++;
          return true;
        },
        applyDraft(proposal) { deck = applyDraft(deck, proposal); },
        restore(cp) { deck = { ...deck, ...cp }; },
        applyCover(patch) { deck.cover = { ...deck.cover, ...patch }; },
        applySettings(patch) { deck.settings = clampSettings({ ...deck.settings, ...patch }); },
        applyPatches({ patches }) {
          const { blocks, applied, skipped } = applyPatches(deck.blocks, patches, source);
          if (applied) deck.blocks = blocks;
          return { applied, skipped };
        },
        onState(next) { state = next; },
      };
      await runAgent(ctx, {
        deckId: id, mode, source, ...runOptions,
        onDecision: (decision) => decisions.push(trackCommits ? { ...decision, commits } : decision),
        semanticConfirm: async () => 'reject',
        api: {
          draft: () => send('draft', {}),
          step: (_id, messages, _model, _signal, requestedMode, stepPhase, enablePreviewVariants, enableDelegateReview, revisionSkillId) =>
            send('step', { messages, mode: requestedMode, stepPhase, enablePreviewVariants, enableDelegateReview, revisionSkillId }),
          observe: (_id, name, args) => send('observe', { name, args }),
          review: (_id, input) => send('review', input),
        },
      });
      // Measure again after rollback or settings changes, independently from the
      // last recorded state. Return the evaluated fields, not a stale aiSnapshot.
      const snapshot = await measure();
      const domCodeLines = Array.from(host.querySelectorAll('[data-block-id]')).flatMap(el => {
        const rows = Array.from(el.querySelectorAll('.b-code-line'));
        if (!rows.length) return [];
        return [{
          blockId: el.dataset.blockId,
          count: rows.length,
          lineNumbers: rows.map(row => Number(row.dataset.line)),
        }];
      });
      const finalDeck = { ...checkpoint(), id, articleId: article.id, contentType: deck.contentType };
      await send('result', { state, deck: finalDeck, snapshot, initialSnapshot, decisions, trialPages, commits, committedStates, domCodeLines });
    } catch (err) {
      await send('failure', { message: err.message }).catch(() => {});
    } finally {
      trialRoot.unmount();
      trialHost.remove();
      root.unmount();
      host.remove();
    }
  }
}

async function buildClient(dir) {
  const { build } = await import(pathToFileURL(join(web, 'node_modules/vite/dist/node/index.js')).href);
  const entry = join(dir, 'probe.jsx');
  writeFileSync(entry, `
    import { createElement } from 'react';
    import { createRoot } from 'react-dom/client';
    import { applyDraft, applyPatches, buildArticleIndex, clampSettings, defaultDeckSettings } from '@rcs/shared';
    import { runAgent } from '@web/agent/runner';
    import { Measurer } from '@web/render/Measurer';
    import { paginate } from '@web/layout/paginate';
    import { buildSnapshot, imageUsage } from '@web/layout/report';
    import '@web/render/card.css';
    import '@web/render/themes/index.css';
    (${browserMain.toString()})();
  `);
  const output = await build({
    root: dir, configFile: false, envFile: false, logLevel: 'silent',
    resolve: { alias: {
      '@rcs/shared': join(repo, 'packages/shared/src/index.ts'),
      '@web': join(web, 'src'),
      'react-dom/client': join(web, 'node_modules/react-dom/client.js'),
      react: join(web, 'node_modules/react'),
    } },
    esbuild: { jsx: 'automatic' },
    build: { write: false, minify: false, cssCodeSplit: false, rollupOptions: { input: entry, output: { inlineDynamicImports: true } } },
  });
  return {
    js: output.output.find(x => x.type === 'chunk' && x.isEntry).code,
    css: output.output.find(x => x.fileName.endsWith('.css')).source,
  };
}

/** runOne accepts { id, article, mode, api, maxTotalTokens?, maxRevisionTokens?,
 * reserveFinalCommitRound?, enableDynamicBudget?, enablePreviewVariants?, enableDelegateReview?, enableAutoReviewGate?,
 * injectProblemBlocks?, codeFidelity?, timeoutMs? }.
 * Simultaneous runOne calls share one local browser process, never a deck or a model session. */
export async function withExploreBrowser(run) {
  const browser = process.env.BENCH_CHROME ?? [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/google-chrome',
  ].find(existsSync);
  if (!browser) throw Error('Set BENCH_CHROME to Edge or Chromium executable');

  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'rcs-explore-'));
  const base = '/' + randomUUID() + '/';
  const jobs = new Map();
  let child, server, stream, origin, failBoot, bootTimer;
  function disconnected(err) {
    failBoot?.(err);
    for (const job of jobs.values()) job.finish(err);
  }

  try {
    const { js, css } = await buildClient(dir);
    let ready;
    const html = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="probe.css"><script type="module" src="probe.js"></script><body>';
    server = createServer(async (req, res) => {
      function reply(status, data = '', type = 'application/json') {
        if (res.destroyed || res.headersSent) return;
        res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
        res.end(data);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      if (!req.url.startsWith(base) || 'http://' + req.headers.host !== origin) return reply(404);
      const path = req.url.slice(base.length);
      if (req.method === 'GET') {
        if (!path) return reply(200, html, 'text/html');
        if (path === 'probe.js') return reply(200, js, 'application/javascript');
        if (path === 'probe.css') return reply(200, css, 'text/css');
        if (path !== 'tasks' || stream) return reply(404);
        stream = res;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': ready\n\n');
        res.on('close', () => disconnected(Error('Browser bridge disconnected')));
        ready();
        return;
      }
      if (req.method !== 'POST' || req.headers.origin !== origin) return reply(403);
      const [token, op] = path.split('/');
      const job = jobs.get(token);
      if (!job || job.busy) return reply(409);
      job.busy = true;
      try {
        let bytes = 0;
        const chunks = [];
        for await (const chunk of req) {
          if ((bytes += chunk.length) > 8 * 1024 * 1024) throw Error('Oversized benchmark message');
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const { id, api, signal } = job;
        signal.throwIfAborted();
        let result;
        if (op === 'draft') result = await api.draft(id, undefined, signal);
        else if (op === 'step') result = await api.step(id, body.messages, undefined, signal,
          body.mode, body.stepPhase, body.enablePreviewVariants, body.enableDelegateReview, body.revisionSkillId);
        else if (op === 'observe' && ['read_source', 'outline_source'].includes(body.name)) {
          result = await api.observe(id, body.name, body.args, signal);
        } else if (op === 'review' && api.review) {
          result = await api.review(id, body, signal);
        } else if (op === 'result' || op === 'failure') {
          reply(200, '{}');
          job.finish(op === 'failure' ? Error(body.message) : null, body);
          return;
        } else throw Error('Unsupported benchmark request');
        reply(200, JSON.stringify(result));
      } catch (error) {
        // API error details stay on Node.
        reply(500);
        job.finish(error);
      } finally {
        job.busy = false;
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    // Pass only OS/runtime essentials. In particular, never inherit provider secrets.
    const env = {};
    for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA',
      'APPDATA', 'HOME', 'LANG', 'LD_LIBRARY_PATH']) {
      if (process.env[key] != null) env[key] = process.env[key];
    }
    child = spawn(browser, [
      '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
      '--disable-extensions', '--disable-component-update', '--disable-sync', '--no-default-browser-check',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--proxy-server=127.0.0.1:1', '--proxy-bypass-list=127.0.0.1',
      '--user-data-dir=' + join(dir, 'profile'), origin + base,
    ], { windowsHide: true, stdio: 'ignore', env });
    const boot = new Promise((ok, fail) => { ready = ok; failBoot = fail; });
    child.once('error', disconnected);
    child.once('exit', () => disconnected(Error('Browser exited')));
    bootTimer = setTimeout(() => disconnected(Error('Browser startup timed out')), 20000);
    await boot;
    clearTimeout(bootTimer);

    function runOne({ id, article, mode, api, maxTotalTokens, maxRevisionTokens, reserveFinalCommitRound,
      enableDynamicBudget, enablePreviewVariants, enableDelegateReview, enableAutoReviewGate, injectProblemBlocks, codeFidelity,
      initialDeck, trackCommits, revisionSkillId, timeoutMs = 240000 }) {
      if (stream.destroyed) throw Error('Browser disconnected');
      if (article.images?.length) throw Error('Only synthetic articles without images are supported');
      const token = randomUUID();
      const controller = new AbortController();
      return new Promise((accept, reject) => {
        const timer = setTimeout(() => finish(Error('Browser case timed out: ' + id)), timeoutMs);
        function finish(error, result) {
          if (!jobs.delete(token)) return;
          clearTimeout(timer);
          if (error) { controller.abort(); reject(error); }
          else accept(result);
        }
        jobs.set(token, { id, api, signal: controller.signal, finish });
        try {
          const options = { maxTotalTokens, maxRevisionTokens, reserveFinalCommitRound, enableDynamicBudget,
            enablePreviewVariants, enableDelegateReview, enableAutoReviewGate, injectProblemBlocks, codeFidelity,
            initialDeck, trackCommits, revisionSkillId };
          stream.write('data: ' + JSON.stringify({ token, id, article, mode, options }) + '\n\n');
        } catch (error) { finish(error); }
      });
    }
    return await run(runOne);
  } finally {
    clearTimeout(bootTimer);
    disconnected(Error('Benchmark closed'));
    stream?.end();
    server?.close();
    server?.closeAllConnections();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    if (dirname(realpathSync(dir)) === parent && resolve(dir) === realpathSync(dir)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  }
}
