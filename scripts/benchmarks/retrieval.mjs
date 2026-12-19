import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { data, out, settings, sample, save, mean, p95, mapped } from './common.mjs';
import { irAtK } from './metrics.mjs';
import { loadEntry } from './git-entry.mjs';
const require = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { retrieveStyleSamples, cosineSimilarity } = await loadEntry('fe24a52', 'apps/server/src/flywheel/retriever.ts');
const { extractKeywords, stripMarkdownNoise } = require('./dist/flywheel/edit-diff.js');
const { EmbeddingService } = require('./dist/flywheel/embedding.service.js');
const cfg = settings(['local-minilm']);
const local = cfg.provider === 'local-minilm';
const model = local ? '' : (cfg.requestedModel ?? cfg.env.EMBEDDING_MODEL);
const embEnv = { ...cfg.env, EMBEDDING_MODEL: model };
if (cfg.provider !== 'configured') {
  embEnv.EMBEDDING_BASE_URL = cfg.base;
  embEnv.EMBEDDING_API_KEY = cfg.key;
  embEnv.LLM_API_KEY = '';
}
const service = new EmbeddingService({ get: (k) => embEnv[k] });
const corpus = data('corpus').map((doc) => ({
  sample: {
    id: String(doc._id),
    title: doc.title,
    summary: stripMarkdownNoise(doc.text),
    keywords: extractKeywords(doc.title, doc.text, []),
    updatedAt: '',
    editDiff: { preferenceRules: [] },
    exemplar: { sampleBlocks: [], coverTitle: doc.title },
    contentType: 'paper',
  },
}));
const qrels = {};
for (const line of readFileSync(out + 'data/test.tsv', 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const [query, doc, grade] = line.split('\t');
  (qrels[query] ??= {})[doc] = Number(grade);
}
const n = Math.min(200, cfg.limit);
const neg = Math.round(n / 4);
const tasks = [
  ...sample(
    data('queries').filter((q) => qrels[q._id]),
    n - neg,
  ).map((q) => ({ ...q, grades: qrels[q._id] })),
  ...sample(data('fiqa'), neg),
];
const localVectors = new Map();
if (local) {
  const bytes = readFileSync(out + 'data/minilm.f32');
  const ids = data('minilm-ids');
  if (bytes.length !== ids.length * 384 * 4) throw Error('Invalid vector cache');
  const vectors = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  ids.forEach((id, i) => localVectors.set(id, Array.from(vectors.subarray(i * 384, (i + 1) * 384))));
  for (const c of corpus) {
    c.embedding = localVectors.get(c.sample.id);
    if (!c.embedding) throw Error('Missing cached document');
  }
} else if (service.enabled) {
  await mapped(corpus, async (c) => {
    c.embedding = await service.embed(c.sample.title + ' ' + c.sample.summary);
    if (!c.embedding) throw Error('Incomplete embedding corpus');
  });
}
const rows = [];
const arms = local ? ['R0', 'R1', 'R1-gated', 'R2-ungated', 'R2'] : ['R0', 'R1', 'R2'];
for (const q of tasks) {
  const clean = stripMarkdownNoise(q.text),
    keys = extractKeywords(q.text, q.text, []);
  const vector = local
    ? localVectors.get((q.grades ? 'SciFact/' : 'FiQA/') + q._id)
    : service.enabled
      ? await service.embed(clean)
      : null;
  if ((service.enabled || local) && !vector) throw Error('Missing query embedding');
  for (const arm of arms) {
    const start = performance.now();
    let hits;
    if ((arm === 'R1' || arm === 'R1-gated') && vector) {
      hits = corpus
        .map((c) => ({ sample: c.sample, score: cosineSimilarity(vector, c.embedding) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 10);
      if (arm === 'R1-gated') hits = hits.filter((h) => h.score >= 0.55);
    } else {
      hits = retrieveStyleSamples(corpus, {
        queryText: arm === 'R0' ? q.text : clean,
        queryKeywords: arm === 'R0' ? [] : keys,
        topK: 10,
        ...(arm === 'R2' || arm === 'R2-ungated' ? { queryEmbedding: vector } : { lexicalMinScore: 0 }),
        ...(arm === 'R2-ungated' ? { vectorMinScore: 0 } : {}),
      }).matches;
    }
    const ms = performance.now() - start,
      ids = hits.map((h) => h.sample.id);
    rows.push({
      arm,
      id: q._id,
      source: q.grades ? 'SciFact' : 'FiQA',
      ms,
      hits: hits.map((h) => [h.sample.id, h.score]),
      grades: q.grades,
      metrics: q.grades ? irAtK(ids, q.grades) : null,
    });
  }
}
const summary = {};
for (const arm of arms) {
  const selected = rows.filter((r) => r.arm === arm),
    pos = selected.filter((r) => r.metrics),
    negatives = selected.filter((r) => !r.metrics);
  summary[arm] = {
    ...Object.fromEntries(Object.keys(pos[0].metrics).map((k) => [k, mean(pos.map((r) => r.metrics[k]))])),
    positive: pos.length,
    negative: negatives.length,
    fpr: mean(negatives.map((r) => +Boolean(r.hits.length))),
    p95: p95(selected.map((r) => r.ms)),
  };
}
save(
  'retrieval',
  { ...cfg, model: local ? 'MiniLM-L6-v2' : (service.model ?? 'lexical') },
  { corpusSize: corpus.length, summary, rows },
);
