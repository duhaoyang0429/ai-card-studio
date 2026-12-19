// Deterministic "Split-Group + Merge" (拆组-合并) compound operator for Phase 1.2.
// Purely structural: derives candidate (p break x interior h2 join x fontSize) combinations
// from paginate.ts's buildGroups atomic-group structure and layout report diagnostics.
// Zero peeking at post-hoc checker witnesses; strict totalLayouts budget accounting.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { fonts, sourceForDeck } from './card-recovery-v1.1-fixtures.mjs';

export function layoutWithSource(product, heights, blocks, settings, source) {
  const pages = product.paginate(blocks, heights(blocks, settings.fontSize));
  const picked = new Set(blocks.flatMap((b) => (b.kind === 'image' && b.imageId ? [b.imageId] : [])));
  const usable = [...source.images.values()];
  const usage = {
    used: usable.filter((im) => picked.has(im.id)).length,
    unused: usable
      .filter((im) => !picked.has(im.id))
      .map((im) => ({ id: im.id, source: source.imageUnits.get(im.id) ?? '' })),
  };
  return product.buildSnapshot(pages, blocks, 'opinion', settings, usage);
}

// Identical round-0 auto-shots pre-pass as Phase 1.1 (card-recovery-v1.1.mjs)
export function runAutoShotsPrepass(product, heights, baseBlocks, settings, source) {
  const { shared } = product;
  let blocks = structuredClone(baseBlocks);
  let regularMeasures = 1;
  let current = layoutWithSource(product, heights, blocks, settings, source);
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
    const trial = layoutWithSource(product, heights, res.blocks, settings, source);
    if (shared.layoutScore(trial.report) < shared.layoutScore(current.report)) {
      blocks = res.blocks;
      current = trial;
      shotsInserted++;
    } else {
      regularMeasures++;
      current = layoutWithSource(product, heights, blocks, settings, source);
    }
  }
  return { blocks, snapshot: current, regularMeasures, shotsInserted };
}

