// node scripts/benchmarks/__tests__/explore-dom.mjs
// Real browser, Runner and DOM measurements. Only the model turns are scripted.
import assert from 'node:assert/strict';
import { withExploreBrowser } from '../explore-browser.mjs';
import { exploreCases } from '../explore-cases.mjs';

const windowCase = exploreCases.find(c => c.id === 'overflow-window');
const creditCase = exploreCases.find(c => c.id === 'decimal-tail');
const code = windowCase.draft.blocks.find(b => b.kind === 'code');
const credit = creditCase.draft.blocks.find(b => b.text?.includes('12 积分'));
const correctText = credit.text.replace('12 积分', '17 积分');
const split = { name: 'split_code', args: { blockId: code.id, afterLines: [11, 22, 35, 43, 47] } };
const finish = { name: 'finish', args: { summary: '已核对正文和版面' } };
const replace = (blockId, block) => ({
  name: 'revise_blocks', args: { patches: [{ op: 'replace', blockId, block }], reason: '离线回归' },
});
const correct = replace(credit.id, { text: correctText });

function lastResult(messages) {
  const previous = messages.at(-2);
  assert.equal(previous.role, 'tool');
  return JSON.parse(previous.content);
}

await withExploreBrowser(async run => {
  async function scenario(fixture, turns, options = {}) {
    const { id, article, draft } = fixture;
    let round = 0;
    const result = await run({
      id, article, mode: 'explore', ...options,
      api: {
        draft: async () => draft,
        step: async (_, messages, _model, _signal, mode, phase) => {
          assert.equal(mode, 'explore');
          const action = turns[round++];
          assert.ok(action, 'Unexpected extra round ' + round);
          const call = typeof action === 'function' ? action(messages, phase) : action;
          return { finishReason: 'tool_calls', message: {
            role: 'assistant', toolCalls: [{ id: 'local-' + round, ...call }],
          } };
        },
      },
    });
    assert.equal(round, turns.length, result.state.note);
    assert.equal(result.state.exitStatus, 'completed', result.state.note);
    assert.deepEqual(result.snapshot.report.overflowPages, []);
    assert.equal(fixture.checks(result).keyFact, true);
    return result;
  }

  const repaired = await scenario(windowCase, [split, finish], { codeFidelity: 'verbatim_full' });
  const { report } = repaired.initialSnapshot;
  assert.equal(report.overflowPages.length, 1);
  const peak = Math.max(...report.fills);
  assert.ok(peak > 1, 'The initial code must overflow');
  const fragments = repaired.deck.blocks.filter(b => b.kind === 'code');
  assert.equal(fragments.length, split.args.afterLines.length + 1);
  assert.equal(fragments.map(b => b.code).join(''), code.code);
  assert.ok(fragments.every(b => b.lang === code.lang));
  assert.deepEqual(repaired.snapshot.report.thinPages, []);
  console.log('PASS split_code', (peak * 100).toFixed(1) + '% ->', repaired.snapshot.report.fills, 'exact source');

  // Only the threshold changes. A layout-only check would accept this manuscript.
  const head = fragments[0];
  const corrupt = head.code.replace('MIN_HITS = 4', 'MIN_HITS = 5');
  assert.notEqual(corrupt, head.code);
  const restored = await scenario(windowCase, [
    split, replace(head.id, { code: corrupt }), finish,
    messages => {
      const rejection = lastResult(messages);
      assert.equal(rejection.ok, false);
      assert.ok(rejection.violations.some(s => s.includes('CODE_FIDELITY')));
      assert.ok(!rejection.violations.some(s => s.includes('CONTENT_CLIPPED')));
      return replace(head.id, { code: head.code });
    },
    finish,
  ], { codeFidelity: 'excerpt_allowed' });
  assert.equal(restored.deck.blocks.filter(b => b.kind === 'code').map(b => b.code).join(''), code.code);
  console.log('PASS Finish Gate rejected MIN_HITS mutation and accepted repaired code');

  const checks = [[0], [1], [2], [0, 1], [1, 2], [0, 2], [0, 1, 2], undefined]
    .map(pageIndexes => ({ name: 'inspect_deck', args: { pageIndexes } }));
  await scenario(creditCase, [
    ...checks,
    (_, phase) => { assert.notEqual(phase, 'commit_only'); return correct; },
    (messages, phase) => {
      assert.equal(phase, 'commit_only');
      assert.equal(lastResult(messages).applied, 1);
      return finish;
    },
  ], { reserveFinalCommitRound: true });
  console.log('PASS round 9 write, round 10 commit_only finish');

  const missing = '夜间重印补偿请看对账函数最后一个有效事件分支。';
  const recovered = await scenario(creditCase, [
    correct, replace(credit.id, { kind: 'p', text: '  ' + missing + '  ' }),
    messages => {
      const diff = lastResult(messages).changes.find(c => c.blockId === credit.id);
      assert.equal(diff.before.text, correctText);
      assert.equal(diff.after.text, missing); // TidyBlock already removed the requested spaces.
      assert.doesNotMatch(diff.after.text, /17/);
      return correct;
    },
    finish,
  ]);
  assert.equal(recovered.deck.blocks.find(b => b.id === credit.id).text, correctText);
  console.log('PASS committed diff exposed missing 17 points, restored in final text');
});
