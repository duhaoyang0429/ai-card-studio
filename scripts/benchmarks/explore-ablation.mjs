// Single-switch ablations of the P0 revision loop. No credentials or I/O here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const frozenRun = '2026-12-19T09-07-47-080Z';
export const readingModes = ['generated-explore', 'generated-full'];
const full = { scoreVersion: 2, maxRevisionTokens: 80_000, injectProblemBlocks: true, reserveFinalCommitRound: true };
export const conditions = {
  A: full,
  B: { ...full, injectProblemBlocks: false },
  C: { ...full, reserveFinalCommitRound: false },
  D: { scoreVersion: 2, maxTotalTokens: 80_000, injectProblemBlocks: true, reserveFinalCommitRound: true },
};
// Pin M1 at runtime while preserving the exact JSON shape checked by the
// historical auditor and resume protocol. Read these flags explicitly when forwarding.
for (const policy of Object.values(conditions)) {
  Object.defineProperties(policy, {
    enableDynamicBudget: { value: false, enumerable: false },
    enablePreviewVariants: { value: false, enumerable: false },
  });
}

// Each variant occupies every position once within each reading mode.
// Each ordered pair of variants occurs exactly once as immediate neighbours.
const orders = ['ABDC', 'BCAD', 'CDBA', 'DACB'];
export function ablationQueue(cases, model) {
  assert.equal(new Set(cases.map(c => c.id)).size, 4);
  assert.equal(cases.length, 4);
  return cases.flatMap((c, index) => [0, 1].flatMap(offset => {
    const arm = readingModes[(index + offset) % 2];
    const order = orders[(index + 2 * readingModes.indexOf(arm)) % 4];
    return [...order].map(condition => ({ c, model, arm, condition }));
  }));
}

export function splitInterruptedRun({ rows, calls, abortedCalls }) {
  const interrupted = rows.at(-1)?.error ? rows.at(-1) : null;
  const keptRows = interrupted ? rows.slice(0, -1) : rows.slice();
  assert(keptRows.every(row => !row.error), 'Non-trailing error in ablation rows');
  const belongs = (call, row) => call.id === row.id && call.label === row.arm && call.condition === row.condition;
  const movedCalls = calls.filter(call => interrupted && belongs(call, interrupted));
  const keptCalls = calls.filter(call => keptRows.some(row => belongs(call, row)));
  assert.equal(keptCalls.length + movedCalls.length, calls.length, 'Unmatched ablation calls');
  return { keptRows, keptCalls, abortedCalls:[...(abortedCalls ?? []), ...movedCalls] };
}

export function planAblationResume(priorRun, queue) {
  assert.equal(priorRun.live, true);
  assert.equal(priorRun.draftRun, frozenRun);
  assert.equal(priorRun.concurrency, 1);
  assert.equal(priorRun.shareThrough, 8);
  assert.deepEqual(priorRun.conditions, conditions);
  assert.deepEqual(priorRun.order, queue.map(job => [job.c.id, job.arm, job.condition]), 'Queue order mismatch');
  assert.deepEqual(priorRun.rows.map(row => [row.id, row.arm, row.condition]),
    priorRun.order.slice(0, priorRun.rows.length), 'Rows do not match queue prefix');
  const plan = splitInterruptedRun(priorRun);
  for (const { id, arm, condition } of plan.keptRows) {
    if (condition !== 'A' && condition !== 'C') continue;
    const peer = condition === 'A' ? 'C' : 'A';
    assert(plan.keptRows.some(row => row.id === id && row.arm === arm && row.condition === peer),
      `Unpaired A/C prefix for ${id} ${arm}`);
  }
  return { ...plan, remainingQueue:queue.slice(plan.keptRows.length) };
}

