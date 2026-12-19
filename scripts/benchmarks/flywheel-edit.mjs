import { readFileSync, mkdirSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadEntry } from './git-entry.mjs';
import { settings, out, sample, chat, save, mapped, mean, sum } from './common.mjs';
const req = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { computeEditDiff, buildExemplar, buildSampleSummary, extractKeywords } = req(
  './dist/flywheel/edit-diff.js',
);
const { retrieveStyleSamples } = await loadEntry('fe24a52', 'apps/server/src/flywheel/retriever.ts');
const cfg = settings();
const read = (name) =>
  readFileSync(out + 'data/' + name + '.json', 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
const test = read('iterater-sent'),
  docIds = new Set(test.map((r) => r.doc_id));
const normalize = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const heldoutText = new Set(test.flatMap((r) => [normalize(r.before_sent), normalize(r.after_sent)]));
const eligible = (r) =>
  ['clarity', 'fluency', 'style', 'coherence'].includes(r.labels) &&
  r.before_sent.trim() &&
  r.after_sent.trim() &&
  normalize(r.before_sent) !== normalize(r.after_sent);
const unique = new Map();
for (const r of sample(test, test.length))
  if (eligible(r) && !unique.has(normalize(r.before_sent))) unique.set(normalize(r.before_sent), r);
const cases = [...unique.values()].slice(0, Math.min(100, cfg.limit));
const block = (text) => ({ id: 'p', kind: 'p', text });
const candidates = read('iterater-train')
  .filter(
    (r) =>
      eligible(r) &&
      !docIds.has(r.doc_id) &&
      ![r.before_sent, r.after_sent].some((x) => heldoutText.has(normalize(x))),
  )
  .map((r, i) => {
    const title = r.before_sent.trim().slice(0, 56),
      cover = { title, variant: 'poster' };
    const deck = {
      blocks: [block(r.after_sent)],
      cover,
      contentType: 'opinion',
      settings: { themeId: 'memo', accentId: 'red', targetCards: 2 },
    };
    return {
      sample: {
        id: String(i),
        deckId: r.doc_id,
        title,
        updatedAt: '',
        contentType: deck.contentType,
        keywords: extractKeywords(title, r.before_sent, deck.blocks),
        exemplar: buildExemplar(deck),
        summary: buildSampleSummary({ title }, deck),
        editDiff: computeEditDiff({ blocks: [block(r.before_sent)], cover }, cover, deck.blocks),
      },
    };
  });

function rouge(pred, ref) {
  const tokens = (s) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const a = tokens(pred),
    b = tokens(ref);
  let prev = new Uint32Array(b.length + 1);
  for (const token of a) {
    const next = new Uint32Array(b.length + 1);
    b.forEach((t, i) => {
      next[i + 1] = token === t ? prev[i] + 1 : Math.max(next[i], prev[i + 1]);
    });
    prev = next;
  }
  return a.length + b.length ? (2 * prev[b.length]) / (a.length + b.length) : 1;
}
const dir = out + 'data/edit-calls';
mkdirSync(dir, { recursive: true });
const tasks = cases.flatMap((r, i) => {
  const retrieved = retrieveStyleSamples(candidates, {
    queryText: r.before_sent,
    queryKeywords: extractKeywords(r.before_sent.slice(0, 56), r.before_sent, []),
    excludeDeckId: r.doc_id,
  });
  return ['off', 'on'].map((arm) => ({ r, i, arm, retrieved }));
});
const rows = await mapped(
  tasks,
  async ({ r, i, arm, retrieved }) => {
    const messages = [
      {
        role: 'system',
        content:
          'Revise the English sentence for the stated editing intent with minimal changes. Preserve meaning. Return JSON {"sentence":"..."}.' +
          (arm === 'on' && retrieved.promptContext ? '\n' + retrieved.promptContext : ''),
      },
      { role: 'user', content: JSON.stringify({ intent: r.labels, sentence: r.before_sent }) },
    ];
    const hash = createHash('sha256')
      .update(JSON.stringify([cfg.base, cfg.model, arm, messages]))
      .digest('hex');
    const file = dir + '/' + hash + '.json';
    let call;
    if (existsSync(file)) call = JSON.parse(readFileSync(file, 'utf8'));
    else {
      for (let attempt = 0; ; attempt++) {
        try {
          call = await chat(cfg, messages, 512);
          break;
        } catch (error) {
          if (error.message !== 'Chat HTTP 429' || attempt >= 4) throw error;
          await new Promise((r) => setTimeout(r, 5000 * 2 ** attempt));
        }
      }
      writeFileSync(file + '.tmp', JSON.stringify(call));
      renameSync(file + '.tmp', file);
    }
    let prediction = '';
    try {
      const s = JSON.parse(call.answer).sentence;
      if (call.finish === 'stop' && typeof s === 'string') prediction = s;
    } catch {}
    return {
      i,
      doc: r.doc_id,
      intent: r.labels,
      arm,
      actualModel: call.actualModel,
      source: r.before_sent,
      reference: r.after_sent,
      prediction,
      score: rouge(prediction, r.after_sent),
      copyScore: rouge(r.before_sent, r.after_sent),
      matches: arm === 'on' ? retrieved.matches.map((m) => m.sample.id) : [],
      contextChars: arm === 'on' ? retrieved.injectedChars : 0,
      usage: call.usage,
      ms: call.ms,
    };
  },
  2,
);
const summary = {
  cases: cases.length,
  train: candidates.length,
  documents: new Set(cases.map((r) => r.doc_id)).size,
};
for (const arm of ['off', 'on']) {
  const rs = rows.filter((r) => r.arm === arm);
  summary[arm] = {
    rougeL: mean(rs.map((r) => r.score)),
    copy: mean(rs.map((r) => r.copyScore)),
    valid: rs.filter((r) => r.prediction).length,
    matched: rs.filter((r) => r.matches.length).length,
    input: sum(rs.map((r) => r.usage.prompt_tokens)),
    output: sum(rs.map((r) => r.usage.completion_tokens)),
  };
}
save('flywheel-edit', cfg, { summary, rows });
