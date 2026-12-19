// Phase 1.1 Offline Equal-Budget Comparison & Stratified Evaluation.
// Preserves Phase 1 evals/benchmarks/card-recovery/* untouched; writes only to evals/benchmarks/card-recovery-v1.1/.
// Zero model calls, zero network calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isDeepStrictEqual } from 'node:util';
import { decks as shpDecks, measureBlocks as measureShpBlocks } from './card-repair-fixtures.mjs';
import { loadProduct } from './card-recovery-source.mjs';
import {
  FRESH_SEED,
  buildFreshScifactDecks,
  fonts,
  measureBlocksWithImages,
  sourceForDeck,
} from './card-recovery-v1.1-fixtures.mjs';
import { out, sum } from './common.mjs';

const { values } = parseArgs({
  options: {
    freeze: { type: 'boolean', default: false },
  },
});

const outDir = out + 'card-recovery-v1.1/';
mkdirSync(outDir, { recursive: true });
const sha = (data) => createHash('sha256').update(data).digest('hex');
const codeHash = (path) => sha(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));
const ms = (n) => Number(n.toFixed(3));

// Load current workspace product (Phase 1.1 fixed runner + unchanged shared & layout)
const product = await loadProduct('B');
const { shared, paginate, buildSnapshot, runAgent } = product;

// Verify shared & layout remain identical to Phase 1 policy.json
const phase1Policy = JSON.parse(readFileSync(out + 'card-recovery/policy.json', 'utf8'));
for (const [name, hash] of Object.entries(product.files)) {
  if (name.startsWith('packages/shared/') || name.startsWith('apps/web/src/layout/')) {
    assert.equal(hash, phase1Policy.BC[name], 'Shared/layout dependency drifted: ' + name);
  }
}

// Build datasets: Diagnostic (Phase 1 SHP) strictly separated from Fresh (SciFact)
const diagDev = shpDecks(60).map((d) => ({ ...d, stratum: 'shp-dev', images: [] }));
const diagHoldout = shpDecks(33, 60).map((d) => ({ ...d, stratum: 'shp-holdout', images: [] }));
const { tasks: freshTasks, corpusSha, uniqueDocs: freshUniqueDocs } = buildFreshScifactDecks();

// Cross-check strict source deduplication between SHP and SciFact
const shpPostIds = new Set([...diagDev, ...diagHoldout].flatMap((d) => d.id.split('/')));
const freshDocIds = new Set(freshTasks.flatMap((d) => d.docIds));
assert.equal(shpPostIds.size, 279);
assert.equal(freshDocIds.size, 230);
for (const id of freshDocIds) assert.ok(!shpPostIds.has(id), 'Unexpected overlap with SHP: ' + id);

const policyV11 = {
  version: '1.1',
  offlineOnly: true,
  freshSeed: FRESH_SEED,
  freshSource: { file: 'corpus.json', sha256: corpusSha, decks: freshTasks.length, uniqueDocs: freshUniqueDocs },
  diagnosticSources: {
    diagDev: { decks: diagDev.length, sha256: sha(JSON.stringify(diagDev)) },
    diagHoldout: { decks: diagHoldout.length, sha256: sha(JSON.stringify(diagHoldout)) },
  },
  freshTasksSha256: sha(JSON.stringify(freshTasks)),
  width: shared.CONTENT_W,
  fonts,
  hints: ['join', 'break', 'auto'],
  equalBudgets: [6, 10, 20],
  strategies: ['Rule-B', 'Rule-C', 'FontOnly-B6', 'FontOnly-B10', 'Joint-B6', 'Joint-B10', 'Joint-B20'],
  primaryMetric: 'isRevisionDone on initially failing decks (stratified by font_only vs pagination_required)',
  postHocCheckerNote:
    'Bounded grid (9 fonts x interior h2 join masks + bounded single-p break with h2 join). Unresolved != unsolvable.',
  productFiles: product.files,
  editorAdapterFiles: {
    useAgent: codeHash('apps/web/src/agent/useAgent.ts'),
    useDeckEditor: codeHash('apps/web/src/editor/useDeckEditor.ts'),
    editorPage: codeHash('apps/web/src/pages/EditorPage.tsx'),
  },
  harnessFiles: {
    fixturesV11: codeHash('scripts/benchmarks/card-recovery-v1.1-fixtures.mjs'),
    runnerV11: codeHash('scripts/benchmarks/card-recovery-v1.1.mjs'),
  },
};

const policyPath = outDir + 'policy-v1.1.json';
if (values.freeze && !existsSync(policyPath)) {
  writeFileSync(policyPath, JSON.stringify(policyV11, null, 2) + '\n', { flag: 'wx' });
  console.log('Froze Phase 1.1 policy ->', policyPath);
} else if (existsSync(policyPath)) {
  const existing = JSON.parse(readFileSync(policyPath, 'utf8'));
  assert.deepEqual(existing.freshTasksSha256, policyV11.freshTasksSha256, 'Fresh task set drifted from frozen policy!');
  assert.deepEqual(existing.freshSource, policyV11.freshSource, 'Fresh source drifted from frozen policy!');
}

