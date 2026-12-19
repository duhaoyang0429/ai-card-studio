import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chat, data, mapped, p95, sample, save, settings, sum } from './common.mjs';
import { customerHistoryPrompt, dialoguePrompt } from './dialogue-window.mjs';
import { exactRestaurantState } from './metrics.mjs';

const cfg = settings([], { controls: { type: 'boolean' } });
const pool = sample(
  data('woz').filter((s) => s.dialogue.length >= 3),
  Infinity,
);
const signature = (s) => JSON.stringify(s.dialogue.map((t) => [t.system_transcript, t.transcript]));
const used = new Set(pool.slice(0, 60).map(signature));
const heldout = pool
  .slice(60)
  .filter((s) => {
    const key = signature(s);
    if (used.has(key)) return false;
    used.add(key);
    return true;
  })
  .slice(0, Math.min(cfg.limit, 100));

const controls = cfg.options.controls;
const arms = controls ? ['head-tail', 'C2'] : ['C0', 'C1', 'C2', 'C3'];
const jobs = sample(
  heldout.flatMap((s) => arms.map((arm) => ({ s, arm }))),
  Infinity,
);
const cache = 'evals/benchmarks/data/holdout-calls';
mkdirSync(cache, { recursive: true });
const rows = await mapped(
  jobs,
  async ({ s, arm }) => {
    const last = s.dialogue.at(-1);
    const history = s.dialogue.slice(0, -1);
    const prompt = dialoguePrompt(history, last, arm);
    const sameAsDirectConcatenation =
      controls && arm === 'C2'
        ? JSON.stringify(prompt) === JSON.stringify(customerHistoryPrompt(history, last))
        : undefined;
    const digest = createHash('sha256')
      .update(JSON.stringify(['temp0-json-160-v1', cfg.base, cfg.model, arm, s.dialogue_idx, prompt]))
      .digest('hex');
    const file = cache + '/' + digest + '.json';
    let call;
    if (existsSync(file)) {
      call = JSON.parse(readFileSync(file, 'utf8'));
    } else {
      for (let i = 0; ; i++) {
        try {
          call = await chat(cfg, prompt);
          break;
        } catch (error) {
          if (i >= 4 || !/Chat HTTP (429|5\d\d)|fetch failed|timeout/i.test(error.message)) throw error;
          await new Promise((resolve) => setTimeout(resolve, 3000 * 2 ** i));
        }
      }
      writeFileSync(file + '.tmp', JSON.stringify(call));
      renameSync(file + '.tmp', file);
    }
    const { answer, ...metadata } = call;
    let pred;
    try {
      pred = JSON.parse(answer);
    } catch {
      pred = null;
    }
    const gold = Object.fromEntries(
      last.belief_state.filter((v) => v.act === 'inform').flatMap((v) => v.slots),
    );
    return {
      id: s.dialogue_idx,
      arm,
      pred,
      gold,
      exact: exactRestaurantState(pred, gold, call.finish),
      sameAsDirectConcatenation,
      ...metadata,
    };
  },
  cfg.model === 'deepseek-v4-pro' ? 3 : 8,
);

const summary = {},
  matched = {};
for (const arm of arms) {
  const group = rows.filter((r) => r.arm === arm);
  matched[arm] = new Map(group.map((r) => [r.id, r.exact]));
  summary[arm] = {
    sessions: group.length,
    correct: group.filter((r) => r.exact).length,
    input: sum(group.map((r) => r.usage.prompt_tokens)),
    output: sum(group.map((r) => r.usage.completion_tokens)),
    p95ms: p95(group.map((r) => r.ms)),
  };
}
const pairs = {};
const comparisons = controls
  ? [['head-tail', 'C2']]
  : [
      ['C1', 'C2'],
      ['C0', 'C2'],
      ['C0', 'C3'],
      ['C2', 'C3'],
    ];
for (const [baseline, candidate] of comparisons) {
  let gains = 0,
    losses = 0;
  for (const [id, before] of matched[baseline]) {
    const after = matched[candidate].get(id);
    if (after && !before) gains++;
    if (!after && before) losses++;
  }
  // Two-sided exact McNemar test: binomial sign test among discordant pairs.
  const n = gains + losses;
  let probability = 2 ** -n,
    tail = probability;
  for (let i = 1; i <= Math.min(gains, losses); i++) {
    probability *= (n - i + 1) / i;
    tail += probability;
  }
  pairs[baseline + '-' + candidate] = { gains, losses, exactP: Math.min(1, 2 * tail) };
}
save(controls ? 'context-controls' : 'context-holdout', cfg, { summary, pairs, rows });
