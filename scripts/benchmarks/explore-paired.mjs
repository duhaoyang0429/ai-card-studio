// Offline. Compare one complete GPT run (possibly split into batches) to the
// frozen DeepSeek Pro thinking baseline. Arguments are local GPT run IDs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { exploreCases } from './explore-cases.mjs';

const root = new URL('../../evals/benchmarks/exploration/', import.meta.url);
function load(id) {
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(id));
  const run = JSON.parse(readFileSync(new URL(id + '/runs.json', root), 'utf8'));
  assert(run.live && run.finished, 'Expected a finished live batch ' + id);
  return { ...run, id };
}
const frozenId = '2026-12-19T09-07-47-080Z';
const frozen = new Map(load(frozenId).drafts.map(d => [d.id, d.draft]));
const baseline = ['2026-12-19T09-08-18-337Z', '2026-12-19T09-11-26-047Z'].map(load);
// --p0 compares GPT with its own saved pre-change run. No selection of the best retry.
const p0 = process.argv[2] === '--p0';
const test = process.argv.slice(p0 ? 3 : 2).map(load);
assert(test.length && test.every(r => r.transport && r.draftRun === frozenId && r.models.length === 1));
const model = test[0].models[0];
assert(test.every(r => r.models[0] === model && r.transport.max_completion_tokens === 8192));
const arms = ['explore', 'full', 'generated-explore', 'generated-full'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const lines = blocks => blocks.filter(b => b.kind === 'code').map(b => b.code).join('\n')
  .replaceAll('\r', '').split('\n').filter(s => s.trim());
const sum = (xs, key) => xs.reduce((n,x) => n + Number(x[key] ?? 0), 0);
const usage = calls => ({ requests: calls.length, errors: calls.filter(c => c.error).length,
  missingUsage: calls.filter(c => c.prompt == null || c.completion == null).length,
  input: sum(calls, 'prompt'), output: sum(calls, 'completion'),
  tokens: sum(calls, 'prompt') + sum(calls, 'completion'),
  truncated: calls.filter(c => c.finish === 'length').length });

const pairs = [], groups = [], excluded = [];
for (const batch of p0 ? [] : test) {
  for (const r of batch.rows.filter(r => r.error)) {
    const calls = batch.calls.filter(c => c.id === r.id && c.label === r.arm);
    assert(calls.some(c => c.error), 'Do not discard model or evaluation failures');
    excluded.push({ batch: batch.id, arm:r.arm, id:r.id, errors:calls.filter(c => c.error).map(c => c.error), ...usage(calls) });
  }
}
function measure(batches, name, arm, fixture, draft) {
  const matches = batches.flatMap(batch => batch.rows
    .filter(r => r.model === name && r.arm === arm && r.id === fixture.id && (p0 || !r.error))
    .map(row => ({ batch, row })));
  assert.equal(matches.length, 1, name + '/' + arm + '/' + fixture.id + ' requires exactly one complete observation');
  const [{ batch, row }] = matches;
  const generated = arm.startsWith('generated-');
  if (name === 'deepseek-v4-pro') assert.equal(batch.thinking, 'enabled');
  assert.equal(row.draftHash, digest(draft));
  const attempts = batch.calls.filter(c => c.model === name && c.label === arm && c.id === fixture.id);
  if (row.error) return { batch:batch.id, ...usage(attempts), exit:'error', note:row.error, done:false,
    hard:false, layout:false, keyFact:false, legacyKeyFact:false, strict:generated ? null : false,
    firstEffectiveWrite:null, firstWriteAttempt:null, retries:attempts.filter(c=>c.retryDelay).length };
  const scored = fixture.checks({ deck:row.deck }, batch.policy?.scoreVersion ?? 1);
  assert.deepEqual(row.final.checks.legacyKeyFact === undefined ? fixture.legacyChecks({ deck:row.deck }) : scored, row.final.checks);
  for (const [i, c] of attempts.entries()) {
    if (c.retryDelay) assert(c.error === 429 && attempts[i + 1]?.hash === c.hash);
  }
  const calls = attempts.filter(c => !c.retryDelay);
  assert.equal(calls.length, row.steps.length);
  assert(calls.every(c => !c.error && c.prompt != null && c.completion != null));
  const code = lines(row.deck.blocks), original = lines(fixture.article.blocks);
  const raw = blocks => blocks.filter(b => b.kind === 'code').map(b => b.code).join('');
  const exact = code.length > 0 && raw(row.deck.blocks) === raw(fixture.article.blocks);
  const codeSame = code.length > 0 && code.join('\n') === original.join('\n');
  let cursor = 0;
  const inOrder = code.every(line => {
    const index = original.indexOf(line, cursor);
    cursor = index + 1;
    return index >= 0;
  });
  // Sensitivity check only. Preserve the historical score, then add the
  // visible cards labels to the scorer input without touching the saved deck.
  const labeled = structuredClone(row.deck);
  for (const b of labeled.blocks) if (b.kind === 'cards') {
    for (const entry of b.entries) entry.title = [entry.label, entry.title].filter(Boolean).join(' ');
  }
  const factWithCardLabels = fixture.legacyChecks({ deck:labeled }).keyFact;
  const { layoutHealthy:layout, hardPass:hard, checks } = row.final;
  const done = row.exit === 'completed';
  const first = row.steps.findIndex(s => s.tools.some(t => ['revise_blocks','revise_cover','adjust_settings','split_code'].includes(t.name)));
  const budget = batch.policy?.maxRevisionTokens ?? 80000;
  const gate = row.steps.filter(s => s.rejectedFinish).length;
  const replayUsage = usage(calls);
  const draftUsage = draft.metrics?.usage;
  const draftTokens = (draftUsage?.promptTokens ?? 0) + (draftUsage?.completionTokens ?? 0);
  // Mechanical trace replay only. A different remaining-budget hint could change the model's actions.
  let consumed = draftTokens;
  const cutoff = calls.findIndex(call => {
    if (consumed >= 80_000) return true;
    consumed += call.prompt + call.completion;
    return false;
  });
  if (batch.policy && !row.revisionUsageIncomplete) {
    assert.equal(row.revisionPromptTokens, replayUsage.input);
    assert.equal(row.revisionCompletionTokens, replayUsage.output);
  }
  return { batch: batch.id, provider:[...new Set(calls.map(c => c.provider))], ...replayUsage,
    retries:attempts.length - calls.length,
    exit:row.exit, note:row.note, done, hard, layout, fact:checks.keyFact, factWithCardLabels,
    legacyKeyFact:scored.legacyKeyFact, keyFact:scored.keyFact, firstEffectiveWrite:row.firstEffectiveWrite,
    ...(p0 && {
      contract:row.codeFidelity, exact:code.length ? exact : null,
      posthocKeyFact:fixture.checks({ deck:row.deck }).keyFact,
      passed:done && layout && scored.keyFact && (generated || fixture.id !== 'overflow-window' || exact),
      draftTokens, oldBudgetWouldBlockRound:cutoff < 0 ? null : cutoff + 1,
      excess:Math.max(0,replayUsage.tokens - budget),
      finalPhase:row.steps.at(-1)?.stepPhase, finishRejectionsSeen:gate,
      writes:batch.policy ? row.decisions.filter(d => d.changed).length : null,
      blocked:row.decisions.filter(d => d.status === 'blocked').length,
      splitCalls:row.decisions.filter(d => d.tool === 'split_code').length,
      inspections:row.decisions.filter(d => d.tool === 'inspect_deck').length,
    }),
    strict:generated ? null : done && layout && checks.keyFact && (fixture.id !== 'overflow-window' || codeSame),
    firstWriteAttempt:first < 0 ? null : first + 1, attempted:first >= 0, blocksChanged:row.changed,
    initial:row.initial.fills, final:row.final.fills,
    ...((code.length || lines(draft.blocks).length) && { codeSame, inOrder:code.length > 0 && inOrder,
      codeLines:code.length, originalLines:original.length,
      sameAsDraft:code.join('\n') === lines(draft.blocks).join('\n') }) };
}
const history = p0 ? JSON.parse(readFileSync(new URL('gpt63-paired.json',root),'utf8')) : null;
if (p0) {
  assert(history.model === model && history.frozenId === frozenId);
  assert(test.every(batch => batch.policy && batch.rows.length === batch.arms.length * batch.cases.length));
}
for (const arm of arms) {
  const generated = arm.startsWith('generated-');
  for (const fixture of exploreCases) {
    const draft = generated ? frozen.get(fixture.id) : fixture.draft;
    const prior = history?.pairs.find(pair => pair.arm === arm && pair.id === fixture.id);
    const pro = p0 ? measure([load(prior.gpt.batch)], model, arm, fixture, draft)
      : measure(baseline, 'deepseek-v4-pro', arm, fixture, draft);
    const gpt = measure(test, model, arm, fixture, draft);
    if (gpt.exit !== 'error') assert.deepEqual(gpt.initial, pro.initial, 'Initial DOM measurements must match');
    pairs.push({ arm, id:fixture.id, hash:digest(draft), ...(p0 ? {before:pro, after:gpt} : {pro,gpt}) });
  }
  for (const side of p0 ? ['before','after'] : ['pro','gpt']) {
    const rows = pairs.filter(r => r.arm === arm).map(r => r[side]);
    const keys = ['attempted','blocksChanged','done','hard','layout','fact','factWithCardLabels','legacyKeyFact','keyFact','requests','tokens','truncated'];
    if (p0) keys.push('passed','posthocKeyFact','inspections','splitCalls','retries','errors');
    groups.push({ arm, side, n:rows.length, strict:generated ? null : sum(rows,'strict'),
      ...Object.fromEntries(keys.map(k => [k, sum(rows,k)])) });
  }
}
const total = usage(test.flatMap(r => r.calls));
const tested = pairs.map(pair => p0 ? pair.after : pair.gpt);
assert.equal(total.requests, sum(tested,'requests') + sum(tested.filter(d => d.exit !== 'error'),'retries') + sum(excluded,'requests'));
console.log(JSON.stringify({ frozenId, model, total, excluded, groups, pairs }, null, 2));