function layoutWithSource(heights, blocks, settings, source) {
  const pages = paginate(blocks, heights(blocks, settings.fontSize));
  const picked = new Set(blocks.flatMap((b) => (b.kind === 'image' && b.imageId ? [b.imageId] : [])));
  const usable = [...source.images.values()];
  const usage = {
    used: usable.filter((im) => picked.has(im.id)).length,
    unused: usable
      .filter((im) => !picked.has(im.id))
      .map((im) => ({ id: im.id, source: source.imageUnits.get(im.id) ?? '' })),
  };
  return buildSnapshot(pages, blocks, 'opinion', settings, usage);
}

function stateSig(blocks, fontSize) {
  const hints = blocks.filter((b) => b.breakHint).map((b) => `${b.id}:${b.breakHint}`).join(',');
  return `${fontSize}|${hints}`;
}

function applyBreakHints(baseBlocks, hintMap) {
  return baseBlocks.map((b) => {
    const h = hintMap.get(b.id);
    if (h) return { ...b, breakHint: h };
    if (b.breakHint) {
      const { breakHint: _drop, ...rest } = b;
      return rest;
    }
    return b;
  });
}

function hintMapOf(blocks) {
  const m = new Map();
  for (const b of blocks) if (b.breakHint) m.set(b.id, b.breakHint);
  return m;
}

function fontDirection(snapshot) {
  const { report, pages } = snapshot;
  const spill =
    report.overflowPages.length ||
    report.exceedsPlatformLimit ||
    !report.withinTarget && report.totalCards > 9 ||
    pages.some((p) => report.thinPages.includes(p.index) && p.blocks[0]?.kind !== 'h2');
  return spill ? -1 : 1;
}

function orderedFontNeighbors(currentFont, snapshot) {
  const dir = fontDirection(snapshot);
  return fonts
    .filter((f) => f !== currentFont)
    .sort((a, b) => Math.abs(a - currentFont) - Math.abs(b - currentFont) || dir * (b - a));
}

// Same production fillWithShots logic used as a fair common round-0 pre-pass when unusedImages exist
function runAutoShotsPrepass(heights, baseBlocks, settings, source) {
  let blocks = structuredClone(baseBlocks);
  let regularMeasures = 1;
  let current = layoutWithSource(heights, blocks, settings, source);
  let shotsInserted = 0;
  if (!current.unusedImages.length) {
    return { blocks, snapshot: current, regularMeasures, shotsInserted };
  }
  const skip = new Set();
  for (let tries = 0; tries < 8; tries++) {
    const { report, pages, unusedImages } = current;
    if (report.imagesUsed >= report.imagesMax) break;
    const thin = new Set(report.thinPages);
    let sources = [];
    let picked = null;
    for (const page of pages) {
      for (const b of page.blocks) if (b.kind === 'h2') sources = b.sources ?? [];
      if (!thin.has(page.index) || page.overflow || page.blocks.some((b) => b.kind === 'image')) continue;
      const last = page.blocks[page.blocks.length - 1];
      if (!last) continue;
      const before = page.blocks[page.blocks.length - 2];
      const footnote = last.kind === 'p' && last.text.length <= 40 && !last.text.endsWith('…');
      const anchor = footnote && before && before.kind !== 'h2' ? before.id : last.id;
      const shot = unusedImages.find((im) => sources.includes(im.source) && !skip.has(`${page.index}:${im.id}`));
      if (shot) {
        picked = { key: `${page.index}:${shot.id}`, anchor, shotId: shot.id };
        break;
      }
    }
    if (!picked) break;
    skip.add(picked.key);
    const res = shared.applyPatches(
      blocks,
      [{ op: 'insert', blockId: picked.anchor, block: { kind: 'image', imageId: picked.shotId, text: '' } }],
      source,
    );
    if (!res.applied) continue;
    regularMeasures++;
    const trial = layoutWithSource(heights, res.blocks, settings, source);
    if (shared.layoutScore(trial.report) < shared.layoutScore(current.report)) {
      blocks = res.blocks;
      current = trial;
      shotsInserted++;
    } else {
      regularMeasures++;
      current = layoutWithSource(heights, blocks, settings, source);
    }
  }
  return { blocks, snapshot: current, regularMeasures, shotsInserted };
}

