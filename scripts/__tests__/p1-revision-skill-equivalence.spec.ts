import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASELINE_SCENARIO_IDS, captureScenario } from '../benchmarks/p1-request-harness';

const SNAPSHOT = resolve('evals/benchmarks/exploration/P1策略解耦/baseline-snapshots/requests.json');

interface SnapshotFile {
  capturedFromCommit: string;
  scenarios: Record<string, {
    description: string;
    runs: Array<{ name: string; requests: Array<Record<string, unknown>> }>;
  }>;
}

function firstDiff(a: unknown, b: unknown, path = '$'): string | undefined {
  if (a === b) return undefined;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${path}: ${JSON.stringify(a)?.slice(0, 240)} !== ${JSON.stringify(b)?.slice(0, 240)}`;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return `${path}: array mismatch`;
    if (a.length !== b.length) return `${path}: length ${a.length} !== ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const diff = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return undefined;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const key of [...keys].sort()) {
    if (!(key in ao)) return `${path}.${key}: missing in new request`;
    if (!(key in bo)) return `${path}.${key}: extra in new request`;
    const diff = firstDiff(ao[key], bo[key], `${path}.${key}`);
    if (diff) return diff;
  }
  return undefined;
}

describe('P1 基线策略等价（重构前快照逐字对照）', () => {
  const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as SnapshotFile;

  it('快照覆盖 P1 验收要求的全部场景', () => {
    expect(snapshot.capturedFromCommit).toBe('9d0ebea');
    expect(Object.keys(snapshot.scenarios).sort()).toEqual([...BASELINE_SCENARIO_IDS].sort());
    expect(BASELINE_SCENARIO_IDS.length).toBe(20);
  });

  for (const id of BASELINE_SCENARIO_IDS) {
    it(`场景 ${id} 与重构前模型请求逐字一致`, async () => {
      const expected = snapshot.scenarios[id]!;
      const actual = await captureScenario(id);
      expect(actual.runs.length).toBe(expected.runs.length);
      for (let i = 0; i < expected.runs.length; i++) {
        const diff = firstDiff(actual.runs[i], expected.runs[i]);
        expect(diff, `${id} run ${expected.runs[i]!.name}`).toBeUndefined();
        // Keep explicit deep equality too, so JSON object key order/type changes surface.
        expect(actual.runs[i]).toEqual(expected.runs[i]);
      }
    }, 60_000);
  }
});
