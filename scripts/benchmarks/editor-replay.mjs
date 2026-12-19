import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { settings, out, data, sample, save, sum } from './common.mjs';
import { loadEntry, webRequire } from './git-entry.mjs';
import * as shared from '../../packages/shared/dist/index.js';

const cfg = settings();
const docs = sample(
  readFileSync(out + 'data/iterater-doc.json', 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s)),
  Math.min(cfg.limit, 51),
);
const corpus = sample(data('corpus'), Math.min(cfg.limit, 200));
const block = (text) => ({ id: 'body', kind: 'p', text });
const cover = { title: 'Revision' };
const settingsDeck = shared.defaultDeckSettings();
const edits = await loadEntry('26fa8b5', 'apps/server/src/flywheel/edit-diff.ts');
const layout = await loadEntry('ffa7870', 'apps/web/src/layout/report.ts');
const { paginate } = await loadEntry('ffa7870', 'apps/web/src/layout/paginate.ts');
const rows = [],
  diffRows = [],
  exportsRows = [];

// Replay gold edit spans from right to left so original offsets remain valid.
function versions(d) {
  let text = d.before_revision;
  const states = [text];
  for (const a of [...d.edit_actions].sort((x, y) => y.start_char_pos - x.start_char_pos)) {
    const chars = [...text],
      start = a.start_char_pos,
      end = a.end_char_pos;
    if (chars.slice(start, end).join('') !== (a.before ?? ''))
      throw Error('Unaligned public edit ' + d.doc_id);
    text = chars.slice(0, start).join('') + (a.after ?? '') + chars.slice(end).join('');
    states.push(text);
  }
  return states;
}
const trajectories = docs.map(versions);
const texts = [...new Set(trajectories.flat())];
const folder = mkdtempSync(join(tmpdir(), 'card-layout-'));
let heights;
try {
  const page = join(folder, 'measure.html');
  const browser =
    process.env.BENCH_CHROME ??
    [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      '/usr/bin/chromium',
      '/usr/bin/google-chrome',
    ].find(existsSync);
  if (!browser) throw Error('Set BENCH_CHROME to Chrome/Edge');
  writeFileSync(
    page,
    '<!doctype html><meta charset=utf-8><div id="p" style="width:' +
      shared.CONTENT_W +
      'px;font:32px/1.55 Arial;overflow-wrap:anywhere"></div><pre id="sizes"></pre><script>const texts=' +
      JSON.stringify(texts).replaceAll('<', '\\u003c') +
      ';sizes.textContent=JSON.stringify(texts.map(t=>{p.textContent=t;return p.getBoundingClientRect().height}));</script>',
  );
  const html = execFileSync(
    browser,
    [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--user-data-dir=' + join(folder, 'profile'),
      '--dump-dom',
      pathToFileURL(page).href,
    ],
    { encoding: 'utf8', maxBuffer: 8e6, timeout: 90000, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  heights = new Map(
    JSON.parse(html.match(/<pre id="sizes">(\[[\d,.]+\])<\/pre>/)[1]).map((v, i) => [texts[i], v]),
  );
} finally {
  if (dirname(resolve(folder)) === resolve(tmpdir()))
    rmSync(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
const measure = (blocks) => {
  const pages = paginate(blocks, {
    heights: { body: heights.get(blocks[0].text) },
    tails: { body: 0 },
    pictures: {},
    grows: {},
  });
  return layout.buildSnapshot(pages, blocks, 'opinion', settingsDeck, { used: 0, unused: [] });
};

for (const variant of ['b1bd225', 'ffa7870', 'ffa7870-rollback-off']) {
  const revision = variant.split('-')[0];
  const runner = await loadEntry(revision, 'apps/web/src/agent/runner.ts', 'export {agentApi as replayApi}', {
    '../api/endpoints': 'export const agentApi={}',
  });
  for (const [i, d] of docs.entries()) {
    const states = trajectories[i];
    let blocks = [block(states[0])],
      turn = 0,
      restores = 0,
      finalState;
    const chars = [];
    const api = runner.replayApi;
    api.draft = async () => ({ contentType: 'opinion', targetCards: 4, blocks, cover });
    api.step = async (_, messages) => {
      chars.push(JSON.stringify(messages).length);
      turn++;
      const next = states[turn];
      const call =
        next === undefined
          ? { name: 'finish', args: {} }
          : {
              name: 'revise_blocks',
              args: { patches: [{ op: 'replace', blockId: 'body', block: { text: next } }] },
            };
      return { message: { role: 'assistant', toolCalls: [{ id: 'r' + turn, ...call }] } };
    };
    const ctx = {
      applyDraft: (p) => {
        blocks = p.blocks;
      },
      checkpoint: () => ({ blocks, cover, settings: settingsDeck }),
      restore: (cp) => {
        if (variant !== 'ffa7870-rollback-off') {
          blocks = cp.blocks;
          restores++;
        }
      },
      measure: async () => measure(blocks),
      onState: (s) => {
        finalState = s;
      },
      applyPatches: ({ patches }) => {
        blocks = [block(patches[0].block.text)];
        return { applied: 1, skipped: [] };
      },
    };
    await runner.runAgent(ctx, { deckId: d.doc_id, api });
    rows.push({
      revision: variant,
      id: d.doc_id,
      depth: d.revision_depth,
      calls: turn,
      chars: sum(chars),
      perCallChars: chars,
      finalScore: shared.layoutScore(measure(blocks).report),
      restores,
      reportedRounds: finalState.telemetry?.rounds.length ?? null,
    });
  }
}
for (const d of docs) {
  // Public span alignment supplies stable IDs; the oracle is the published A/D/R type.
  const before = [],
    after = [];
  const expected = [0, 0, 0];
  d.edit_actions.forEach((a, i) => {
    if (a.before != null) before.push({ ...block(a.before), id: String(i) });
    if (a.after != null) after.push({ ...block(a.after), id: String(i) });
    expected[['A', 'D', 'R'].indexOf(a.type)]++;
  });
  const run = (snapshot) => {
    const r = edits.computeEditDiff(snapshot, cover, after);
    return [r.addedCount, r.removedCount, r.modifiedCount];
  };
  diffRows.push({
    id: d.doc_id,
    depth: d.revision_depth,
    expected,
    withSnapshot: run({ blocks: before, cover }),
    finalOnly: run(undefined),
  });
}
const meta = await loadEntry('ed07ddc', 'apps/web/src/export/publish-meta.ts');
const zipReaders = {};
for (const rev of ['26fa8b5', 'ed07ddc']) {
  zipReaders[rev] = await loadEntry(rev, 'apps/web/src/export/exportDeck.ts', '', {
    'modern-screenshot':
      "export async function domToPng(){return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9woAAAAASUVORK5CYII='}",
  });
}
const JSZip = webRequire('jszip');
for (const d of corpus) {
  const sentences = d.text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const blocks = sentences.map((text, i) => ({ ...block(text), id: String(i) }));
  const pages = [];
  for (let i = 0; i < blocks.length; i += 3)
    pages.push({ section: d.title, blockIds: blocks.slice(i, i + 3).map((b) => b.id) });
  const names = Array.from({ length: pages.length + 1 }, (_, i) => 'card-' + i);
  const root = {
    querySelectorAll: () => names.map((name) => ({ dataset: { cardName: name }, querySelector: () => null })),
  };
  const result = meta.buildPublishArtifacts({
    article: { title: d.title, markdown: d.text },
    deck: { contentType: 'opinion', cover: { title: d.title }, settings: settingsDeck, blocks },
    blockMap: new Map(blocks.map((b) => [b.id, b])),
    pages,
    cardNames: names,
    generatedAt: '2026-12-12T00:00:00Z',
  });
  for (const rev of Object.keys(zipReaders)) {
    const opts =
      rev === 'ed07ddc'
        ? { extraFiles: { 'publish-meta.json': result.metaJson, 'summary.md': result.summaryMarkdown } }
        : {};
    const blob = await zipReaders[rev].exportDeckToZip(root, opts);
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const entry = zip.file('publish-meta.json');
    const m = entry && JSON.parse(await entry.async('string'));
    const ok = Boolean(
      m &&
        zip.file('summary.md') &&
        m.jsonLd['@type'] === 'Article' &&
        m.jsonLd.headline === d.title.trim().replace(/\s+/g, ' ') &&
        m.cards.length === names.length &&
        m.caption.length <= 1000 &&
        m.jsonLd.image.length === names.length &&
        m.jsonLd.image.every(
          (im, i) =>
            im.contentUrl === names[i] + '.png' &&
            zip.file(im.contentUrl) &&
            im.caption.length > 0 &&
            im.caption.length <= 180,
        ),
    );
    exportsRows.push({ id: d._id, revision: rev, cards: names.length, hasMetadata: Boolean(m), ok });
  }
}
const exact = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const summary = {
  versions: docs.length,
  documents: new Set(docs.map((x) => x.doc_id)).size,
  editActions: sum(docs.map((d) => d.edit_actions.length)),
  diffCorrect: diffRows.filter((r) => exact(r.expected, r.withSnapshot)).length,
  fallbackCorrect: diffRows.filter((r) => exact(r.expected, r.finalOnly)).length,
  runners: {},
  metadata: {},
};
for (const rev of ['b1bd225', 'ffa7870', 'ffa7870-rollback-off']) {
  const selected = rows.filter((r) => r.revision === rev);
  summary.runners[rev] = {
    calls: sum(selected.map((r) => r.calls)),
    chars: sum(selected.map((r) => r.chars)),
    restores: sum(selected.map((r) => r.restores)),
    telemetry: selected.filter((r) => r.reportedRounds === r.calls).length,
    scoreSum: sum(selected.map((r) => r.finalScore)),
  };
}
for (const rev of Object.keys(zipReaders)) {
  const selected = exportsRows.filter((r) => r.revision === rev);
  summary.metadata[rev] = {
    cases: selected.length,
    ok: selected.filter((r) => r.ok).length,
    sidecars: selected.filter((r) => r.hasMetadata).length,
  };
}
save('editor-replay', { limit: cfg.limit, provider: 'offline' }, { summary, rows, diffRows, exportsRows });
