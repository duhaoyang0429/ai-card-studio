import { readFileSync } from 'node:fs';
import { data, mean, out, save, settings } from './common.mjs';
import { irAtK } from './metrics.mjs';

const cfg = settings([], { calibrate: { type: 'boolean' } });
const corpus = data('corpus');
const tokens = (text) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const k1 = 1.2,
  b = 0.75;
const postings = new Map();
const lengths = corpus.map((doc, index) => {
  const words = tokens(doc.title + ' ' + doc.text);
  const counts = new Map();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  for (const [word, tf] of counts) {
    if (!postings.has(word)) postings.set(word, []);
    postings.get(word).push([index, tf]);
  }
  return words.length;
});
const avgLength = mean(lengths);
function retrieve(text) {
  const scores = new Map();
  let maximum = 0;
  for (const word of tokens(text)) {
    const list = postings.get(word) ?? [];
    const idf = Math.log1p((corpus.length - list.length + 0.5) / (list.length + 0.5));
    maximum += idf * (k1 + 1);
    for (const [index, tf] of list) {
      const norm = 1 - b + (b * lengths[index]) / avgLength;
      scores.set(index, (scores.get(index) ?? 0) + (idf * tf * (k1 + 1)) / (tf + k1 * norm));
    }
  }
  return [...scores]
    .sort((x, y) => y[1] - x[1] || x[0] - y[0])
    .slice(0, 10)
    .map(([i, score]) => ({ id: String(corpus[i]._id), score: score / maximum }));
}
const qrels = {};
for (const line of readFileSync(out + 'data/test.tsv', 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const [q, d, grade] = line.split('\t');
  (qrels[q] ??= {})[d] = Number(grade);
}
const texts = Object.fromEntries(
  [
    ['SciFact', 'queries'],
    ['FiQA', 'fiqa'],
  ].map(([source, key]) => [source, new Map(data(key).map((q) => [String(q._id), q.text]))]),
);
const rows = [],
  summary = {};
if (cfg.options.calibrate) {
  const readCases = (split) =>
    JSON.parse(readFileSync(out + 'retrieval-fulltext-' + split + '-offline-full.json', 'utf8')).rows;
  const dev = readCases('original').filter((r) => r.source === 'FiQA');
  const target = dev.filter((r) => r.results.before.ids.length).length;
  const peaks = dev.map((r) => retrieve(texts.FiQA.get(String(r.id)))[0]?.score ?? 0).sort((a, b) => b - a);
  const threshold = (peaks[target - 1] + peaks[target]) / 2;
  for (const split of ['original', 'heldout', 'fresh']) {
    const cases = readCases(split);
    for (const { id, source, gold } of cases.slice(0, cfg.limit)) {
      const ids = retrieve(texts[source].get(String(id)))
        .filter((h) => h.score >= threshold)
        .map((h) => h.id);
      rows.push({ split, id, source, ids, metrics: gold ? irAtK(ids, gold) : null });
    }
    const pos = rows.filter((r) => r.split === split && r.metrics),
      neg = rows.filter((r) => r.split === split && !r.metrics);
    summary[split] = {
      positives: pos.length,
      negatives: neg.length,
      recall3: mean(pos.map((r) => r.metrics.recall3)),
      triggers: neg.filter((r) => r.ids.length).length,
    };
  }
  save(
    'retrieval-bm25-calibrated',
    { provider: 'offline', limit: cfg.limit },
    { k1, b, threshold, summary, rows },
  );
} else {
  for (const [split, file, select] of [
    ['original', 'retrieval-history-offline-lexical-full.json', (r) => r.revision === 'fe24a52'],
    ['heldout', 'retrieval-refinement-offline-full.json', (r) => r.split === 'holdout' && r.arm === 'rerank'],
  ]) {
    const cases = JSON.parse(readFileSync(out + file, 'utf8'))
      .rows.filter(select)
      .slice(0, cfg.limit);
    for (const { id, source } of cases) {
      const ids = retrieve(texts[source].get(String(id))).map((h) => h.id);
      rows.push({ id, source, split, ids, metrics: source === 'SciFact' ? irAtK(ids, qrels[id]) : null });
    }
    const positive = rows.filter((r) => r.split === split && r.metrics),
      negative = rows.filter((r) => r.split === split && !r.metrics);
    summary[split] = {
      positive: positive.length,
      negative: negative.length,
      triggers: negative.filter((r) => r.ids.length).length,
      ...Object.fromEntries(
        Object.keys(positive[0].metrics).map((k) => [k, mean(positive.map((r) => r.metrics[k]))]),
      ),
    };
  }
  save('retrieval-bm25', { provider: 'offline', limit: cfg.limit }, { k1, b, summary, rows });
}
