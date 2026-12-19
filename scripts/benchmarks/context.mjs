import { dialoguePrompt } from './dialogue-window.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { exactRestaurantState } from './metrics.mjs';
import { settings, data, sample, save, mapped, chat, sum, mean, p95 } from './common.mjs';

const cfg = settings();
// Separate smoke/full and each arm. Only unfinished runs reuse completed calls.
const checkpointDir = 'evals/benchmarks/data/context-checkpoints';
mkdirSync(checkpointDir, { recursive: true });
const checkpointFiles = new Set();
const cases = sample(
  data('woz').filter((s) => s.dialogue.length >= 3),
  Math.min(60, cfg.limit),
);
const jobs = cases.flatMap((s) =>
  s.dialogue.flatMap((t, i) => ['C0', 'C1', 'C2'].map((arm) => ({ s, t, i, arm }))),
);
const rows = await mapped(
  jobs,
  async ({ s, t, i, arm }) => {
    const history = s.dialogue.slice(0, i);
    const start = performance.now();
    const prompt = dialoguePrompt(history, t, arm);
    const buildMs = performance.now() - start;
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          'json-temperature0-max160-v1',
          cfg.provider,
          cfg.base,
          cfg.model,
          String(cfg.limit),
          s.dialogue_idx,
          i,
          arm,
          prompt,
        ]),
      )
      .digest('hex');
    const file = checkpointDir + '/' + digest + '.json';
    let response;
    if (existsSync(file)) {
      response = JSON.parse(readFileSync(file, 'utf8'));
    } else {
      response = await chat(cfg, prompt);
      const temp = file + '.' + process.pid;
      writeFileSync(temp, JSON.stringify(response));
      renameSync(temp, file);
    }
    checkpointFiles.add(file);
    const { answer, ...call } = response;
    let pred;
    try {
      pred = JSON.parse(answer);
    } catch {
      pred = null;
    }
    const gold = Object.fromEntries(t.belief_state.filter((v) => v.act === 'inform').flatMap((v) => v.slots));
    const exact = exactRestaurantState(pred, gold, call.finish);
    return {
      id: s.dialogue_idx,
      turn: i + 1,
      last: i === s.dialogue.length - 1,
      arm,
      gold,
      pred,
      exact,
      buildMs,
      ...call,
    };
  },
  cfg.model === 'deepseek-v4-pro' ? 2 : 12,
);
const summary = {};
for (const arm of ['C0', 'C1', 'C2']) {
  const selected = rows.filter((r) => r.arm === arm),
    last = selected.filter((r) => r.last);
  const tokens = (a) => sum(a.map((r) => r.usage.prompt_tokens));
  const total = tokens(selected),
    final = tokens(last);
  summary[arm] = {
    sessions: last.length,
    calls: selected.length,
    total,
    final,
    saved: 1 - total / (summary.C0?.total ?? total),
    finalSaved: 1 - final / (summary.C0?.final ?? final),
    finalCorrect: last.filter((r) => r.exact).length,
    accuracy: mean(last.map((r) => +r.exact)),
    buildMs: mean(selected.map((r) => r.buildMs)),
    buildP95: p95(selected.map((r) => r.buildMs)),
    apiP95: p95(selected.map((r) => r.ms)),
    completion: sum(selected.map((r) => r.usage.completion_tokens)),
  };
}
save('context', cfg, { summary, rows });
for (const file of checkpointFiles) {
  if (existsSync(file)) unlinkSync(file);
}
