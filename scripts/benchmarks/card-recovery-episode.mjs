import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { fonts } from './card-repair-fixtures.mjs';

function asTool(action, round) {
  const id = 'r' + round;
  if (action?.op === 'font' && fonts.includes(action.size))
    return { id, name: 'adjust_settings', args: { fontSize: action.size } };
  if (action?.op === 'setBreak' && ['join', 'break', 'auto'].includes(action.hint))
    return { id, name: 'revise_blocks', args: { patches: [
      { op: action.op, blockId: action.blockId, hint: action.hint === 'auto' ? null : action.hint },
    ] } };
  if (action?.op === 'finish') return { id, name: 'finish', args: {} };
  return { id, name: 'revise_blocks', args: {}, parseError: 'Invalid action JSON or fields' };
}

// Stateless control on both splits. It sees the current report but no memory,
// future decisions or reference labels. A/B/C can each stop independently.
function rule(snapshot, fontSize) {
  const r = snapshot.report;
  if (r.overflowPages.length && fontSize > 30) return { op: 'font', size: fontSize - 2 };
  const heading = snapshot.pages.find(p => r.thinPages.includes(p.index) && p.blocks[0]?.kind === 'h2');
  if (heading) return { op: 'setBreak', blockId: heading.blocks[0].id, hint: 'join' };
  if (r.thinPages.length && fontSize < 46) return { op: 'font', size: fontSize + 2 };
  return { op: 'finish' };
}

export function layout(product, heights, blocks, settings) {
  const pages = product.paginate(blocks, heights(blocks, settings.fontSize));
  return product.buildSnapshot(pages, blocks, 'opinion', settings, { used: 0, unused: [] });
}

export async function episode(product, heights, deck, arm, { tape, live } = {}) {
  const { shared, runAgent } = product;
  const original = structuredClone(deck.blocks);
  const source = { images: new Map(), imageUnits: new Map(), markdown: original.map(b => b.text).join('\n') };
  const defaults = shared.defaultDeckSettings();
  const cover = { title: 'Kitchen Q&A' };
  let cp = { blocks: structuredClone(original), settings: { ...defaults }, cover };
  const states = [], steps = [], probes = [];
  let current, finalState, measurements = 0, searchMs = 0, restored, commits = 0;
  const state = ({ blocks, settings }) => ({
    fontSize: settings.fontSize,
    hints: Object.fromEntries(blocks.filter(b => b.breakHint).map(b => [b.id, b.breakHint])),
  });
  const score = s => Number(shared.layoutScore(s.report).toFixed(2));
  function describe(checkpoint, snapshot) {
    const value = {
      ...state(checkpoint), score: score(snapshot), fills: snapshot.report.fills,
      overflow: snapshot.report.overflowPages, thin: snapshot.report.thinPages,
      // With immutable order, page ends identify the full partition.
      ends: snapshot.pages.map(p => p.blocks.at(-1).id),
      done: shared.isRevisionDone(snapshot, checkpoint.blocks),
    };
    const index = states.findIndex(s => isDeepStrictEqual(s, value));
    return index >= 0 ? index : states.push(value) - 1;
  }
  let pending = false;
  const ctx = {
    applyDraft() {},
    checkpoint: () => cp,
    restore: next => { cp = next; restored = true; },
    applySettings: patch => {
      if (probes.length) commits++;
      else steps.at(-1).executed = true;
      cp = { ...cp, settings: shared.clampSettings({ ...cp.settings, ...patch }) };
    },
    applyPatches: ({ patches }) => {
      steps.at(-1).executed = true;
      const result = shared.applyPatches(cp.blocks, patches, source);
      cp = { ...cp, blocks: result.blocks };
      if (result.skipped.length) steps.at(-1).rejected = true;
      return result;
    },
    measure: async () => {
      measurements++;
      current = layout(product, heights, cp.blocks, cp.settings);
      if (pending) {
        steps.at(-1).after = describe(cp, current);
        pending = false;
      }
      return current;
    },
    onState: s => { finalState = s; },
  };
  const api = {
    draft: async () => ({ blocks: cp.blocks, cover, contentType: 'opinion', targetCards: 4 }),
    step: async (_, messages) => {
      const round = steps.length + 1;
      const before = describe(cp, current);
      const response = live ? await live(messages, state(cp)) : undefined;
      if (tape) assert.ok(round <= tape.length, 'Decision tape exhausted');
      const action = live ? response.action : tape ? tape[round - 1] : rule(current, cp.settings.fontSize);
      const selected = asTool(action, round);
      const step = { action, before, after: before, executed: selected.name === 'finish' };
      if (live) Object.assign(step, response);
      if (selected.parseError) step.invalid = true;
      steps.push(step);
      pending = selected.name !== 'finish';
      return { message: { role: 'assistant', toolCalls: [selected] } };
    },
  };
  const initial = describe(cp, layout(product, heights, cp.blocks, cp.settings));
  const start = performance.now();
  await runAgent(ctx, {
    deckId: deck.id, api,
    onDecision: ({ status, reason }) => {
      pending = false;
      const step = steps.at(-1);
      assert.equal(status === 'executed', step.executed);
      if (reason) step.reason = reason;
    },
    // The capability never mutates the editor, even when a probe fails.
    previewFont: arm !== 'C' ? undefined : async (base, fontSize) => {
      const t0 = performance.now();
      assert.ok(fonts.includes(fontSize));
      const candidate = { ...base, settings: { ...base.settings, fontSize } };
      const snapshot = layout(product, heights, candidate.blocks, candidate.settings);
      searchMs += performance.now() - t0;
      probes.push(describe(candidate, snapshot));
      return snapshot;
    },
  });
  const elapsedMs = performance.now() - start;
  const final = describe(cp, layout(product, heights, cp.blocks, cp.settings));
  assert.equal(finalState.phase, 'done');
  assert.equal(steps.length, finalState.telemetry.rounds.length);
  assert.equal(final, describe(cp, current));
  assert.deepEqual(finalState.report, current.report);
  assert.ok(probes.length <= 4 && commits <= 1);
  let previousFailed, repeats = 0, repeatedProposals = 0;
  for (const [i, step] of steps.entries()) {
    const metric = finalState.telemetry.rounds[i];
    assert.equal(states[step.before].score, metric.scoreBefore);
    assert.equal(states[step.after].score, metric.scoreAfter);
    step.status = step.invalid ? 'invalid' : step.executed ? 'executed' : 'blocked';
    const failed = step.action && step.action.op !== 'finish' &&
      (step.rejected || states[step.after].score >= states[step.before].score);
    if (failed && isDeepStrictEqual(previousFailed?.action, step.action)) {
      repeatedProposals++;
      if (step.executed && previousFailed.executed) repeats++;
    }
    previousFailed = failed ? step : undefined;
  }
  const content = blocks => blocks.map(({ breakHint, ...b }) => b);
  const damaged = !isDeepStrictEqual(content(cp.blocks), original) ||
    !isDeepStrictEqual(cp.settings, { ...defaults, fontSize: cp.settings.fontSize }) ||
    !isDeepStrictEqual(cp.cover, { title: 'Kitchen Q&A' });
  return {
    arm, states, initial, steps, restored: !!restored, probes, commits, final,
    stop: finalState.note, damaged, measurements, repeats, repeatedProposals,
    blockLookups: (measurements + probes.length) * original.length, elapsedMs, searchMs,
  };
}