function verifyIntegrity(finalBlocks, finalSettings, startBlocks, defaults) {
  const strip = (bs) => bs.map(({ breakHint: _h, ...rest }) => rest);
  const contentOk = isDeepStrictEqual(strip(finalBlocks), strip(startBlocks));
  const settingsOk = isDeepStrictEqual(finalSettings, { ...defaults, fontSize: finalSettings.fontSize });
  return !(contentOk && settingsOk);
}

// 1. Rule-B & Rule-C via actual production runAgent
async function runRuleAgent(deck, heights, arm) {
  const t0 = performance.now();
  const source = sourceForDeck(deck);
  const defaults = shared.defaultDeckSettings();
  const cover = { title: 'Card Deck' };
  let cp = { blocks: structuredClone(deck.blocks), settings: { ...defaults }, cover };
  let regularMeasures = 0;
  let candidatePreviews = 0;
  let commitReMeasures = 0;
  let rollbackMeasures = 0;
  let proposed = 0;
  let blocked = 0;
  let executed = 0;
  let restored = false;
  let inCommit = false;
  let inRollback = false;
  let current = null;
  let postPrepassBlocks = null;
  let initialSnap = null;

  const ctx = {
    applyDraft() {},
    checkpoint: () => structuredClone(cp),
    restore: (next) => {
      cp = structuredClone(next);
      restored = true;
      inRollback = true;
    },
    applySettings: (patch) => {
      if (candidatePreviews > 0) inCommit = true;
      cp = { ...cp, settings: shared.clampSettings({ ...cp.settings, ...patch }) };
    },
    applyPatches: ({ patches }) => {
      const res = shared.applyPatches(cp.blocks, patches, source);
      cp = { ...cp, blocks: res.blocks };
      return res;
    },
    applyCover: (c) => {
      cp = { ...cp, cover: { ...cp.cover, ...c } };
    },
    measure: async () => {
      regularMeasures++;
      if (inCommit) {
        commitReMeasures++;
        inCommit = false;
      } else if (inRollback) {
        rollbackMeasures++;
        inRollback = false;
      }
      current = layoutWithSource(heights, cp.blocks, cp.settings, source);
      return current;
    },
    onState: () => {},
  };

  function rule(snapshot, fontSize) {
    const r = snapshot.report;
    if (r.overflowPages.length && fontSize > 30) return { id: 'r', name: 'adjust_settings', args: { fontSize: fontSize - 2 } };
    const heading = snapshot.pages.find((p) => r.thinPages.includes(p.index) && p.blocks[0]?.kind === 'h2');
    if (heading) {
      return {
        id: 'r',
        name: 'revise_blocks',
        args: { patches: [{ op: 'setBreak', blockId: heading.blocks[0].id, hint: 'join' }] },
      };
    }
    if (r.thinPages.length && fontSize < 46) return { id: 'r', name: 'adjust_settings', args: { fontSize: fontSize + 2 } };
    return { id: 'r', name: 'finish', args: {} };
  }

  let stepCount = 0;
  await runAgent(ctx, {
    deckId: deck.id,
    api: {
      draft: async () => ({ blocks: cp.blocks, cover, contentType: 'opinion', targetCards: 4 }),
      step: async () => {
        if (!postPrepassBlocks) {
          postPrepassBlocks = structuredClone(cp.blocks);
          initialSnap = current;
        }
        stepCount++;
        const tool = { ...rule(current, cp.settings.fontSize), id: 'r' + stepCount };
        return { message: { role: 'assistant', toolCalls: [tool] } };
      },
    },
    onDecision: ({ status }) => {
      proposed++;
      if (status === 'blocked') blocked++;
      else if (status === 'executed') executed++;
    },
    previewFont:
      arm !== 'Rule-C'
        ? undefined
        : async (base, fontSize) => {
            candidatePreviews++;
            return layoutWithSource(heights, base.blocks, { ...base.settings, fontSize }, source);
          },
  });

  if (!postPrepassBlocks) {
    postPrepassBlocks = structuredClone(cp.blocks);
    initialSnap = current;
  }
  const finalSnap = layoutWithSource(heights, cp.blocks, cp.settings, source);
  const initialDone = shared.isRevisionDone(initialSnap, postPrepassBlocks);
  const finalDone = shared.isRevisionDone(finalSnap, cp.blocks);
  const damaged = verifyIntegrity(cp.blocks, cp.settings, postPrepassBlocks, defaults);
  return {
    strategy: arm,
    initialDone,
    finalDone,
    fixed: !initialDone && finalDone,
    degraded: initialDone && !finalDone,
    damaged,
    initialScore: Number(shared.layoutScore(initialSnap.report).toFixed(2)),
    finalScore: Number(shared.layoutScore(finalSnap.report).toFixed(2)),
    finalFontSize: cp.settings.fontSize,
    finalHints: Object.fromEntries(cp.blocks.filter((b) => b.breakHint).map((b) => [b.id, b.breakHint])),
    regularMeasures,
    commitReMeasures,
    rollbackMeasures,
    candidatePreviews,
    totalLayouts: regularMeasures + candidatePreviews,
    modelCalls: 0,
    proposed,
    blocked,
    executed,
    restored,
    elapsedMs: ms(performance.now() - t0),
  };
}

