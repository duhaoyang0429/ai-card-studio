// Offline by default. Run from the repository root. No .env or model cache on the offline path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { decks, fonts, measureBlocks } from './card-repair-fixtures.mjs';
import { loadProduct } from './card-recovery-source.mjs';
import { episode, layout } from './card-recovery-episode.mjs';
import { liveDecider } from './card-recovery-live.mjs';
import { out, sum } from './common.mjs';

const { values } = parseArgs({ options: {
  suite: { type: 'string', default: 'dev' }, limit: { type: 'string' }, freeze: { type: 'boolean' },
  live: { type: 'string' }, 'max-calls': { type: 'string' },
} });
const { suite, live: model } = values;
assert.ok(['dev', 'holdout'].includes(suite));
const limit = Number(values.limit ?? (suite === 'dev' ? 60 : 33));
assert.ok(Number.isSafeInteger(limit) && limit > 0 && limit <= (suite === 'dev' ? 60 : 33));
const live = model === undefined ? null : liveDecider({ model, maxCalls: Number(values['max-calls']) });
const dir = out + 'card-recovery/';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const sha = data => createHash('sha256').update(data).digest('hex');
const codeHash = path => sha(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));
const A = await loadProduct('A'), B = await loadProduct('B');
const runner = 'apps/web/src/agent/runner.ts';
assert.notEqual(A.files[runner], B.files[runner], 'Accidentally loaded the same runner');
for (const path of Object.keys(A.files)) {
  if (path.startsWith('packages/shared/') || path.startsWith('apps/web/src/layout/') ||
      path.startsWith('apps/web/src/render/')) assert.equal(B.files[path], A.files[path], path);
}
const sources = read(out + 'sources.json');
const inputs = ['askbaking.json', 'askculinary.json'];
for (const name of inputs) assert.equal(sha(readFileSync(out + 'data/' + name)), sources[name].sha256);
const policy = {
  seed: 42, dev: [0, 60], holdout: [60, 93], postsPerDeck: 3,
  input: inputs.map(name => sources[name].sha256), width: A.shared.CONTENT_W,
  tapes: ['flash', 'v4-pro'].map(m => codeHash(out + 'card-repair-deepseek-deepseek-' + m + '-full.json')),
  budget: { rounds: 5, actionsPerRound: 1, maxOutputTokens: 128, maxPromptBytes: 32768,
    fonts, hints: ['join', 'break', 'auto'], maxPreviewsC: 4, maxCommitC: 1 },
  primary: 'isRevisionDone on initially failing decks',
  repeat: 'consecutive equally parameterized failed actions, both executed',
  reference: '9 fonts x 4 interior heading masks, evaluation only',
  base: read(dir + 'baseline.json').base, A: A.files, BC: B.files,
  editorAdapterOutsideReplay: codeHash('apps/web/src/agent/useAgent.ts'),
  harness: Object.fromEntries(['card-recovery','card-recovery-episode','card-recovery-source',
    'card-recovery-live','card-repair-fixtures','git-entry','common']
    .map(name => [name, codeHash('scripts/benchmarks/' + name + '.mjs')])),
};
assert.equal(A.shared.MAX_AGENT_ROUNDS, policy.budget.rounds);
const freeze = dir + 'policy.json';
if (values.freeze) {
  assert.ok(suite === 'dev' && !values.limit && !live);
  if (!existsSync(freeze)) writeFileSync(freeze, JSON.stringify(policy, null, 2) + '\n', { flag: 'wx' });
}
if (suite === 'holdout' || values.freeze) assert.deepEqual(policy, read(freeze), 'Policy or scorer changed');
const dev = decks(60);
const cases = suite === 'dev' ? dev.slice(0, limit) : decks(limit, 60);
const ids = rows => rows.flatMap(c => c.id.split('/'));
assert.equal(cases.length, limit);
const allPosts = ids(suite === 'dev' ? dev : [...dev, ...cases]);
assert.equal(new Set(allPosts).size, allPosts.length);
const t0 = performance.now();
const heights = measureBlocks(cases, policy.width);
const premeasureMs = performance.now() - t0;
const modes = live ? [model] : suite === 'dev' ? ['flash', 'v4-pro', 'rule'] : ['rule'];
const rows = [], summary = {};
const fixed = r => !r.states[r.initial].done && r.states[r.final].done;
const ms = n => Number(n.toFixed(3));

