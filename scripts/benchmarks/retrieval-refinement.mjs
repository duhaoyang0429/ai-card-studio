import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { data, mean, out, p95, sample, save, settings } from './common.mjs';
import { loadEntry } from './git-entry.mjs';
import { irAtK } from './metrics.mjs';

const cfg = settings([], { timing: { type: 'boolean' } });
const baseline = await loadEntry('fe24a52', 'apps/server/src/flywheel/retriever.ts');
const require = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const current = require('./dist/flywheel/retriever.js');
const { extractKeywords, stripMarkdownNoise } = await loadEntry(
  'fe24a52',
  'apps/server/src/flywheel/edit-diff.ts',
);
const qrels = {};
for (const line of readFileSync(out + 'data/test.tsv', 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const [q, d, grade] = line.split('\t');
  (qrels[q] ??= {})[d] = Number(grade);
}
const history = JSON.parse(readFileSync(out + 'retrieval-history-offline-lexical-full.json', 'utf8'));
const corpus = data('corpus').map((d) => ({
  sample: {
    id: String(d._id),
    title: d.title,
    summary: stripMarkdownNoise(d.text),
    keywords: extractKeywords(d.title, d.text, []),
    updatedAt: '',
    contentType: 'paper',
    editDiff: { preferenceRules: [] },
    exemplar: { sampleBlocks: [] },
  },
}));
const cases = [];
const total = Math.min(250, cfg.limit);
const negatives = Math.round(total * 0.4);
for (const [source, all, count] of [
  ['SciFact', data('queries'), total - negatives],
  ['FiQA', data('fiqa'), negatives],
]) {
  const used = new Set(history.rows.filter((r) => r.source === source).map((r) => String(r.id)));
  const key = (q) => q.text.toLowerCase().replace(/\s+/g, ' ').trim();
  const usedTexts = new Set(all.filter((q) => used.has(String(q._id))).map(key));
  const rest = sample(
    all.filter((q) => source !== 'SciFact' || qrels[q._id]),
    Infinity,
  ).filter((q) => {
    if (used.has(String(q._id)) || usedTexts.has(key(q))) return false;
    usedTexts.add(key(q));
    return true;
  });
  cases.push(...rest.slice(0, count).map((q) => ({ q, source, split: 'holdout' })));
  if (source === 'SciFact')
    cases.push(
      ...all
        .filter((q) => ['3', '53', '551', '793'].includes(String(q._id)))
        .map((q) => ({ q, source, split: 'diagnostic' })),
    );
}
const rows = [];
if (cfg.options.timing) {
  // The product reads at most the latest 100 samples. This seeded subset
  // models the size, not the text distribution, of a user's history.
  const library = sample(corpus, 100);
  const queries = sample(
    cases.filter((c) => c.split === 'holdout'),
    100,
  );
  const runs = { original: baseline, rerank: current };
  for (const [i, { q, source }] of queries.entries()) {
    const opts = {
      queryText: stripMarkdownNoise(q.text),
      queryKeywords: extractKeywords(q.text, q.text, []),
        topK: 3,
        lexicalRanking: 'keyword',
    };
    const order = i % 2 ? ['rerank', 'original'] : ['original', 'rerank'];
    for (const arm of order) {
      if (i === 0) runs[arm].retrieveStyleSamples(library, opts);
      const start = performance.now();
      const hits = runs[arm].retrieveStyleSamples(library, opts).matches;
      rows.push({ id: q._id, source, arm, ms: performance.now() - start, hits: hits.length });
    }
  }
  const summary = Object.fromEntries(
    Object.keys(runs).map((arm) => [
      arm,
      {
        queries: queries.length,
        candidates: library.length,
        p95ms: p95(rows.filter((r) => r.arm === arm).map((r) => r.ms)),
      },
    ]),
  );
  save('retrieval-refinement-timing', { limit: cfg.limit, provider: 'offline' }, { summary, rows });
} else {
  for (const { q, source, split } of cases) {
    const opts = {
      queryText: stripMarkdownNoise(q.text),
      queryKeywords: extractKeywords(q.text, q.text, []),
      topK: 10,
      lexicalRanking: 'keyword',
    };
    const raw = baseline.retrieveStyleSamples(corpus, { ...opts, lexicalMinScore: 0 }).matches;
    const original = raw.filter((r) => r.score >= 0.15);
    const ranked = current.retrieveStyleSamples(corpus, opts).matches;
    // Pre-fixed rescue: a near-threshold first place at least .02 above the runner-up. Return only one.
    const rescue = !original.length && raw[0]?.score >= 0.13 && raw[0].score - raw[1].score >= 0.02;
    const rescued = rescue ? raw.slice(0, 1) : original;
    const gold = source === 'SciFact' ? qrels[q._id] : null;
    for (const [arm, hits] of [
      ['original', original],
      ['rerank', ranked],
      ['rescue', rescued],
    ]) {
      rows.push({
        id: q._id,
        source,
        split,
        arm,
        rawFirst: raw[0]?.score,
        rawSecond: raw[1]?.score,
        hits: hits.map((r) => [r.sample.id, r.score]),
        metrics: gold
          ? irAtK(
              hits.map((r) => r.sample.id),
              gold,
            )
          : null,
      });
    }
  }
  const summary = {};
  for (const arm of ['original', 'rerank', 'rescue']) {
    const selected = rows.filter((r) => r.split === 'holdout' && r.arm === arm);
    const pos = selected.filter((r) => r.metrics),
      neg = selected.filter((r) => !r.metrics);
    summary[arm] = {
      positive: pos.length,
      negative: neg.length,
      triggers: neg.filter((r) => r.hits.length).length,
      ...Object.fromEntries(Object.keys(pos[0].metrics).map((k) => [k, mean(pos.map((r) => r.metrics[k]))])),
    };
  }
  save('retrieval-refinement', { limit: cfg.limit, provider: 'offline' }, { summary, rows });
}