// 2. Pure Font-Only Deterministic Search under strict total layout budget B
function runFontOnly(deck, heights, budget) {
  const t0 = performance.now();
  const source = sourceForDeck(deck);
  const defaults = shared.defaultDeckSettings();
  const pre = runAutoShotsPrepass(heights, deck.blocks, defaults, source);
  const startBlocks = pre.blocks;
  const initialSnap = pre.snapshot;
  const initialDone = shared.isRevisionDone(initialSnap, startBlocks);
  let regularMeasures = pre.regularMeasures;
  let candidatePreviews = 0;
  let commitReMeasures = 0;
  let finalBlocks = startBlocks;
  let finalSettings = { ...defaults };
  let finalSnap = initialSnap;

  if (!initialDone) {
    // Reserve 1 layout for final commit re-measure so totalLayouts NEVER exceeds budget
    const maxPreviews = Math.max(0, budget - regularMeasures - 1);
    const candidates = orderedFontNeighbors(defaults.fontSize, initialSnap).slice(0, maxPreviews);
    for (const fontSize of candidates) {
      candidatePreviews++;
      const trialSettings = { ...defaults, fontSize };
      const trialSnap = layoutWithSource(heights, startBlocks, trialSettings, source);
      if (shared.isRevisionDone(trialSnap, startBlocks)) {
        // Commit & re-measure
        finalSettings = trialSettings;
        regularMeasures++;
        commitReMeasures++;
        finalSnap = layoutWithSource(heights, finalBlocks, finalSettings, source);
        break;
      }
    }
  }

  const totalLayouts = regularMeasures + candidatePreviews;
  assert.ok(totalLayouts <= Math.max(budget, pre.regularMeasures), 'Budget exceeded');
  const finalDone = shared.isRevisionDone(finalSnap, finalBlocks);
  return {
    strategy: `FontOnly-B${budget}`,
    initialDone,
    finalDone,
    fixed: !initialDone && finalDone,
    degraded: initialDone && !finalDone,
    damaged: verifyIntegrity(finalBlocks, finalSettings, startBlocks, defaults),
    initialScore: Number(shared.layoutScore(initialSnap.report).toFixed(2)),
    finalScore: Number(shared.layoutScore(finalSnap.report).toFixed(2)),
    finalFontSize: finalSettings.fontSize,
    finalHints: Object.fromEntries(finalBlocks.filter((b) => b.breakHint).map((b) => [b.id, b.breakHint])),
    regularMeasures,
    commitReMeasures,
    rollbackMeasures: 0,
    candidatePreviews,
    totalLayouts,
    modelCalls: 0,
    proposed: 0,
    blocked: 0,
    executed: commitReMeasures,
    restored: false,
    elapsedMs: ms(performance.now() - t0),
  };
}