function summarize(group) {
  const steps = group.flatMap(r => r.steps);
  const failed = group.filter(r => !r.states[r.initial].done);
  const known = failed.filter(r => r.feasible);
  const count = key => sum(group.map(r => Number(r[key])));
  const previews = sum(group.map(r => r.probes.length));
  return {
    cases: group.length, initiallyFailed: failed.length, fixed: failed.filter(fixed).length,
    known: known.length, knownFixed: known.filter(fixed).length,
    damaged: count('damaged'), degraded: group.filter(r => r.states[r.initial].done && !r.states[r.final].done).length,
    proposed: steps.length, blocked: steps.filter(s => s.status === 'blocked').length,
    invalid: steps.filter(s => s.invalid).length, executed: steps.filter(s => s.executed).length,
    repeatedProposals: count('repeatedProposals'), executedRepeats: count('repeats'), rollbacks: count('restored'),
    modelCalls: live ? steps.length : 0, newRequests: live ? steps.filter(s => !s.cached).length : 0,
    tokens: live ? { input: sum(steps.map(s => s.usage.prompt_tokens)),
      output: sum(steps.map(s => s.usage.completion_tokens)) } : null,
    measures: count('measurements'), previews, commits: count('commits'), totalLayouts: count('measurements') + previews,
    blockLookups: count('blockLookups'), previewLayoutMs: ms(count('searchMs')), elapsedMs: ms(count('elapsedMs')),
  };
}

for (const mode of modes) {
  // Extract only fixed action proposals. No response text, reported outcomes or oracle data enter runAgent.
  const recorded = !live && mode !== 'rule'
    ? read(out + 'card-repair-deepseek-deepseek-' + mode + '-full.json').rows.filter(r => r.arm === 'ledger')
    : null;
  for (const [i, c] of cases.entries()) {
    const old = recorded?.find(r => r.id === c.id);
    if (recorded) assert.ok(old);
    const tape = old?.steps.map(s => s.action);
    const pair = {};
    // Rotate order to avoid always charging the same arm for a cold start.
    for (const arm of ['ABC', 'BCA', 'CAB'][i % 3]) {
      pair[arm] = await episode(arm === 'A' ? A : B, heights, c, arm, { tape, live });
    }
    const { A: a, B: b, C: trial } = pair;
    assert.deepEqual(a.states[a.initial], b.states[b.initial]);
    assert.deepEqual(b.states[b.initial], trial.states[trial.initial]);
    assert.deepEqual(b.steps.map(s => [s.action, s.status, b.states[s.after]]),
      trial.steps.map(s => [s.action, s.status, trial.states[s.after]]));
    if (old) {
      assert.equal(a.steps.length, old.steps.length);
      assert.equal(a.states[a.final].score, Number(old.finalScore.toFixed(2)));
      for (const [j, s] of a.steps.entries()) {
        const { fontSize, hints, score } = a.states[s.before];
        assert.deepEqual({ fontSize, hints }, old.steps[j].state);
        assert.equal(score, old.steps[j].before);
        assert.equal(a.states[s.after].score, old.steps[j].after);
      }
    }
    rows.push({ mode, id: c.id, runs: [a, b, trial] });
  }
}

// Independent reference *after* all decision loops, unavailable to policy code.
const ref = new Map();
for (const c of cases) {
  let feasible = false;
  for (const fontSize of fonts) for (let mask = 0; mask < 4; mask++) {
    const blocks = c.blocks.map(b => (b.id === 'h1' && (mask & 1)) || (b.id === 'h2' && (mask & 2))
      ? { ...b, breakHint: 'join' } : b);
    const snapshot = layout(A, heights, blocks, { ...A.shared.defaultDeckSettings(), fontSize });
    if (A.shared.isRevisionDone(snapshot, blocks)) feasible = true;
  }
  ref.set(c.id, feasible);
}
for (const row of rows) {
  row.feasible = ref.get(row.id);
  for (const run of row.runs) {
    run.searchMs = ms(run.searchMs);
    run.elapsedMs = ms(run.elapsedMs);
  }
}
for (const mode of modes) {
  const group = rows.filter(row => row.mode === mode);
  summary[mode] = group[0].runs.map(({ arm }, index) => ({
    arm, ...summarize(group.map(row => ({ ...row.runs[index], feasible: row.feasible }))),
  }));
}
if (suite === 'dev' && !live && !values.limit) {
  const [a, b] = rows.find(r => r.mode === 'flash' && r.id === 'xszzb/r8ad8v/jy18bn').runs;
  assert.ok(a.steps.every(s => s.executed) && b.steps.every(s => s.status === 'blocked'));
  assert.equal(a.measurements, 3);
  assert.equal(b.measurements, 1);
}
const metadata = {
  suite, modes, live: !!live, node: process.version, policySha256: sha(JSON.stringify(policy)),
  inputSha256: sha(JSON.stringify(cases)), domReadsShared: heights.domReads, premeasureMs: ms(premeasureMs),
  referenceLayouts: cases.length * 36, externalChecks: rows.length * 3 * 2, summary,
  tracesSha256: sha(JSON.stringify(rows)),
};
const name = dir + suite + (values.limit ? '-limit' + limit : '') + (live ? '-live-' + model : '');
writeFileSync(name + '.json', JSON.stringify(metadata, null, 2) + '\n');
writeFileSync(name + '.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n');
console.log(name, metadata.domReadsShared, 'shared DOM reads');
for (const mode of modes) { console.log(mode); console.table(summary[mode]); }
