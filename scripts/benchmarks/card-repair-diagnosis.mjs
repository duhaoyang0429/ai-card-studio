// Audit recorded decisions against their original runner only. No API or response cache.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { decks, measureBlocks } from './card-repair-fixtures.mjs';
import { loadEntry } from './git-entry.mjs';
import { markFailedRetries } from './repair-metrics.mjs';
import { out } from './common.mjs';

const revision = 'fe24a52';
const shared = await loadEntry(revision, 'packages/shared/src/index.ts');
const { runAgent } = await loadEntry(revision, 'apps/web/src/agent/runner.ts', '', {
  '../api/endpoints': 'export const agentApi={}',
});
const { paginate } = await loadEntry(revision, 'apps/web/src/layout/paginate.ts');
const { buildSnapshot } = await loadEntry(revision, 'apps/web/src/layout/report.ts');
const { CONTENT_W } = shared;
const cases = decks(60);
const measurements = measureBlocks(cases, CONTENT_W);
const byId = new Map(cases.map((c) => [c.id, c.blocks]));
const example = 'xszzb/r8ad8v/jy18bn';
const audit = { revision, width: CONTENT_W, inputSha256: {}, groups: {} };
const rounded = (v) => Number(v.toFixed(2));

function inspect(blocks, settings) {
  const pages = paginate(blocks, measurements(blocks, settings.fontSize));
  const snapshot = buildSnapshot(pages, blocks, 'opinion', settings, { used: 0, unused: [] });
  const score = shared.layoutScore(snapshot.report);
  const hints = Object.fromEntries(blocks.filter((b) => b.breakHint).map((b) => [b.id, b.breakHint]));
  return { pages, snapshot, score, state: { fontSize: settings.fontSize, hints } };
}

async function replay(row, count) {
  let blocks = byId.get(row.id);
  let settings = shared.defaultDeckSettings();
  const cover = { title: 'Kitchen Q&A' };
  const source = { images: new Map(), imageUnits: new Map(), markdown: blocks.map((b) => b.text).join('\n') };
  const start = inspect(blocks, settings);
  let current = start, finalState;
  assert.equal(start.score, row.initialScore);
  assert.equal(shared.isRevisionDone(start.snapshot, blocks), row.initialDone);
  const observed = [];
  const ctx = {
    applyDraft() {},
    checkpoint: () => ({ blocks, settings, cover }),
    restore: (cp) => { ({ blocks, settings } = cp); },
    measure: async () => {
      current = inspect(blocks, settings);
      // The restricted benchmark issues a single tool per round. Exclude settle's restore.
      const last = observed.at(-1);
      if (last && !last.after) last.after = current;
      return current.snapshot;
    },
    applySettings: (patch) => { settings = { ...settings, ...patch }; },
    applyPatches: ({ patches }) => {
      const result = shared.applyPatches(blocks, patches, source);
      blocks = result.blocks;
      assert.deepEqual(result.skipped, row.steps[observed.length - 1].skipped);
      return result;
    },
    onState: (s) => { finalState = s; },
  };
  const api = {
    draft: async () => ({ blocks, cover, contentType: 'opinion', targetCards: 4 }),
    step: async () => {
      const step = row.steps[observed.length];
      assert.ok(step, 'Replay requested more decisions than recorded for ' + row.id);
      assert.deepEqual(current.state, step.state);
      observed.push({ before: current, after: step.tool === 'finish' ? current : undefined });
      const call = { id: 'r' + step.round, name: step.tool, args: step.args };
      if (step.invalid) call.parseError = 'Invalid action JSON or fields';
      return { message: { role: 'assistant', toolCalls: [call] } };
    },
  };
  await runAgent(ctx, { deckId: row.id, api });
  assert.equal(observed.length, row.steps.length);
  assert.equal(current.score, row.finalScore);
  assert.equal(shared.isRevisionDone(current.snapshot, blocks), row.done);
  assert.equal(finalState.phase, 'done');
  const checked = structuredClone(row.steps);
  assert.equal(markFailedRetries(checked), row.repeated);
  for (const [i, step] of row.steps.entries()) {
    const { before, after } = observed[i];
    const metric = finalState.telemetry.rounds[i];
    assert.equal(rounded(before.score), step.before);
    assert.equal(rounded(after.score), step.after);
    assert.equal(metric.scoreBefore, step.before);
    assert.equal(metric.scoreAfter, step.after);
    assert.equal(step.repeat, checked[i].repeat);
    assert.equal(step.consecutiveFailedRetry, checked[i].consecutiveFailedRetry);
    const record = (name) => count(name, row.id, step.round);
    if (step.repeat) record('strictStateRepeat');
    if (step.consecutiveFailedRetry) record('consecutiveFailedRetry');
    if (step.invalid) {
      record('invalid');
      if (step.finish === 'length') record('truncated');
    } else if (step.skipped.length) record('rejected');
    else if (step.tool === 'finish') record('finish');
    else {
      record('executed');
      const patch = step.args.patches?.[0];
      if (patch?.hint === 'join' && patch.blockId === blocks[0].id) record('noPredecessor');
      // Raw page assignments, overflow flags and unrounded fills, independent of metadata.
      if (isDeepStrictEqual(before.pages, after.pages)) {
        record('sameLayout');
        record(isDeepStrictEqual(before.state, after.state) ? 'sameSettingsAndHints' : 'metadataOnly');
        if (step.consecutiveFailedRetry) {
          record('consecutiveRetryUnchanged');
          const prior = observed[i - 1].before;
          if (isDeepStrictEqual(before.state, after.state)) record('retryAtCurrentValue');
          // Distinguish a changed setting that did nothing from a real change that regressed.
          if (!isDeepStrictEqual(prior.pages, before.pages)) record('retryAfterLayoutChange');
          else if (!isDeepStrictEqual(prior.state, before.state)) record('retryAfterMetadataOnly');
          else record('retryAfterIdenticalState');
        }
      } else {
        record(after.score < before.score ? 'changedImproved' : 'changedNoImprovement');
      }
    }
  }
  const { note } = finalState;
  const stop = row.initialDone ? 'initiallyDone' : row.done ? 'solved'
    : note.includes('连续 2 轮') ? 'stale'
    : note.includes('模型判断') ? 'finishedByModel'
    : note.includes('迭代上限') ? 'roundLimit' : undefined;
  assert.ok(stop, note);
  count(stop, row.id);
  if (!row.done && row.steps.length < shared.MAX_AGENT_ROUNDS) count('stoppedEarlyUnresolved', row.id);
  if (finalState.telemetry.rolledBackToBest) count('rolledBack', row.id);
  if (row.id === example) {
    const summarize = ({ state, pages, snapshot, score }) => ({
      ...state, pages: pages.map((p) => p.blockIds), fills: snapshot.report.fills, score: rounded(score),
      done: shared.isRevisionDone(snapshot, byId.get(row.id)),
    });
    const trace = {
      id: example, initial: summarize(start),
      steps: row.steps.map((s, i) => ({ action: s.action, result: summarize(observed[i].after) })),
      stop,
      independentFontProbe: summarize(inspect(byId.get(example), { ...shared.defaultDeckSettings(), fontSize: 34 })),
    };
    if (audit.example) assert.deepEqual(trace, audit.example);
    else audit.example = trace;
  }
}