// 3. Deterministic Pagination + Font Joint Heuristic Search under strict total layout budget B
function runJointSearch(deck, heights, budget) {
  const t0 = performance.now();
  const source = sourceForDeck(deck);
  const defaults = shared.defaultDeckSettings();
  const pre = runAutoShotsPrepass(heights, deck.blocks, defaults, source);
  const startBlocks = pre.blocks;
  const initialSnap = pre.snapshot;
  const initialDone = shared.isRevisionDone(initialSnap, startBlocks);
  let regularMeasures = pre.regularMeasures;
  let candidatePreviews = 0;
  let commitReMeasures = 0;
  let finalBlocks = startBlocks;
  let finalSettings = { ...defaults };
  let finalSnap = initialSnap;

  if (!initialDone) {
    const maxPreviews = Math.max(0, budget - regularMeasures - 1);
    const visited = new Set([stateSig(startBlocks, defaults.fontSize)]);
    const queue = [];

    const pushCandidate = (candHints, candFont, priority, depth, kind) => {
      const blocks = applyBreakHints(startBlocks, candHints);
      const sig = stateSig(blocks, candFont);
      if (visited.has(sig)) return;
      visited.add(sig);
      queue.push({ hints: candHints, blocks, fontSize: candFont, priority, depth, kind });
    };

    const enqueueNeighbors = (node, isRoot) => {
      const { hints, snapshot, fontSize, score, depth } = node;
      const thinSet = new Set(snapshot.report.thinPages);
      const tooManyCards = !snapshot.report.withinTarget && snapshot.report.totalCards > 9;
      const orderedFonts = orderedFontNeighbors(fontSize, snapshot);

      // (A) High-leverage interior h2 join moves (eliminates thin chapter pages or excess cards)
      const h2Targets = [];
      for (const p of snapshot.pages) {
        const first = p.blocks[0];
        if (p.index > 0 && first?.kind === 'h2' && hints.get(first.id) !== 'join') {
          const touchesThin = thinSet.has(p.index) || thinSet.has(p.index - 1);
          if (touchesThin || tooManyCards) {
            const minFill = Math.min(snapshot.report.fills[p.index] ?? 1, snapshot.report.fills[p.index - 1] ?? 1);
            h2Targets.push({ id: first.id, minFill });
          }
        }
      }
      h2Targets.sort((a, b) => a.minFill - b.minFill);
      h2Targets.forEach((t, rank) => {
        const nextHints = new Map(hints);
        nextHints.set(t.id, 'join');
        // At root, prioritize top h2 join alongside nearest font moves
        const prio = isRoot ? -100 + rank * 2.5 : score + depth * 0.4 + rank * 0.5;
        pushCandidate(nextHints, fontSize, prio, depth + 1, 'h2-join');
      });

      // (B) Directional font neighbors
      orderedFonts.forEach((f, rank) => {
        const dist = Math.abs(f - defaults.fontSize);
        // Interleave first 2 font neighbors with top h2 joins at root so B=6 explores both axes!
        const prio = isRoot
          ? rank < 2
            ? -101 + rank * 3
            : -90 + rank * 4
          : score + depth * 0.6 + rank * 1.2 + dist * 0.05;
        pushCandidate(new Map(hints), f, prio, depth + 1, 'font');
      });

      // (C) Eligible paragraph break moves (enables split-then-merge on thin/overflow boundaries)
      if (depth <= 1 && budget >= 10) {
        const blockIdx = new Map(node.blocks.map((b, i) => [b.id, i]));
        let pAdded = 0;
        for (const p of snapshot.pages) {
          if (pAdded >= 2) break;
          if (!thinSet.has(p.index) && !snapshot.report.overflowPages.includes(p.index)) continue;
          const prevPage = snapshot.pages[p.index - 1];
          const candPage = prevPage && prevPage.blocks.length >= 3 ? prevPage : p.blocks.length >= 3 ? p : null;
          if (!candPage) continue;
          const b = candPage.blocks[candPage.blocks.length - 1];
          const idx = blockIdx.get(b.id);
          const prevBlock = idx > 0 ? node.blocks[idx - 1] : null;
          if (b.kind === 'p' && prevBlock?.kind !== 'h2' && prevBlock?.kind !== 'h3' && hints.get(b.id) !== 'break') {
            const nextHints = new Map(hints);
            nextHints.set(b.id, 'break');
            pushCandidate(nextHints, fontSize, score + 1.8 + depth + pAdded * 0.5, depth + 1, 'p-break');
            pAdded++;
          }
        }
      }
    };

    const rootNode = {
      hints: hintMapOf(startBlocks),
      blocks: startBlocks,
      fontSize: defaults.fontSize,
      snapshot: initialSnap,
      score: shared.layoutScore(initialSnap.report),
      depth: 0,
    };
    enqueueNeighbors(rootNode, true);

    const bestScoreRef = { score: rootNode.score };
    while (candidatePreviews < maxPreviews && queue.length > 0) {
      queue.sort((a, b) => a.priority - b.priority);
      const item = queue.shift();
      candidatePreviews++;
      const trialSettings = { ...defaults, fontSize: item.fontSize };
      const trialSnap = layoutWithSource(heights, item.blocks, trialSettings, source);
      if (shared.isRevisionDone(trialSnap, item.blocks)) {
        // Commit & re-measure
        finalBlocks = item.blocks;
        finalSettings = trialSettings;
        regularMeasures++;
        commitReMeasures++;
        finalSnap = layoutWithSource(heights, finalBlocks, finalSettings, source);
        break;
      }
      const trialScore = shared.layoutScore(trialSnap.report);
      const improved = trialScore < bestScoreRef.score;
      if (improved) bestScoreRef.score = trialScore;
      // Expand promising states (improved score, any h2-join that changed layout, or p-break for split-then-merge)
      const layoutChanged =
        !isDeepStrictEqual(
          trialSnap.pages.map((p) => p.blocks.map((b) => b.id)),
          initialSnap.pages.map((p) => p.blocks.map((b) => b.id)),
        );
      if (item.depth < 3 && (improved || (layoutChanged && (item.kind === 'h2-join' || item.kind === 'p-break')))) {
        enqueueNeighbors(
          {
            hints: item.hints,
            blocks: item.blocks,
            fontSize: item.fontSize,
            snapshot: trialSnap,
            score: trialScore,
            depth: item.depth,
          },
          false,
        );
      }
    }
  }

  const totalLayouts = regularMeasures + candidatePreviews;
  assert.ok(totalLayouts <= Math.max(budget, pre.regularMeasures), 'Budget exceeded');
  const finalDone = shared.isRevisionDone(finalSnap, finalBlocks);
  return {
    strategy: `Joint-B${budget}`,
    initialDone,
    finalDone,
    fixed: !initialDone && finalDone,
    degraded: initialDone && !finalDone,
    damaged: verifyIntegrity(finalBlocks, finalSettings, startBlocks, defaults),
    initialScore: Number(shared.layoutScore(initialSnap.report).toFixed(2)),
    finalScore: Number(shared.layoutScore(finalSnap.report).toFixed(2)),
    finalFontSize: finalSettings.fontSize,
    finalHints: Object.fromEntries(finalBlocks.filter((b) => b.breakHint).map((b) => [b.id, b.breakHint])),
    regularMeasures,
    commitReMeasures,
    rollbackMeasures: 0,
    candidatePreviews,
    totalLayouts,
    modelCalls: 0,
    proposed: 0,
    blocked: 0,
    executed: commitReMeasures,
    restored: false,
    elapsedMs: ms(performance.now() - t0),
  };
}

