// Baseline request snapshots were captured from P0 commit 9d0ebea with
// `captureAllScenarios()` in scripts/benchmarks/p1-request-harness.ts before any
// production code changed. This spec verifies the fixture is complete; the
// equivalence spec replays every scenario byte-for-byte against current code.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASELINE_SCENARIO_IDS } from '../benchmarks/p1-request-harness';

const SNAPSHOT = resolve('evals/benchmarks/exploration/P1策略解耦/baseline-snapshots/requests.json');

describe('P1 baseline snapshot fixture', () => {
  it('contains every required scenario captured from P0 commit 9d0ebea', () => {
    const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
    expect(snapshot.capturedFromCommit).toBe('9d0ebea');
    expect(Object.keys(snapshot.scenarios).sort()).toEqual([...BASELINE_SCENARIO_IDS].sort());
    expect(BASELINE_SCENARIO_IDS).toHaveLength(20);
    for (const id of BASELINE_SCENARIO_IDS) {
      const scenario = snapshot.scenarios[id];
      expect(scenario.description, id).toBeTruthy();
      expect(scenario.runs.length, id).toBeGreaterThan(0);
      for (const run of scenario.runs) {
        expect(run.requests.length, `${id}/${run.name}`).toBeGreaterThan(0);
        for (const request of run.requests) {
          expect(request.messages[0].role).toBe('system');
          expect(request.temperature).toBe(0.4);
          expect(Array.isArray(request.tools)).toBe(true);
        }
      }
    }
    expect(snapshot.scenarios['concurrent-baseline-runs'].runs).toHaveLength(2);
  });
});
