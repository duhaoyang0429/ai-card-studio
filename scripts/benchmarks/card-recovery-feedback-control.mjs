// Single-variable feedback control harness (Control: feedbackMode='none' vs Treatment: feedbackMode='specific-only').
// Holds Round 1 prompt, blocking policy, stopping rules, and budget 100% constant; C is OFF; alternative suggestions OFF.
// Offline stub verification is the default. Paid online execution requires CARD_RECOVERY_PAID=yes and is NOT run here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isDeepStrictEqual } from 'node:util';
import { decks as shpDecks, fonts, measureBlocks } from './card-repair-fixtures.mjs';
import { loadProduct } from './card-recovery-source.mjs';
import { liveDecider } from './card-recovery-live.mjs';
import { out, sum } from './common.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');

function asTool(action, round) {
  const id = 'r' + round;
  if (action?.op === 'font' && fonts.includes(action.size)) {
    return { id, name: 'adjust_settings', args: { fontSize: action.size } };
  }
  if (action?.op === 'setBreak' && ['join', 'break', 'auto'].includes(action.hint)) {
    return {
      id,
      name: 'revise_blocks',
      args: { patches: [{ op: action.op, blockId: action.blockId, hint: action.hint === 'auto' ? null : action.hint }] },
    };
  }
  if (action?.op === 'finish') return { id, name: 'finish', args: {} };
  return { id, name: 'revise_blocks', args: {}, parseError: 'Invalid action JSON or fields' };
}

function layout(product, heights, blocks, settings) {
  const pages = product.paginate(blocks, heights(blocks, settings.fontSize));
  return product.buildSnapshot(pages, blocks, 'opinion', settings, { used: 0, unused: [] });
}

/**
 * Inspect exact message-level diff between Control ('none') and Treatment ('specific-only')
 * when both receive identical round-1 actions from the exact same initial deck.
 */
export function verifySingleVariableDiff(ctrlMessages, treatMessages) {
  assert.equal(ctrlMessages.length, treatMessages.length, 'Message array length mismatch');
  assert.ok(ctrlMessages.length >= 2, 'Expected at least 2 messages');

  // All messages before the latest user message (anchor + history ledger) must be 100% byte-identical
  for (let i = 0; i < ctrlMessages.length - 1; i++) {
    assert.deepEqual(ctrlMessages[i], treatMessages[i], `Non-latest message ${i} drifted`);
  }

  const ctrlLast = String(ctrlMessages.at(-1).content ?? '');
  const treatLast = String(treatMessages.at(-1).content ?? '');
  assert.ok(!ctrlLast.includes('当前统一字号'), 'Control leaked round-1 font/first-block hint');
  assert.ok(!treatLast.includes('当前统一字号'), 'Treatment leaked round-1 font/first-block hint');
  assert.ok(!ctrlLast.includes('可检查 index='), 'Control leaked alternative suggestion');
  assert.ok(!treatLast.includes('可检查 index='), 'Treatment leaked alternative suggestion');
  assert.ok(!ctrlLast.includes('近期操作：'), 'Control leaked specific failure feedback');

  if (ctrlLast === treatLast) {
    return { identical: true, feedbackLine: null };
  }

  const marker = '\n近期操作：';
  const idx = treatLast.indexOf(marker);
  assert.ok(idx >= 0, 'Treatment differs in something other than the single feedback line');
  const lineEnd = treatLast.indexOf('\n', idx + 1);
  const feedbackLine = lineEnd >= 0 ? treatLast.slice(idx + 1, lineEnd) : treatLast.slice(idx + 1);
  const stripped =
    lineEnd >= 0 ? treatLast.slice(0, idx) + treatLast.slice(lineEnd) : treatLast.slice(0, idx);
  assert.equal(stripped, ctrlLast, 'Treatment differed outside the single specific feedback line!');
  return { identical: false, feedbackLine };
}