// 4. Independent Post-Hoc Stratification Checker (runs strictly AFTER all strategies!)
function postHocClassify(deck, heights) {
  const source = sourceForDeck(deck);
  const defaults = shared.defaultDeckSettings();
  const pre = runAutoShotsPrepass(heights, deck.blocks, defaults, source);
  const startBlocks = pre.blocks;
  const initialSnap = pre.snapshot;
  let checkerLayouts = 1;

  if (shared.isRevisionDone(initialSnap, startBlocks)) {
    return {
      category: 'initially_passing',
      subCategory: pre.shotsInserted > 0 ? 'passed_after_autoshots' : 'passed_as_is',
      fontOnlyWitness: null,
      paginationWitness: null,
      inPhase1Grid36: true,
      checkerLayouts,
      shotsInserted: pre.shotsInserted,
    };
  }

  // (1) Check pure font-only across all 9 fonts
  let fontOnlyWitness = null;
  for (const fontSize of fonts) {
    if (fontSize === defaults.fontSize) continue;
    checkerLayouts++;
    const snap = layoutWithSource(heights, startBlocks, { ...defaults, fontSize }, source);
    if (shared.isRevisionDone(snap, startBlocks)) {
      fontOnlyWitness = { fontSize, hints: {} };
      break;
    }
  }
  if (fontOnlyWitness) {
    return {
      category: 'font_only_solvable',
      subCategory: Math.abs(fontOnlyWitness.fontSize - 36) <= 4 ? 'within_near4' : 'beyond_near4',
      fontOnlyWitness,
      paginationWitness: null,
      inPhase1Grid36: true,
      checkerLayouts,
      shotsInserted: pre.shotsInserted,
    };
  }

  // (2) Check all interior h2 join masks x all 9 fonts
  const interiorH2s = startBlocks.filter((b, i) => i > 0 && b.kind === 'h2').map((b) => b.id);
  const maskCount = 1 << Math.min(interiorH2s.length, 5);
  let breakOnlyWitness = null;
  let jointWitness = null;
  let minFontOverflow = true;
  let anyWithinTarget = false;

  for (let mask = 1; mask < maskCount; mask++) {
    const hints = new Map();
    for (let bit = 0; bit < interiorH2s.length && bit < 5; bit++) {
      if (mask & (1 << bit)) hints.set(interiorH2s[bit], 'join');
    }
    const blocks = applyBreakHints(startBlocks, hints);
    for (const fontSize of fonts) {
      checkerLayouts++;
      const snap = layoutWithSource(heights, blocks, { ...defaults, fontSize }, source);
      if (snap.report.withinTarget) anyWithinTarget = true;
      if (fontSize === 30 && snap.report.overflowPages.length === 0) minFontOverflow = false;
      if (shared.isRevisionDone(snap, blocks)) {
        const w = { fontSize, hints: Object.fromEntries(hints) };
        if (fontSize === defaults.fontSize && !breakOnlyWitness) breakOnlyWitness = w;
        if (!jointWitness || Math.abs(fontSize - 36) < Math.abs(jointWitness.fontSize - 36)) jointWitness = w;
      }
    }
  }

  // (3) If still not found, also check single eligible paragraph break + interior h2 join masks (bounded)
  if (!breakOnlyWitness && !jointWitness) {
    const eligiblePs = startBlocks
      .map((b, idx) => ({ b, idx }))
      .filter(({ b, idx }) => b.kind === 'p' && idx > 1 && startBlocks[idx - 1]?.kind !== 'h2' && startBlocks[idx - 1]?.kind !== 'h3')
      .map(({ b }) => b.id)
      .slice(0, 6);
    const probeFonts = [36, 34, 38, 32, 40, 30, 42, 44, 46];
    let extra = 0;
    outer: for (const pid of eligiblePs) {
      for (let mask = 0; mask < Math.min(maskCount, 8); mask++) {
        const hints = new Map([[pid, 'break']]);
        for (let bit = 0; bit < interiorH2s.length && bit < 3; bit++) {
          if (mask & (1 << bit)) hints.set(interiorH2s[bit], 'join');
        }
        const blocks = applyBreakHints(startBlocks, hints);
        for (const fontSize of probeFonts) {
          if (++extra > 360) break outer;
          checkerLayouts++;
          const snap = layoutWithSource(heights, blocks, { ...defaults, fontSize }, source);
          if (snap.report.withinTarget) anyWithinTarget = true;
          if (shared.isRevisionDone(snap, blocks)) {
            const w = { fontSize, hints: Object.fromEntries(hints) };
            if (fontSize === defaults.fontSize && !breakOnlyWitness) breakOnlyWitness = w;
            jointWitness = w;
            break outer;
          }
        }
      }
    }
  }

  if (breakOnlyWitness || jointWitness) {
    const witness = breakOnlyWitness ?? jointWitness;
    const isH2Only = Object.values(witness.hints).every((v) => v === 'join');
    return {
      category: 'pagination_required_solvable',
      subCategory: breakOnlyWitness ? 'break_only_at_36' : 'joint_font_and_break',
      fontOnlyWitness: null,
      paginationWitness: witness,
      inPhase1Grid36: isH2Only && interiorH2s.length <= 2,
      checkerLayouts,
      shotsInserted: pre.shotsInserted,
    };
  }

  // Unresolved within bounded grid (explicitly NOT "unsolvable")
  const imgGap = shared.imageGap(initialSnap.report);
  const subCategory =
    imgGap !== 0
      ? 'image_gap_unfillable_by_font_break'
      : minFontOverflow
        ? 'overflow_even_at_30px_in_grid'
        : !anyWithinTarget
          ? 'card_count_out_of_range_in_grid'
          : 'unresolved_within_bounded_grid';

  return {
    category: 'unresolved_in_bounded_grid',
    subCategory,
    fontOnlyWitness: null,
    paginationWitness: null,
    inPhase1Grid36: false,
    checkerLayouts,
    shotsInserted: pre.shotsInserted,
  };
}

