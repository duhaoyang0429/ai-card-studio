// Offline auditor. Run from the repository root with a live ablation run ID.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { ablationQueue, conditions, digest, frozenRun, readingModes, splitInterruptedRun } from './explore-ablation.mjs';
import { exploreCases } from './explore-cases.mjs';

const root = 'evals/benchmarks/exploration/';
const id = process.argv[2];
assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(id), 'Pass a local run ID');
const load = name => JSON.parse(readFileSync(root + name + '/runs.json', 'utf8'));
const run = load(id);
const previousId = '2026-12-19T10-25-14-794Z';
const previous = load(previousId).rows.filter(r => readingModes.includes(r.arm));
const frozen = load(frozenRun).drafts;
const names = Object.keys(conditions);
let { calls, rows, abortedCalls = [] } = run;
const preview = process.argv.includes('--partial');
assert(run.live && run.draftRun === frozenRun && run.drafts.length === 0);
assert.equal(run.concurrency, 1);
assert.equal(run.shareThrough, 8);
assert.deepEqual(run.conditions, conditions);
assert.equal(run.models.length, 1);
const expected = ablationQueue(exploreCases, run.models[0]).map(t => [t.c.id, t.arm, t.condition]);
assert.deepEqual(run.order, expected);
assert.deepEqual(rows.map(r => [r.id, r.arm, r.condition]), expected.slice(0, rows.length));
if (!preview) assert(run.finished && rows.length === 32, 'Incomplete run');
if (preview && rows.at(-1)?.error) {
  const interrupted = rows.at(-1);
  ({ keptRows:rows, keptCalls:calls, abortedCalls } = splitInterruptedRun(run));
  console.warn('Partial preview: excluded interrupted row; requests counted as aborted:',
    interrupted.id, interrupted.arm, interrupted.condition);
}
assert(calls.length + abortedCalls.length <= run.maxCalls && run.maxCalls <= 272);
for (const call of abortedCalls) {
  assert.equal(call.model, run.models[0]);
  assert(call.error || call.prompt > 0);
}
const drift = Object.entries(run.protocol).filter(([path, hash]) =>
  digest(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')) !== hash).map(([path]) => path);
if (drift.length) console.warn('Changed since run:', drift);

const sum = (list, fn) => list.reduce((s, x) => s + Number(fn(x)), 0);
const median = list => {
  const sorted = list.filter(n => n != null).sort((a, b) => a - b);
  const n = sorted.length;
  return n ? (sorted[Math.floor(n / 2)] + sorted[Math.floor((n - 1) / 2)]) / 2 : null;
};
const same = (a, b) => a.id === b.id && a.arm === b.arm;
const code = blocks => blocks.filter(b => b.kind === 'code').map(b => b.code).join('');
const codeLines = blocks => blocks.filter(b => b.kind === 'code')
  .flatMap(b => b.code.split(/\r?\n/)).filter(line => line.trim().length > 0);
const writes = ['split_code', 'revise_blocks', 'revise_cover', 'adjust_settings'];
const usage = step => step.usage.promptTokens + step.usage.completionTokens;
const actual = calls.filter(c => !c.error);
for (const [index, call] of calls.entries()) {
  if (call.error) {
    assert(call.error === 429 && call.retryDelay && calls[index + 1]?.hash === call.hash);
  } else {
    assert(call.prompt > 0 && call.completion >= 0);
    assert.equal(call.model, run.models[0]);
  }
}

const detail = rows.map((r, index) => {
  assert(!r.error, r.error);
  const fixture = exploreCases.find(c => c.id === r.id);
  const draft = frozen.find(d => d.id === r.id);
  const history = previous.find(h => same(h, r));
  assert.equal(r.draftHash, digest(draft.draft));
  assert.equal(r.draftHash, draft.hash);
  assert.equal(r.draftHash, history.draftHash);
  assert.equal(r.sourceHash, digest(fixture.article));
  assert.deepEqual(r.initial.fills, history.initial.fills);
  assert.equal(r.codeFidelity, 'excerpt_allowed');
  assert.equal(r.model, history.model);
  assert(!r.revisionUsageIncomplete);
  assert.equal(r.draftTokens, usage(draft.draft.metrics));
  assert.deepEqual(r.final.checks, fixture.checks(r, 2));
  const p = conditions[r.condition];
  const peer = rows.slice(0, index).find(x => same(x, r) && ['AC','CA'].includes(x.condition + r.condition));
  if (peer) {
    assert.equal(Math.min(9, r.steps.length), Math.min(9, peer.steps.length));
    if (r.steps.length <= 8) {
      assert.deepEqual(r.deck, peer.deck);
      assert.equal(r.exit, peer.exit);
    } else {
      assert.notEqual(r.steps[8].hash, peer.steps[8].hash);
    }
  }
  const physical = actual.filter(c => c.condition === r.condition && c.label === r.arm && c.id === r.id);
  assert.equal(physical.length, r.steps.filter(s => !s.reusedFrom).length);
  let prompt = 0, completion = 0, oldBudgetBlock = null;
  for (const [k, s] of r.steps.entries()) {
    const remain = 80000 - prompt - completion - (p.maxTotalTokens ? r.draftTokens : 0);
    assert(remain > 0 && k < 10);
    if (s.remaining !== null) assert.equal(s.remaining, remain);
    if (prompt + completion + r.draftTokens >= 80000) oldBudgetBlock ??= k + 1;
    const commit = p.reserveFinalCommitRound && k === 9;
    assert.equal(s.stepPhase, commit ? 'commit_only' : 'work');
    if (s.remaining !== null) assert.equal(s.lastEditHint, p.reserveFinalCommitRound && k === 8);
    assert.equal(s.toolsOffered.some(t => writes.includes(t)), !commit);
    assert.equal(s.toolsOffered.includes('read_source'), r.arm === 'generated-explore');
    if (!p.injectProblemBlocks) assert.equal(s.expanded + s.omitted, 0);
    if (peer && k < 8) {
      const original = peer.steps[k];
      assert.equal(s.reusedFrom, peer.condition);
      for (const key of ['hash','replyHash','tools','usage','finishReason']) assert.deepEqual(s[key], original[key]);
    } else {
      assert(!s.reusedFrom);
      const call = physical.find(c => c.round === k + 1);
      assert.equal(call.hash, s.hash);
      assert.equal(call.prompt, s.usage.promptTokens);
      assert.equal(call.completion, s.usage.completionTokens);
    }
    prompt += s.usage.promptTokens;
    completion += s.usage.completionTokens;
  }
  assert.equal(prompt, r.revisionPromptTokens);
  assert.equal(completion, r.revisionCompletionTokens);
  const first = r.decisions.find(d => d.changed && writes.includes(d.tool))?.round ?? null;
  assert.equal(r.firstEffectiveWrite, first);
  const done = r.exit === 'completed';
  if (done) {
    assert(r.final.hardPass);
    assert.deepEqual(r.steps.at(-1).tools.map(t => t.name), ['finish']);
  }
  const layout = r.final.layoutHealthy;
  const fact = r.final.checks.keyFact;
  const finalCode = code(r.deck.blocks), sourceCode = code(fixture.article.blocks);
  const lines = codeLines(r.deck.blocks), source = codeLines(fixture.article.blocks);
  const tokens = prompt + completion;
  return {
    id:r.id, arm:r.arm, condition:r.condition, exit:r.exit, note:r.note, done, layout, fact,
    v1:fixture.checks(r, 1).keyFact, combined:done && layout && fact, hard:r.final.hardPass,
    thin:r.final.thin, overflow:r.final.overflow, cards:r.final.cards,
    first, steps:r.steps.length, commit:r.steps.at(-1).stepPhase === 'commit_only',
    inspections:r.decisions.filter(d => d.tool === 'inspect_deck').length,
    edits:r.decisions.filter(d => writes.includes(d.tool) && d.changed).length,
    injected:sum(r.steps, s => s.expanded), omitted:sum(r.steps, s => s.omitted),
    reused:r.steps.length - physical.length, prompt, completion, tokens, oldBudgetBlock,
    excess:Math.max(0, tokens + (p.maxTotalTokens ? r.draftTokens : 0) - 80000),
    previous:{ done:history.exit === 'completed', layout:history.final.layoutHealthy,
      fact:fixture.checks(history, 2).keyFact, tokens:sum(history.steps, usage) },
    code:sourceCode ? { full:finalCode === sourceCode, unchanged:finalCode === code(draft.draft.blocks),
      nonblankMatch:digest(lines) === digest(source), lines:lines.length, sourceLines:source.length,
      incompleteCSV:finalCode.includes('TR-109,cedar,slate-04,compa…'), chars:finalCode.length } : null,
  };
});
const summarize = list => Object.fromEntries(names.map(name => {
  const group = list.filter(r => r.condition === name);
  const counts = Object.fromEntries(['done','layout','fact','v1','combined','hard','steps','commit','inspections',
    'edits','injected','omitted','prompt','completion','tokens','excess'].map(k => [k, sum(group, r => r[k])]));
  return [name, { n:group.length, ...counts, first:median(group.map(r => r.first)),
    noWrite:sum(group, r => !r.first), over:sum(group, r => r.excess > 0) }];
}));
const total = summarize(detail);
const byArm = Object.fromEntries(readingModes.map(arm => [arm, summarize(detail.filter(r => r.arm === arm))]));
const matched = {};
for (const other of ['B','C','D']) {
  const pairs = detail.filter(r => r.condition === 'A')
    .map(a => [a, detail.find(b => same(a,b) && b.condition === other)]).filter(([, b]) => b);
  matched[other] = Object.fromEntries(['done','layout','fact','combined','tokens','inspections','first'].map(key => {
    const out = { betterA:0, betterOther:0, tied:0, missing:0 };
    const sign = ['tokens','inspections','first'].includes(key) ? -1 : 1;
    for (const [a, b] of pairs) {
      const d = sign * (Number(a[key]) - Number(b[key]));
      out[a[key] == null || b[key] == null ? 'missing' : d > 0 ? 'betterA' : d < 0 ? 'betterOther' : 'tied']++;
    }
    return [key, out];
  }));
}
const billing = { requests:calls.length, retries:calls.length - actual.length, reused:sum(detail, r => r.reused),
  abortedRequests:abortedCalls.length, abortedPrompt:sum(abortedCalls, call => call.prompt ?? 0),
  abortedCompletion:sum(abortedCalls, call => call.completion ?? 0),
  prompt:sum(actual, c => c.prompt), completion:sum(actual, c => c.completion),
  cached:sum(actual, c => c.cached ?? 0), truncated:sum(actual, c => c.finish === 'length'),
  providers:[...new Set(actual.map(c => c.provider))] };
assert.equal(actual.length + billing.reused, sum(detail, r => r.steps));
assert.equal(billing.prompt + billing.completion, sum(rows, r => sum(r.steps.filter(s => !s.reusedFrom), usage)));
console.table(Object.fromEntries(names.map(c => {
  const { n, done, layout, fact, combined, first, inspections, steps, tokens } = total[c];
  return [c, { n, done, layout, fact, combined, first, inspections, steps, tokens }];
})));
console.log(billing);
if (!preview) {
  const report = { id, previousId, frozenRun, drift, billing, total, byArm, matched, detail };
  writeFileSync(root + id + '/ablation.json', JSON.stringify(report, null, 2) + '\n');
}