export async function runFeedbackControlArm(product, heights, deck, armName, feedbackMode, decider) {
  const { shared, runAgent } = product;
  const original = structuredClone(deck.blocks);
  const source = { images: new Map(), imageUnits: new Map(), markdown: original.map((b) => b.text).join('\n') };
  const defaults = shared.defaultDeckSettings();
  const cover = { title: 'Kitchen Q&A' };
  let cp = { blocks: structuredClone(original), settings: { ...defaults }, cover };
  let current = layout(product, heights, cp.blocks, cp.settings);
  let measurements = 0;
  let restored = false;
  const requests = [];
  const steps = [];

  const stateObj = () => ({
    fontSize: cp.settings.fontSize,
    hints: Object.fromEntries(cp.blocks.filter((b) => b.breakHint).map((b) => [b.id, b.breakHint])),
  });
  const scoreOf = (snap) => Number(shared.layoutScore(snap.report).toFixed(2));

  const ctx = {
    applyDraft() {},
    checkpoint: () => structuredClone(cp),
    restore: (next) => {
      cp = structuredClone(next);
      restored = true;
    },
    applySettings: (patch) => {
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
      measurements++;
      current = layout(product, heights, cp.blocks, cp.settings);
      return current;
    },
    onState: () => {},
  };

  const initialDone = shared.isRevisionDone(current, cp.blocks);
  const initialScore = scoreOf(current);

  await runAgent(ctx, {
    deckId: deck.id,
    feedbackMode,
    // C strictly disabled in this single-variable feedback control experiment
    previewFont: undefined,
    api: {
      draft: async () => ({ blocks: cp.blocks, cover, contentType: 'opinion', targetCards: 4 }),
      step: async (_deckId, messages) => {
        const round = steps.length + 1;
        const beforeScore = scoreOf(current);
        const promptCopy = structuredClone(messages);
        const st = stateObj();
        const promptHash = sha(JSON.stringify({ messages: promptCopy, state: st }));
        requests.push({ round, promptHash, messages: promptCopy, state: st });
        const decision = await decider(promptCopy, st, { round, deckId: deck.id, armName, snapshot: current });
        const tool = asTool(decision.action, round);
        steps.push({
          round,
          action: decision.action,
          beforeScore,
          afterScore: beforeScore,
          status: 'pending',
          executed: false,
          reason: undefined,
          cached: Boolean(decision.cached),
          usage: decision.usage ?? null,
        });
        return { message: { role: 'assistant', toolCalls: [tool] } };
      },
    },
    onDecision: ({ status, reason }) => {
      const s = steps.at(-1);
      s.status = status;
      s.executed = status === 'executed';
      s.reason = reason;
      s.afterScore = scoreOf(current);
    },
  });

  const finalSnap = layout(product, heights, cp.blocks, cp.settings);
  const finalDone = shared.isRevisionDone(finalSnap, cp.blocks);

  // Separately count repeatedProposals (model proposed same failed action consecutively)
  // vs executedRepeats (both consecutive failed actions were actually executed).
  let prevFailed = null;
  let repeatedProposals = 0;
  let executedRepeats = 0;
  for (const s of steps) {
    const failed = s.action && s.action.op !== 'finish' && (s.status !== 'executed' || s.afterScore >= s.beforeScore);
    if (failed && prevFailed && isDeepStrictEqual(prevFailed.action, s.action)) {
      repeatedProposals++;
      if (s.executed && prevFailed.executed) executedRepeats++;
    }
    prevFailed = failed ? s : null;
  }

  return {
    arm: armName,
    feedbackMode,
    initialDone,
    finalDone,
    fixed: !initialDone && finalDone,
    initialScore,
    finalScore: scoreOf(finalSnap),
    measurements,
    restored,
    proposed: steps.length,
    blocked: steps.filter((s) => s.status === 'blocked').length,
    executed: steps.filter((s) => s.executed).length,
    repeatedProposals,
    executedRepeats,
    requests,
    steps,
  };
}

// Local deterministic stubs for offline verification ONLY (zero paid calls)
function makeFixedRepeatStub(tapeByDeck) {
  return async (_messages, _state, { round, deckId }) => {
    const tape = tapeByDeck.get(deckId);
    const action = tape?.[round - 1] ?? { op: 'setBreak', blockId: 'h0', hint: 'join' };
    return { action, cached: false };
  };
}

function makeFeedbackResponsiveStub(tapeByDeck) {
  return async (messages, state, { round, deckId }) => {
    const tape = tapeByDeck.get(deckId);
    if (round === 1) {
      return { action: tape?.[0] ?? { op: 'setBreak', blockId: 'h0', hint: 'join' }, cached: false };
    }
    const lastContent = String(messages.at(-1)?.content ?? '');
    // Only switches strategy when explicit specific failure feedback is present in the prompt
    if (lastContent.includes('近期操作：')) {
      const nextFont = state.fontSize > 30 ? state.fontSize - 2 : 38;
      return { action: { op: 'font', size: nextFont }, cached: false };
    }
    return { action: tape?.[round - 1] ?? tape?.[0] ?? { op: 'setBreak', blockId: 'h0', hint: 'join' }, cached: false };
  };
}

