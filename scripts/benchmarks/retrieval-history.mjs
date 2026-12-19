import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { data, mean, out, p95, sample, save, settings } from './common.mjs';
import { irAtK } from './metrics.mjs';

// Only the two historical modules under comparison change. Both use the same
// corpus adapter, labels, candidate order, top K and benchmark definition.
async function historicalModule(revision, filename) {
  const path = 'apps/server/src/flywheel/' + filename + '.ts';
  const source = execFileSync('git', ['show', revision + ':' + path], { encoding: 'utf8' });
  const shared = new URL('../../packages/shared/dist/index.js', import.meta.url).href;
  const js = ts.transpileModule(source.replace("'@rcs/shared'", JSON.stringify(shared)), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}

const { limit } = settings();
const qrels = {};
for (const line of readFileSync(out + 'data/test.tsv', 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const [query, doc, grade] = line.split('\t');
  (qrels[query] ??= {})[doc] = Number(grade);
}
const total = Math.min(limit, 200);
const negatives = Math.round(total / 4);
const cases = [
  ...sample(
    data('queries').filter((q) => qrels[q._id]),
    total - negatives,
  ).map((q) => ({ ...q, grades: qrels[q._id] })),
  ...sample(data('fiqa'), negatives),
];
const rows = [];
const summary = {};
for (const revision of ['bfc563f', 'fe24a52']) {
  const edit = await historicalModule(revision, 'edit-diff');
  const { retrieveStyleSamples } = await historicalModule(revision, 'retriever');
  const clean = edit.stripMarkdownNoise ?? ((s) => s);
  const candidates = data('corpus').map((doc) => ({
    sample: {
      id: String(doc._id),
      title: doc.title,
      summary: clean(doc.text),
      keywords: edit.extractKeywords(doc.title, doc.text, []),
      updatedAt: '',
      editDiff: { preferenceRules: [] },
      exemplar: { sampleBlocks: [], coverTitle: doc.title },
      contentType: 'paper',
    },
  }));
  const batch = cases.map((q) => {
    const opts = {
      queryText: clean(q.text),
      queryKeywords: edit.extractKeywords(q.text, q.text, []),
      topK: 10,
    };
    const start = performance.now();
    const hits = retrieveStyleSamples(candidates, opts).matches.map((h) => [h.sample.id, h.score]);
    return {
      revision,
      id: q._id,
      source: q.grades ? 'SciFact' : 'FiQA',
      hits,
      ms: performance.now() - start,
      metrics: q.grades
        ? irAtK(
            hits.map((h) => h[0]),
            q.grades,
          )
        : null,
    };
  });
  rows.push(...batch);
  const pos = batch.filter((r) => r.metrics),
    neg = batch.filter((r) => !r.metrics);
  summary[revision] = {
    ...Object.fromEntries(Object.keys(pos[0].metrics).map((k) => [k, mean(pos.map((r) => r.metrics[k]))])),
    positive: pos.length,
    negative: neg.length,
    triggers: neg.filter((r) => r.hits.length).length,
    p95: p95(batch.map((r) => r.ms)),
  };
}
save('retrieval-history', { limit, provider: 'offline', model: 'lexical' }, { summary, rows });
