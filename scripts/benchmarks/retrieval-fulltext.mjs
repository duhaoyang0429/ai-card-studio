import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { data, mean, out, p95, sample, save, settings } from './common.mjs';
import { irAtK } from './metrics.mjs';

const cfg = settings([], { split: { type: 'string', default: 'fresh' }, timing: { type: 'boolean' } });
const split = cfg.options.split;
if (!['original', 'heldout', 'fresh'].includes(split)) throw Error('Unknown split');
const require = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { retrieveStyleSamples, lexicalSimilarity } = require('./dist/flywheel/retriever.js');
const { rankFullText } = require('./dist/flywheel/fulltext-ranking.js');
const { extractKeywords, stripMarkdownNoise } = require('./dist/flywheel/edit-diff.js');
const read = (file) => JSON.parse(readFileSync(out + file, 'utf8'));
const before = read('retrieval-history-offline-lexical-full.json').rows.filter(
  (r) => r.revision === 'fe24a52',
);
const later = read('retrieval-refinement-offline-full.json').rows.filter(
  (r) => r.split === 'holdout' && r.arm === 'rerank',
);
const prior = [...before, ...later];
const rankedBm25 = read('retrieval-bm25-offline-full.json').rows.filter((r) => r.split === split);
function loadGrades(file) {
  const grades = {};
  for (const line of readFileSync(out + 'data/' + file, 'utf8')
    .trim()
    .split(/\r?\n/)
    .slice(1)) {
    const [q, d, g] = line.split('\t');
    (grades[q] ??= {})[d] = Number(g);
  }
  return grades;
}
const test = loadGrades('test.tsv');
const grades = split === 'fresh' ? loadGrades('scifact-train.tsv') : test;
const testDocs = new Set(Object.values(test).flatMap(Object.keys));
const normalize = (t) => t.trim().toLowerCase().replace(/\s+/g, ' ');
const work = [];
for (const [source, name] of [
  ['SciFact', 'queries'],
  ['FiQA', 'fiqa'],
]) {
  const all = data(name);
  let cases;
  if (split === 'fresh') {
    const used = new Set(prior.filter((r) => r.source === source).map((r) => String(r.id)));
    const texts = new Set(all.filter((q) => used.has(String(q._id))).map((q) => normalize(q.text)));
    const eligible = all.filter(
      (q) =>
        !used.has(String(q._id)) &&
        (source === 'FiQA' || (grades[q._id] && !Object.keys(grades[q._id]).some((d) => testDocs.has(d)))),
    );
    cases = sample(eligible, Infinity)
      .filter((q) => {
        const text = normalize(q.text);
        if (texts.has(text)) return false;
        texts.add(text);
        return true;
      })
      .slice(0, source === 'FiQA' ? 100 : 150);
  } else {
    const ids = new Map(all.map((q) => [String(q._id), q]));
    cases = (split === 'original' ? before : later)
      .filter((r) => r.source === source)
      .map((r) => ids.get(String(r.id)));
  }
  const n = Math.min(250, cfg.limit),
    neg = Math.round(n * 0.4);
  work.push(...cases.slice(0, source === 'FiQA' ? neg : n - neg).map((q) => ({ source, q })));
}
const corpus = data('corpus').map((d) => ({
  sample: {
    id: String(d._id),
    title: d.title,
    summary: stripMarkdownNoise(d.text),
    keywords: extractKeywords(d.title, d.text, []),
    contentType: 'paper',
    updatedAt: '',
    editDiff: { preferenceRules: [] },
    exemplar: { sampleBlocks: [] },
  },
}));
const docs = new Map(corpus.map(({ sample }) => [sample.id, sample]));
if (cfg.options.timing) {
  const library = sample(corpus, 100),
    queries = sample(work, 100),
    timings = [];
  for (const [i, { q, source }] of queries.entries()) {
    const opts = {
      queryText: stripMarkdownNoise(q.text),
      queryKeywords: extractKeywords(q.text, q.text, []),
      topK: 3,
    };
    for (const lexicalRanking of i % 2 ? ['keyword', 'fulltext'] : ['fulltext', 'keyword']) {
      const args = { ...opts, lexicalRanking };
      if (i === 0) retrieveStyleSamples(library, args);
      const start = performance.now();
      const hits = retrieveStyleSamples(library, args).matches;
      timings.push({ id: q._id, source, lexicalRanking, ms: performance.now() - start, hits: hits.length });
    }
  }
  const summary = Object.fromEntries(
    ['keyword', 'fulltext'].map((arm) => [
      arm,
      p95(timings.filter((r) => r.lexicalRanking === arm).map((r) => r.ms)),
    ]),
  );
  save(
    'retrieval-fulltext-timing-' + split,
    { provider: 'offline', limit: cfg.limit },
    { summary, librarySize: library.length, rows: timings },
  );
} else {
  const rows = [];
  for (const { source, q } of work) {
    const id = String(q._id),
      gold = source === 'SciFact' ? grades[id] : null;
    const opts = {
      queryText: stripMarkdownNoise(q.text),
      queryKeywords: extractKeywords(q.text, q.text, []),
      topK: 10,
    };
    const next = retrieveStyleSamples(corpus, opts).matches.map((m) => m.sample.id);
    const archived = (split === 'original' ? before : later).find(
      (r) => r.source === source && String(r.id) === id,
    );
    const prev =
      split === 'fresh'
        ? retrieveStyleSamples(corpus, { ...opts, lexicalRanking: 'keyword' }).matches.map((m) => m.sample.id)
        : archived.hits.map(([id]) => id);
    if (Boolean(next.length) !== Boolean(prev.length)) throw Error('Query gate changed: ' + id);
    const bm =
      split === 'fresh'
        ? rankFullText(corpus, opts, 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 10)
            .map((m) => m.sample.id)
        : rankedBm25.find((r) => r.source === source && String(r.id) === id).ids;
    const eligibleGold = gold
      ? Object.keys(gold).filter((d) => {
          const s = docs.get(d);
          return (
            lexicalSimilarity(opts.queryText, opts.queryKeywords, s.title + ' ' + s.summary, s.keywords) >=
            0.15
          );
        })
      : null;
    const results = {};
    for (const [arm, ids] of Object.entries({ before: prev, fulltext: next, bm25: bm })) {
      results[arm] = { ids, metrics: gold ? irAtK(ids, gold) : null };
    }
    rows.push({ id, source, eligibleGold, gold, results });
  }
  const pos = rows.filter((r) => r.gold),
    neg = rows.filter((r) => !r.gold);
  const summary = {};
  for (const arm of ['before', 'fulltext', 'bm25']) {
    summary[arm] = {
      positive: pos.length,
      negative: neg.length,
      triggers: neg.filter((r) => r.results[arm].ids.length).length,
      ...Object.fromEntries(
        Object.keys(pos[0].results[arm].metrics).map((k) => [
          k,
          mean(pos.map((r) => r.results[arm].metrics[k])),
        ]),
      ),
    };
  }
  save('retrieval-fulltext-' + split, { provider: 'offline', limit: cfg.limit }, { summary, rows });
}
