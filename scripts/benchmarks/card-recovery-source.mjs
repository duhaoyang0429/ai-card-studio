import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gitSource, loadEntry } from './git-entry.mjs';

const baseline = JSON.parse(
  readFileSync(new URL('../../evals/benchmarks/card-recovery/baseline.json', import.meta.url), 'utf8'),
);
const runner = 'apps/web/src/agent/runner.ts';

// Build one module graph per arm. In particular, the scorer used for evaluation
// and the one used inside runAgent must come from the very same shared sources.
export async function loadProduct(arm) {
  if (arm !== 'A' && arm !== 'B') throw Error('Expected source A (baseline) or B (workspace)');
  const hashes = new Map();
  const read = (name) => {
    const raw = arm === 'A'
      ? baseline.overlay[name] ?? gitSource(baseline.base, name)
      : readFileSync(name, 'utf8');
    const source = raw.replaceAll('\r\n', '\n');
    const sha = createHash('sha256').update(source).digest('hex');
    if (arm === 'A' && sha !== baseline.files[name]) throw Error('Baseline source mismatch: ' + name);
    hashes.set(name, sha);
    return source;
  };
  const { runAgent, paginate, buildSnapshot, shared } = await loadEntry(
    read,
    runner,
    `export { paginate } from '../layout/paginate';
     export { buildSnapshot } from '../layout/report';
     export * as shared from '@rcs/shared';`,
    { '../api/endpoints': 'export const agentApi = {}' },
  );
  for (const name of [
    runner,
    'apps/web/src/layout/paginate.ts',
    'apps/web/src/layout/report.ts',
    'packages/shared/src/index.ts',
    'packages/shared/src/context-compactor.ts',
    'packages/shared/src/types/layout.ts',
    'packages/shared/src/layout-todo.ts',
  ]) {
    if (!hashes.has(name)) throw Error('Missing product source: ' + name);
  }
  const files = Object.fromEntries([...hashes.keys()].sort().map((name) => [name, hashes.get(name)]));
  return { runAgent, paginate, buildSnapshot, shared, files };
}