export function applyBreakHints(baseBlocks, hintEntries) {
  const hintMap = hintEntries instanceof Map ? hintEntries : new Map(hintEntries);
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

export function verifyIntegrity(finalBlocks, finalSettings, startBlocks, defaults) {
  const strip = (bs) => bs.map(({ breakHint: _h, ...rest }) => rest);
  const contentOk = isDeepStrictEqual(strip(finalBlocks), strip(startBlocks));
  const settingsOk = isDeepStrictEqual(finalSettings, { ...defaults, fontSize: finalSettings.fontSize });
  return !(contentOk && settingsOk);
}

function fontDirection(snapshot) {
  const { report, pages } = snapshot;
  const spill =
    report.overflowPages.length ||
    report.exceedsPlatformLimit ||
    (!report.withinTarget && report.totalCards > 9) ||
    pages.some((p) => report.thinPages.includes(p.index) && p.blocks[0]?.kind !== 'h2');
  return spill ? -1 : 1;
}

function directionalFonts(currentFont, dir) {
  const sameDir = fonts
    .filter((f) => f !== currentFont && (f - currentFont) * dir > 0)
    .sort((a, b) => Math.abs(a - currentFont) - Math.abs(b - currentFont));
  const oppDir = fonts
    .filter((f) => f !== currentFont && (f - currentFont) * dir < 0)
    .sort((a, b) => Math.abs(a - currentFont) - Math.abs(b - currentFont));
  return { sameDir, oppDir };
}

/**
 * Generate principled structural hint configurations for Split-Group + Merge:
 * - Tier 1: Single interior h2 join (no p break)
 * - Tier 2: Compound (primary group-splitting p break x adjacent single h2 join)
 *   - Forward split-merge: p in chapter k + h_k join (shrinks h_k's atomic group so it fits on previous page)
 *   - Backward split-merge: p in chapter k + h_{k+1} join (splits tail of k to feed thin chapter k+1)
 * - Tier 3: Compound (primary p break x adjacent pair of interior h2 joins)
 * - Tier 4: Pure multi-h2 joins (2+ h2s, no p break)
 * - Tier 5: Compound (primary p break x remaining non-empty h2 masks)
 * - Tier 6: Compound (secondary p breaks x non-empty h2 masks)
 *
 * Within each tier, configs touching problematic chapters (thin/overflow in initialSnap) are ranked first.
 */
export function buildCompoundConfigs(startBlocks, initialSnap) {
  const chapters = [];
  let ch = -1;
  const blockChapter = new Map();
  for (let i = 0; i < startBlocks.length; i++) {
    const b = startBlocks[i];
    if (b.kind === 'h2') {
      ch++;
      chapters.push({ ch, h2Id: b.id, primaryP: null, otherPs: [] });
    }
    blockChapter.set(b.id, ch);
    // paginate.ts:78 only honors breakHint='break' on non-image blocks not immediately following h2/h3
    if (b.kind === 'p' && i > 1 && startBlocks[i - 1]?.kind !== 'h2' && startBlocks[i - 1]?.kind !== 'h3') {
      const cur = chapters[ch];
      if (cur) {
        if (!cur.primaryP) cur.primaryP = b.id;
        else cur.otherPs.push(b.id);
      }
    }
  }

  const badPages = new Set([...initialSnap.report.thinPages, ...initialSnap.report.overflowPages]);
  const badChapters = new Set();
  for (const p of initialSnap.pages) {
    if (!badPages.has(p.index)) continue;
    for (const b of p.blocks) {
      const c = blockChapter.get(b.id);
      if (c !== undefined && c >= 0) badChapters.add(c);
    }
  }
  const interiorH2s = chapters.slice(1).map((c) => ({ ch: c.ch, id: c.h2Id }));

  const configs = [];
  const seen = new Set();
  const add = (hintEntries, tier, prio, tag) => {
    const norm = [...hintEntries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const key = norm.map(([id, h]) => `${id}:${h}`).join(',');
    if (seen.has(key)) return;
    seen.add(key);
    configs.push({ hintEntries: norm, tier, prio, tag });
  };

  // Tier 1: Single interior h2 join
  for (const h of interiorH2s) {
    const touchesBad = badChapters.has(h.ch) || badChapters.has(h.ch - 1);
    add([[h.id, 'join']], 1, (touchesBad ? 0 : 10) + h.ch * 0.1, 'h2-join-single');
  }

  // Tier 2: Primary group-splitting p break x adjacent single h2 join
  for (const c of chapters) {
    if (!c.primaryP) continue;
    const adjH2s = interiorH2s.filter((h) => h.ch === c.ch || h.ch === c.ch + 1);
    for (const h of adjH2s) {
      const touchesBad = badChapters.has(c.ch) || badChapters.has(h.ch) || badChapters.has(h.ch - 1);
      const isForward = h.ch === c.ch;
      add(
        [
          [c.primaryP, 'break'],
          [h.id, 'join'],
        ],
        2,
        (touchesBad ? 0 : 20) + (isForward ? 0 : 2) + c.ch * 0.1,
        isForward ? 'split-merge-forward' : 'split-merge-backward',
      );
    }
  }

  // Tier 3: Primary p break x adjacent pair of interior h2 joins
  for (const c of chapters) {
    if (!c.primaryP) continue;
    for (let i = 0; i < interiorH2s.length; i++) {
      for (let j = i + 1; j < interiorH2s.length; j++) {
        const h1 = interiorH2s[i];
        const h2 = interiorH2s[j];
        const local = h1.ch === c.ch || h1.ch === c.ch + 1 || h2.ch === c.ch || h2.ch === c.ch + 1;
        const adjacentPair = h2.ch === h1.ch + 1;
        if (!local) continue;
        const touchesBad = badChapters.has(c.ch) || badChapters.has(h1.ch) || badChapters.has(h2.ch);
        add(
          [
            [c.primaryP, 'break'],
            [h1.id, 'join'],
            [h2.id, 'join'],
          ],
          adjacentPair ? 3 : 4,
          (touchesBad ? 0 : 20) + c.ch * 0.1 + h1.ch * 0.05,
          'split-merge-pair',
        );
      }
    }
  }

  // Tier 4-6: Pure multi h2 joins, remaining primary p break x h2 masks, secondary p breaks x h2 masks
  const maskLimit = 1 << Math.min(interiorH2s.length, 4);
  for (let mask = 1; mask < maskLimit; mask++) {
    const hs = [];
    for (let bit = 0; bit < interiorH2s.length && bit < 4; bit++) {
      if (mask & (1 << bit)) hs.push([interiorH2s[bit].id, 'join']);
    }
    if (hs.length >= 2) {
      add(hs, 4, hs.length, 'h2-join-multi');
    }
    for (const c of chapters) {
      if (c.primaryP) add([[c.primaryP, 'break'], ...hs], 5, hs.length + c.ch * 0.1, 'split-merge-general');
      for (const p of c.otherPs) add([[p, 'break'], ...hs], 6, hs.length + c.ch * 0.1, 'split-merge-secondary-p');
    }
  }

  configs.sort((a, b) => a.tier - b.tier || a.prio - b.prio);
  return configs;
}

/**
 * Run deterministic Split-Group + Merge compound operator under strict totalLayouts budget.
 * totalLayouts = regularMeasures + candidatePreviews (same accounting as Phase 1.1).
 */
export function runSplitMergeOperator(product, deck, heights, budget, opts = {}) {
  const { includeFontOnly = true, recordTrace = false, strategyName } = opts;
  const t0 = performance.now();
  const { shared } = product;
  const source = sourceForDeck(deck);
  const defaults = shared.defaultDeckSettings();
  const pre = runAutoShotsPrepass(product, heights, deck.blocks, defaults, source);
  const startBlocks = pre.blocks;
  const initialSnap = pre.snapshot;
  const initialDone = shared.isRevisionDone(initialSnap, startBlocks);

  let regularMeasures = pre.regularMeasures;
  let candidatePreviews = 0;
  let commitReMeasures = 0;
  let finalBlocks = startBlocks;
  let finalSettings = { ...defaults };
  let finalSnap = initialSnap;
  let winningConfig = null;
  let winningTag = null;
  const fontsMeasured = new Set([defaults.fontSize]);
  const trace = recordTrace
    ? [
        {
          step: 0,
          tag: 'initial',
          fontSize: defaults.fontSize,
          hints: {},
          score: Number(shared.layoutScore(initialSnap.report).toFixed(2)),
          done: initialDone,
          totalCards: initialSnap.report.totalCards,
          fills: initialSnap.report.fills,
          thinPages: initialSnap.report.thinPages,
          overflowPages: initialSnap.report.overflowPages,
        },
      ]
    : null;

  if (!initialDone) {
    // Reserve 1 layout for commit re-measure so totalLayouts NEVER exceeds budget
    const maxPreviews = Math.max(0, budget - regularMeasures - 1);
    const visited = new Set();
    const stateKey = (hintEntries, f) =>
      `${f}|${[...hintEntries]
        .map(([k, v]) => `${k}:${v}`)
        .sort()
        .join(',')}`;
    visited.add(stateKey([], defaults.fontSize));

    const tryCandidate = (hintEntries, fontSize, tag) => {
      if (candidatePreviews >= maxPreviews) return { exhausted: true };
      const key = stateKey(hintEntries, fontSize);
      if (visited.has(key)) return { skipped: true };
      visited.add(key);
      candidatePreviews++;
      fontsMeasured.add(fontSize);
      const blocks = applyBreakHints(startBlocks, hintEntries);
      const trialSettings = { ...defaults, fontSize };
      const trialSnap = layoutWithSource(product, heights, blocks, trialSettings, source);
      const done = shared.isRevisionDone(trialSnap, blocks);
      if (trace) {
        trace.push({
          step: candidatePreviews,
          tag,
          fontSize,
          hints: Object.fromEntries(hintEntries),
          score: Number(shared.layoutScore(trialSnap.report).toFixed(2)),
          done,
          totalCards: trialSnap.report.totalCards,
          fills: trialSnap.report.fills,
          thinPages: trialSnap.report.thinPages,
          overflowPages: trialSnap.report.overflowPages,
        });
      }
      if (done) {
        finalBlocks = blocks;
        finalSettings = trialSettings;
        regularMeasures++;
        commitReMeasures++;
        finalSnap = layoutWithSource(product, heights, finalBlocks, finalSettings, source);
        winningConfig = { fontSize, hints: Object.fromEntries(hintEntries) };
        winningTag = tag;
        return { solved: true, snap: trialSnap };
      }
      return { solved: false, snap: trialSnap };
    };

    let solved = false;

    // Step 0 (when general): pure font search first so font_only_solvable is always solved cheaply
    if (includeFontOnly && !solved) {
      const dir = fontDirection(initialSnap);
      const { sameDir, oppDir } = directionalFonts(defaults.fontSize, dir);
      const ordered = [];
      for (let i = 0; i < Math.max(sameDir.length, oppDir.length); i++) {
        if (i < sameDir.length) ordered.push(sameDir[i]);
        if (i < oppDir.length) ordered.push(oppDir[i]);
      }
      for (const f of ordered) {
        const res = tryCandidate([], f, 'font-only');
        if (res.solved) {
          solved = true;
          break;
        }
        if (res.exhausted) break;
      }
    }

    const configs = buildCompoundConfigs(startBlocks, initialSnap);

    // Pass 1: For each structural config, evaluate at 36px then directional fonts.
    // Because bin-packing is non-monotonic in font size (see font-recovery.ts), Tier 1 single-h2
    // configs interleave immediate ±2/±4 neighbors in both directions before moving to split-merge.
    const oppQueue = [];
    for (const cfg of configs) {
      if (solved || candidatePreviews >= maxPreviews) break;
      const res36 = tryCandidate(cfg.hintEntries, defaults.fontSize, cfg.tag);
      if (res36.solved) {
        solved = true;
        break;
      }
      if (res36.exhausted) break;
      const dir = res36.snap ? fontDirection(res36.snap) : fontDirection(initialSnap);
      const { sameDir, oppDir } = directionalFonts(defaults.fontSize, dir);
      if (cfg.tier === 1) {
        const primary = [];
        const remaining = [];
        const maxLen = Math.max(sameDir.length, oppDir.length);
        for (let i = 0; i < maxLen; i++) {
          if (i < sameDir.length) primary.push(sameDir[i]);
          if (i < oppDir.length) {
            if (i < 2) primary.push(oppDir[i]);
            else remaining.push(oppDir[i]);
          }
        }
        if (remaining.length) {
          oppQueue.push({
            cfg,
            oppDir: remaining,
            score36: res36.snap ? shared.layoutScore(res36.snap.report) : 999,
          });
        }
        for (const f of primary) {
          const r = tryCandidate(cfg.hintEntries, f, cfg.tag);
          if (r.solved) {
            solved = true;
            break;
          }
          if (r.exhausted) break;
        }
      } else {
        oppQueue.push({
          cfg,
          oppDir,
          score36: res36.snap ? shared.layoutScore(res36.snap.report) : 999,
        });
        for (const f of sameDir) {
          const r = tryCandidate(cfg.hintEntries, f, cfg.tag);
          if (r.solved) {
            solved = true;
            break;
          }
          if (r.exhausted) break;
        }
      }
    }

    // Pass 2: If budget remains, evaluate opposite-direction fonts ordered by best 36px score
    if (!solved && candidatePreviews < maxPreviews) {
      oppQueue.sort((a, b) => a.score36 - b.score36);
      for (const item of oppQueue) {
        if (solved || candidatePreviews >= maxPreviews) break;
        for (const f of item.oppDir) {
          const r = tryCandidate(item.cfg.hintEntries, f, `${item.cfg.tag}:opp`);
          if (r.solved) {
            solved = true;
            break;
          }
          if (r.exhausted) break;
        }
      }
    }
  }

  const totalLayouts = regularMeasures + candidatePreviews;
  assert.ok(totalLayouts <= Math.max(budget, pre.regularMeasures), `Budget ${budget} exceeded: ${totalLayouts}`);
  const finalDone = shared.isRevisionDone(finalSnap, finalBlocks);
  const damaged = verifyIntegrity(finalBlocks, finalSettings, startBlocks, defaults);

  return {
    strategy: strategyName ?? `${includeFontOnly ? 'SplitMerge' : 'SplitMergeOnly'}-B${budget}`,
    budget,
    initialDone,
    finalDone,
    fixed: !initialDone && finalDone,
    degraded: initialDone && !finalDone,
    damaged,
    initialScore: Number(shared.layoutScore(initialSnap.report).toFixed(2)),
    finalScore: Number(shared.layoutScore(finalSnap.report).toFixed(2)),
    finalFontSize: finalSettings.fontSize,
    finalHints: Object.fromEntries(finalBlocks.filter((b) => b.breakHint).map((b) => [b.id, b.breakHint])),
    winningTag,
    winningConfig,
    regularMeasures,
    commitReMeasures,
    candidatePreviews,
    totalLayouts,
    distinctFontMeasures: fontsMeasured.size,
    modelCalls: 0,
    elapsedMs: Number((performance.now() - t0).toFixed(3)),
    ...(trace ? { trace } : {}),
  };
}