for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
  const file = 'card-repair-deepseek-' + model + '-full.json';
  const raw = readFileSync(out + file, 'utf8');
  audit.inputSha256[file] = createHash('sha256').update(raw).digest('hex');
  const original = JSON.parse(raw);
  assert.equal(original.revision, revision);
  assert.equal(original.budget.rounds, shared.MAX_AGENT_ROUNDS);
  for (const arm of ['snapshot', 'ledger']) {
    const rows = original.rows.filter((r) => r.arm === arm);
    assert.equal(rows.length, cases.length);
    assert.deepEqual(new Set(rows.map((r) => r.id)), new Set(byId.keys()));
    const decisions = rows.reduce((n, r) => n + r.steps.length, 0);
    const initialFailures = rows.filter((r) => !r.initialDone).length;
    const afterFirst = rows.reduce((n, r) => n + Math.max(0, r.steps.length - 1), 0);
    const counts = {
      invalid: 0, truncated: 0, rejected: 0, finish: 0, executed: 0, noPredecessor: 0,
      sameLayout: 0, sameSettingsAndHints: 0, metadataOnly: 0, changedNoImprovement: 0, changedImproved: 0,
      strictStateRepeat: 0, consecutiveFailedRetry: 0, consecutiveRetryUnchanged: 0,
      retryAtCurrentValue: 0, retryAfterLayoutChange: 0, retryAfterMetadataOnly: 0, retryAfterIdenticalState: 0,
      initiallyDone: 0, solved: 0, stale: 0, finishedByModel: 0, roundLimit: 0, stoppedEarlyUnresolved: 0, rolledBack: 0,
    };
    const examples = {};
    for (const row of rows) {
      await replay(row, (name, id, round) => {
        counts[name]++;
        examples[name] ??= round ? { id, round } : { id };
      });
    }
    const c = counts;
    assert.equal(c.invalid + c.rejected + c.finish + c.executed, decisions);
    assert.equal(c.sameLayout + c.changedNoImprovement + c.changedImproved, c.executed);
    assert.equal(c.sameSettingsAndHints + c.metadataOnly, c.sameLayout);
    assert.equal(c.retryAfterLayoutChange + c.retryAfterMetadataOnly + c.retryAfterIdenticalState,
      c.consecutiveRetryUnchanged);
    assert.equal(c.stale + c.solved + c.finishedByModel + c.roundLimit, initialFailures);
    assert.equal(c.consecutiveFailedRetry, original.summary[arm].consecutiveFailedRetries);
    assert.equal(c.strictStateRepeat, original.summary[arm].repeated);
    const key = model + '/' + arm;
    audit.groups[key] = { cases: rows.length, initialFailures, decisions, afterFirst, counts, examples };
    console.log(key, decisions, afterFirst, counts);
  }
}
mkdirSync(out + 'card-recovery', { recursive: true });
writeFileSync(out + 'card-recovery/diagnosis.json', JSON.stringify(audit, null, 2) + '\n');
