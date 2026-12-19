// Offline. Reopen each final artifact in a fresh browser and compare the layout
// to the one measured on exit. This does not regrade the original finish action.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { exploreCases } from '../explore-cases.mjs';
import { withExploreBrowser } from '../explore-browser.mjs';
import { digest } from '../explore-ablation.mjs';

const id = process.argv[2];
assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(id), 'Pass a local run ID');
const { isLayoutHealthy } = createRequire(new URL('../../../apps/server/package.json', import.meta.url))('@rcs/shared');
const run = JSON.parse(readFileSync('evals/benchmarks/exploration/' + id + '/runs.json', 'utf8'));
if (!process.argv.includes('--partial')) assert(run.finished && run.rows.length === 32);
let pages = 0;
await withExploreBrowser(async measure => {
  for (const row of run.rows) {
    const { article } = exploreCases.find(c => c.id === row.id);
    const { deck, final } = row;
    assert.equal(digest(article), row.sourceHash);
    const { themeId, accentId, targetCards, topic, series } = deck.settings;
    const draft = { themeId, accentId, targetCards, topic, series,
      contentType: deck.contentType, blocks: deck.blocks, cover: deck.cover };
    let n = 0;
    const restored = await measure({
      id: row.id, article, mode: 'explore', codeFidelity: row.codeFidelity,
      api: {
        draft: async () => draft,
        step: async () => {
          const tool = ++n === 1 ? { name:'adjust_settings', args:deck.settings } :
            { name:'finish', args:{ summary:'离线复测' } };
          return { finishReason:'tool_calls', message:{ role:'assistant', toolCalls:[{ id:'local-' + n, ...tool }] } };
        },
      },
    });
    assert.deepEqual(restored.deck.blocks, deck.blocks);
    assert.deepEqual(restored.deck.settings, deck.settings);
    const { report } = restored.snapshot;
    assert.equal(report.totalCards, final.cards);
    assert.deepEqual(report.fills, final.fills);
    assert.deepEqual(report.thinPages, final.thin);
    assert.deepEqual(report.overflowPages, final.overflow);
    assert.equal(isLayoutHealthy(report), final.layoutHealthy);
    pages += report.contentPages;
  }
});
console.log('PASS', run.rows.length, 'decks,', pages, 'content pages remeasured, 0 API requests');