function summarizeSuite(suiteName, rows) {
  const strategies = rows[0].runs.map((r) => r.strategy);
  const strata = ['initially_passing', 'font_only_solvable', 'pagination_required_solvable', 'unresolved_in_bounded_grid'];
  const strataCounts = Object.fromEntries(strata.map((s) => [s, rows.filter((r) => r.classification.category === s).length]));
  const subCounts = {};
  for (const r of rows) {
    const k = `${r.classification.category}:${r.classification.subCategory}`;
    subCounts[k] = (subCounts[k] ?? 0) + 1;
  }

  const byStrategy = strategies.map((name, idx) => {
    const runs = rows.map((r) => ({ ...r.runs[idx], cat: r.classification.category, id: r.id, deckStratum: r.stratum }));
    const failed = runs.filter((r) => !r.initialDone);
    const fontOnly = failed.filter((r) => r.cat === 'font_only_solvable');
    const pagReq = failed.filter((r) => r.cat === 'pagination_required_solvable');
    const fixedAll = failed.filter((r) => r.fixed);
    const fixedFont = fontOnly.filter((r) => r.fixed);
    const fixedPag = pagReq.filter((r) => r.fixed);
    const regular = sum(runs.map((r) => r.regularMeasures));
    const commits = sum(runs.map((r) => r.commitReMeasures));
    const previews = sum(runs.map((r) => r.candidatePreviews));
    const total = sum(runs.map((r) => r.totalLayouts));
    return {
      strategy: name,
      decks: runs.length,
      initiallyFailed: failed.length,
      fixed: fixedAll.length,
      fixedFontOnly: `${fixedFont.length}/${fontOnly.length}`,
      fixedPaginationReq: `${fixedPag.length}/${pagReq.length}`,
      damaged: runs.filter((r) => r.damaged).length,
      degraded: runs.filter((r) => r.degraded).length,
      regularMeasures: regular,
      commitReMeasures: commits,
      candidatePreviews: previews,
      totalLayouts: total,
      avgLayoutsPerFailed: failed.length ? Number((sum(failed.map((r) => r.totalLayouts)) / failed.length).toFixed(2)) : 0,
      modelCalls: sum(runs.map((r) => r.modelCalls)),
      elapsedMs: ms(sum(runs.map((r) => r.elapsedMs))),
    };
  });

  // Compute strategy-unique wins & failures
  const solvedSets = Object.fromEntries(
    strategies.map((name, idx) => [name, new Set(rows.filter((r) => r.runs[idx].fixed).map((r) => r.id))]),
  );
  const comparisons = {
    jointB6_minus_fontB6: [...solvedSets['Joint-B6']].filter((id) => !solvedSets['FontOnly-B6'].has(id)),
    fontB6_minus_jointB6: [...solvedSets['FontOnly-B6']].filter((id) => !solvedSets['Joint-B6'].has(id)),
    jointB10_minus_fontB10: [...solvedSets['Joint-B10']].filter((id) => !solvedSets['FontOnly-B10'].has(id)),
    fontB10_minus_jointB10: [...solvedSets['FontOnly-B10']].filter((id) => !solvedSets['Joint-B10'].has(id)),
    jointB10_minus_ruleC: [...solvedSets['Joint-B10']].filter((id) => !solvedSets['Rule-C'].has(id)),
    ruleC_minus_jointB10: [...solvedSets['Rule-C']].filter((id) => !solvedSets['Joint-B10'].has(id)),
    jointB20_minus_jointB10: [...solvedSets['Joint-B20']].filter((id) => !solvedSets['Joint-B10'].has(id)),
    ruleC_minus_fontB6: [...solvedSets['Rule-C']].filter((id) => !solvedSets['FontOnly-B6'].has(id)),
    fontB6_minus_ruleC: [...solvedSets['FontOnly-B6']].filter((id) => !solvedSets['Rule-C'].has(id)),
  };

  return { suiteName, strataCounts, subCounts, byStrategy, comparisons };
}