export async function runOfflineStubCheck(limit = 10) {
  const product = await loadProduct('B');
  const tasks = shpDecks(limit);
  const heights = measureBlocks(tasks, product.shared.CONTENT_W);
  const flashFull = JSON.parse(readFileSync(out + 'card-repair-deepseek-deepseek-flash-full.json', 'utf8'));
  const tapeByDeck = new Map(
    flashFull.rows.filter((r) => r.arm === 'ledger').map((r) => [r.id, r.steps.map((s) => s.action)]),
  );

  const report = {
    verifiedAt: new Date().toISOString(),
    onlineEffectTested: false,
    paidCalls: 0,
    limit,
    design: {
      controlArm: 'feedbackMode=none (blocking ON, C OFF, no round-1 extra hint, no alternative suggestion)',
      treatmentArm: 'feedbackMode=specific-only (blocking ON, C OFF, no round-1 extra hint, no alternative suggestion)',
      singleSwitchedVariable: 'Appending only the specific failed-action feedback line (`近期操作：...`) on Round 2+',
    },
    stubs: {},
  };

  for (const [stubName, decider] of [
    ['fixed_repeat_stub', makeFixedRepeatStub(tapeByDeck)],
    ['feedback_responsive_stub', makeFeedbackResponsiveStub(tapeByDeck)],
  ]) {
    const pairResults = [];
    let round1IdenticalCount = 0;
    let round2SingleVarDiffCount = 0;
    const sampleDiffs = [];

    for (const deck of tasks) {
      const ctrl = await runFeedbackControlArm(product, heights, deck, 'control', 'none', decider);
      const treat = await runFeedbackControlArm(product, heights, deck, 'treatment', 'specific-only', decider);
      assert.equal(ctrl.initialDone, treat.initialDone);

      if (!ctrl.initialDone) {
        // Verify Round 1 request is 100% byte-identical
        assert.equal(ctrl.requests[0].promptHash, treat.requests[0].promptHash, `Round 1 prompt mismatch on ${deck.id}`);
        verifySingleVariableDiff(ctrl.requests[0].messages, treat.requests[0].messages);
        round1IdenticalCount++;

        // Verify Round 2 (same real failed Round 1 state) differs ONLY by the single specific feedback line
        if (ctrl.requests[1] && treat.requests[1]) {
          assert.deepEqual(ctrl.requests[1].state, treat.requests[1].state, `Round 2 state diverged on ${deck.id}`);
          const diff = verifySingleVariableDiff(ctrl.requests[1].messages, treat.requests[1].messages);
          assert.equal(diff.identical, false, `Expected Round 2 feedback diff on ${deck.id}`);
          round2SingleVarDiffCount++;
          if (sampleDiffs.length < 3) {
            sampleDiffs.push({
              deckId: deck.id,
              round1HashEqual: true,
              round2State: ctrl.requests[1].state,
              addedFeedbackLine: diff.feedbackLine,
            });
          }
        }
      }
      pairResults.push({ id: deck.id, ctrl, treat });
    }

    const summarize = (key) => {
      const arr = pairResults.map((p) => p[key]);
      const failed = arr.filter((x) => !x.initialDone);
      return {
        arm: key,
        decks: arr.length,
        initiallyFailed: failed.length,
        fixed: failed.filter((x) => x.fixed).length,
        proposed: sum(arr.map((x) => x.proposed)),
        blocked: sum(arr.map((x) => x.blocked)),
        executed: sum(arr.map((x) => x.executed)),
        repeatedProposals: sum(arr.map((x) => x.repeatedProposals)),
        executedRepeats: sum(arr.map((x) => x.executedRepeats)),
        measurements: sum(arr.map((x) => x.measurements)),
      };
    };

    report.stubs[stubName] = {
      round1IdenticalVerified: round1IdenticalCount,
      round2SingleVarDiffVerified: round2SingleVarDiffCount,
      sampleDiffs,
      summary: [summarize('ctrl'), summarize('treat')],
    };
  }

  return report;
}

if (import.meta.url === new URL('file:///' + process.argv[1].replaceAll('\\', '/')).href) {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string', default: '10' },
      live: { type: 'string' },
      'max-calls': { type: 'string', default: '90' },
    },
  });
  const limit = Number(values.limit);
  if (values.live) {
    // Guarded live path for future authorized run; never runs without CARD_RECOVERY_PAID=yes
    const decider = liveDecider({ model: values.live, maxCalls: Number(values['max-calls']) });
    const product = await loadProduct('B');
    const tasks = shpDecks(limit);
    const heights = measureBlocks(tasks, product.shared.CONTENT_W);
    const rows = [];
    for (const deck of tasks) {
      const ctrl = await runFeedbackControlArm(product, heights, deck, 'control', 'none', (m, s) => decider(m, s));
      const treat = await runFeedbackControlArm(product, heights, deck, 'treatment', 'specific-only', (m, s) => decider(m, s));
      rows.push({ id: deck.id, ctrl, treat });
    }
    const outDir = out + 'card-recovery-v1.1/';
    mkdirSync(outDir, { recursive: true });
    writeFileSync(outDir + `feedback-control-live-${values.live}-limit${limit}.json`, JSON.stringify(rows, null, 2) + '\n');
  } else {
    const outDir = out + 'card-recovery-v1.1/';
    mkdirSync(outDir, { recursive: true });
    const report = await runOfflineStubCheck(limit);
    const outPath = outDir + 'feedback-control-stub.json';
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log('Saved single-variable feedback stub verification ->', outPath);
    for (const [name, data] of Object.entries(report.stubs)) {
      console.log(`\n=== ${name} (R1 identical=${data.round1IdenticalVerified}, R2 single-var diff=${data.round2SingleVarDiffVerified}) ===`);
      console.table(data.summary);
    }
  }
}