// A and C are identical up to and including step 8. Share a reply only after
// comparing the *actual* serialized provider payload, including tools and IDs.
// Cache one pair at a time, only in RAM. Record attribution, never the raw reply.
export function createPairedRequester() {
  const prefix = new Map();
  return async function dispatch({ id, arm, condition, round }, body, request) {
    const hash = digest(body);
    const paired = (condition === 'A' || condition === 'C') && round <= 8;
    const key = JSON.stringify([id, arm, round]);
    const previous = paired && prefix.get(key);
    if (previous) {
      assert.notEqual(condition, previous.condition, 'Duplicate run in a paired prefix');
      assert.equal(previous.hash, hash, 'Pre-treatment provider payloads differ');
      prefix.delete(key);
      return { reply: previous.reply, hash, reusedFrom: previous.condition };
    }
    const reply = await request(body);
    if (paired) prefix.set(key, { condition, hash, reply: structuredClone(reply) });
    return { reply, hash };
  };
}

// Read the final request, so a silently dropped CLI flag or an unexpected tool
// filter will fail the offline rehearsal before a paid run starts.
export function auditPayload(body, { arm, condition, round }) {
  const p = conditions[condition];
  const tools = body.tools.map(t => t.function.name);
  const content = body.messages.at(-1).content;
  const remaining = content.match(/按已报告用量还剩 (\d+) Token/);
  const problem = content.match(/^问题块（omitted[^\n]*?）：(.+)$/m);
  const blocks = problem ? JSON.parse(problem[1]).flatMap(page => page.blocks) : [];
  const commit = p.reserveFinalCommitRound && round === 10;
  const read = arm === 'generated-explore';
  assert.equal(body.max_completion_tokens, 8192);
  assert(!('temperature' in body) && !('max_tokens' in body));
  for (const name of ['read_source', 'outline_source']) assert.equal(tools.includes(name), read);
  for (const name of ['revise_blocks', 'split_code', 'adjust_settings', 'revise_cover']) {
    assert.equal(tools.includes(name), !commit);
  }
  assert(tools.includes('finish') && tools.includes('inspect_deck'));
  assert(!tools.includes('preview_variants') && !JSON.stringify(body.tools).includes('apply_variant'));
  if (!p.injectProblemBlocks) assert(!problem);
  if (round === 1) {
    assert(remaining, 'No initial budget in final payload');
    assert.equal(blocks.length > 0, p.injectProblemBlocks);
  }
  return { remaining: remaining ? Number(remaining[1]) : null, toolsOffered: tools,
    lastEditHint: content.includes('最后一次改稿机会'),
    expanded: blocks.filter(b => !b.omitted).length, omitted: blocks.filter(b => b.omitted).length };
}

// Deterministic offline model, replacing only the final network call. Nine
// real cover writes use 72,000 synthetic tokens. The joint budget then stops
// D before turn 10, whereas A/B/C can still submit. This is not model evidence.
export function scriptedTurn(round) {
  const end = round === 10;
  return { model: 'offline', usage: { prompt_tokens: 7900, completion_tokens: 100 },
    choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'mock-' + round, type: 'function', function: {
        name: end ? 'finish' : 'revise_cover',
        arguments: JSON.stringify(end ? { summary: 'offline' } : { cover: { title: '离线模拟' + round } }),
      } }],
    } }] };
}

export function checkRehearsal(rows) {
  assert.equal(rows.length, 32);
  for (const row of rows) {
    const { condition, steps } = row;
    assert(!row.error, row.error);
    assert.equal(steps.length, condition === 'D' ? 9 : 10);
    assert.equal(row.firstEffectiveWrite, 1);
    assert.equal(steps[0].remaining, 80_000 - (condition === 'D' ? row.draftTokens : 0));
    assert.equal(steps[8].lastEditHint, condition !== 'C');
    assert.equal(steps.at(-1).stepPhase, ['C', 'D'].includes(condition) ? 'work' : 'commit_only');
    assert.equal(row.revisionPromptTokens + row.revisionCompletionTokens, steps.length * 8000);
    assert.equal(row.exit, condition === 'D' ? 'budget_exhausted' :
      row.id === 'overflow-window' ? 'needs_input' : 'completed');
  }
  assert.equal(rows.flatMap(r => r.steps).filter(s => s.reusedFrom).length, 64);
}