async function runSuite(suiteName, tasks, useImageMeasurer) {
  const t0 = performance.now();
  const heights = useImageMeasurer
    ? measureBlocksWithImages(tasks, shared.CONTENT_W)
    : measureShpBlocks(tasks, shared.CONTENT_W);
  const premeasureMs = ms(performance.now() - t0);

  const rows = [];
  for (const deck of tasks) {
    // Run all 7 strategies BEFORE independent post-hoc checker
    const runs = [
      await runRuleAgent(deck, heights, 'Rule-B'),
      await runRuleAgent(deck, heights, 'Rule-C'),
      runFontOnly(deck, heights, 6),
      runFontOnly(deck, heights, 10),
      runJointSearch(deck, heights, 6),
      runJointSearch(deck, heights, 10),
      runJointSearch(deck, heights, 20),
    ];
    // Verify identical starting done status across all 7 strategies
    for (const r of runs) {
      assert.equal(r.initialDone, runs[0].initialDone, `Initial done mismatch on ${deck.id} (${r.strategy})`);
      assert.equal(r.damaged, false, `Content damage detected on ${deck.id} (${r.strategy})`);
      assert.equal(r.degraded, false, `Degradation detected on ${deck.id} (${r.strategy})`);
    }
    rows.push({ id: deck.id, stratum: deck.stratum, hasImages: (deck.images?.length ?? 0) > 0, runs });
  }

  // Independent post-hoc stratification AFTER all strategy decisions
  let totalCheckerLayouts = 0;
  for (let i = 0; i < tasks.length; i++) {
    const cls = postHocClassify(tasks[i], heights);
    rows[i].classification = cls;
    totalCheckerLayouts += cls.checkerLayouts;
  }

  const summary = summarizeSuite(suiteName, rows);
  const payload = {
    suiteName,
    node: process.version,
    domReadsShared: heights.domReads,
    premeasureMs,
    totalCheckerLayouts,
    ...summary,
  };
  writeFileSync(outDir + suiteName + '.json', JSON.stringify(payload, null, 2) + '\n');
  writeFileSync(outDir + suiteName + '.jsonl', rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(`\n=== ${suiteName} (DOM reads=${heights.domReads}, premeasure=${premeasureMs}ms, checkerLayouts=${totalCheckerLayouts}) ===`);
  console.log('Strata:', summary.strataCounts);
  console.log('Sub-strata:', summary.subCounts);
  console.table(summary.byStrategy);
  console.log('Unique diffs:', Object.fromEntries(Object.entries(summary.comparisons).map(([k, v]) => [k, v.length])));
  return payload;
}

const diagDevSummary = await runSuite('diag-dev', diagDev, false);
const diagHoldoutSummary = await runSuite('diag-holdout', diagHoldout, false);
const freshSummary = await runSuite('fresh-scifact', freshTasks, true);

writeFileSync(
  outDir + 'summary.json',
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      policySha256: sha(readFileSync(policyPath, 'utf8')),
      suites: {
        'diag-dev': diagDevSummary,
        'diag-holdout': diagHoldoutSummary,
        'fresh-scifact': freshSummary,
      },
    },
    null,
    2,
  ) + '\n',
);
console.log('\nSaved full Phase 1.1 summary ->', outDir + 'summary.json');
