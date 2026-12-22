// The code-impact guard protects proven file collisions without turning missing
// preflight data into a project-wide mutex.
//
// GAP 2 (detection worked, the result was thrown away): a block required the
// overlapping file to be high-confidence on the CANDIDATE side, meaning outcomePaths /
// directFiles / editedFiles. A prompt that has not run yet has none of those — Memtrace
// gives it predicted likelyFiles only — so that set was empty for exactly the prompts
// the guard exists to hold, and every real overlap degraded to a warning that spawned
// anyway. Observed 2026-07-25: BLC #1017 and #1020 ran concurrently over the same
// context/audits/.full-clickthrough-audit-1015.json with preflight ready minutes before
// either launched.
//
// Production evidence later disproved the uncertainty-as-overlap policy: Orbit admitted
// a parallel row, then held it behind repository-status work until the launch timed out.
// Unknown impact remains visible as diagnostics, but only proven overlap or an explicit
// hard lock may consume parallel capacity.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { decideQueueParallelConflict } from '../src/blast-radius-overlap.js';

const AUDIT_JSON = 'context/audits/.full-clickthrough-audit-1015.json';

// A prompt that has not run: Memtrace predicts likelyFiles, and the guard only keeps a
// predicted file when the prompt text mentions it.
const predicted = (id, files) => ({
  id,
  content: `Work on ${files.join(' and ')}`,
  preflight: { status: 'ready', likelyFiles: files },
});

// A prompt already running and observed touching files.
const observed = (id, promptNumber, files) => ({
  id,
  promptNumber,
  content: `Running work on ${files.join(' and ')}`,
  outcomePaths: files,
  preflight: { status: 'ready', likelyFiles: files },
});

describe('isolated overlap policy', () => {
  test('the #1017/#1020 shape launches with an integration warning', () => {
    const decision = decideQueueParallelConflict({
      candidate: predicted(32, [AUDIT_JSON]),
      runningRows: [observed(29, '1017', [AUDIT_JSON])],
    });
    assert.equal(decision.blocked, false);
    assert.equal(decision.expectConflict, true);
    assert.equal(decision.warnings[0].source, 'parallel_overlap');
    assert.equal(decision.warnings[0].owner, '1017');
    assert.match(decision.warnings[0].message, /1017/);
  });

  test('the running side being evidence is what promotes it — not the candidate', () => {
    // Candidate has ONLY predictions (no outcomePaths/directFiles/editedFiles), which is
    // precisely the state that used to make candidateHighConfidenceFiles empty.
    const candidate = predicted(32, [AUDIT_JSON]);
    assert.equal(candidate.outcomePaths, undefined);
    assert.equal(candidate.preflight.directFiles, undefined);
    assert.equal(candidate.preflight.editedFiles, undefined);
    const decision = decideQueueParallelConflict({
      candidate,
      runningRows: [observed(29, '1017', [AUDIT_JSON])],
    });
    assert.equal(decision.blocked, false);
    assert.equal(decision.expectConflict, true);
  });

  test('two ready predictions launch independently and defer conflict handling to integration', () => {
    const decision = decideQueueParallelConflict({
      candidate: predicted(32, [AUDIT_JSON]),
      runningRows: [predicted(29, [AUDIT_JSON])],
    });
    assert.equal(decision.blocked, false);
    assert.equal(decision.expectConflict, true);
    assert.equal(decision.warnings[0].source, 'parallel_overlap');
  });

  test('unrelated files still run in parallel — no over-blocking', () => {
    const decision = decideQueueParallelConflict({
      candidate: predicted(32, ['www/app.js']),
      runningRows: [observed(29, '1017', ['context/audits/other.json'])],
    });
    assert.equal(decision.blocked, false);
    assert.ok(!decision.warnings?.length, 'no overlap means no warning either');
  });

  test('a candidate with its own observed files is still warning-only', () => {
    const decision = decideQueueParallelConflict({
      candidate: observed(32, '1020', [AUDIT_JSON]),
      runningRows: [observed(29, '1017', [AUDIT_JSON])],
    });
    assert.equal(decision.blocked, false);
    assert.equal(decision.expectConflict, true);
  });

  test('the guard bypasses suppress overlap analysis', () => {
    for (const bypass of [{ envDisabled: true }, { settingDisabled: true }]) {
      const decision = decideQueueParallelConflict({
        ...bypass,
        candidate: predicted(32, [AUDIT_JSON]),
        runningRows: [observed(29, '1017', [AUDIT_JSON])],
      });
      assert.equal(decision.blocked, false, `${JSON.stringify(bypass)} must still disable the guard`);
    }
  });

  test('an explicit hard lock still blocks its proven file', () => {
    const decision = decideQueueParallelConflict({
      candidate: predicted(32, [AUDIT_JSON]),
      runningRows: [],
      hardLocks: [{ promptNumber: '1017', files: [AUDIT_JSON], source: 'protected_run' }],
    });
    assert.equal(decision.blocked, true);
    assert.equal(decision.hardLock, true);
    assert.equal(decision.source, 'protected_run');
  });
});

describe('unknown impact does not collapse shared-tree parallelism', () => {
  const unknownCandidate = { id: 32, content: 'Do some work', preflight: { status: 'unavailable' } };

  test('unknown candidate impact is observable but does not block', () => {
    const decision = decideQueueParallelConflict({
      conservativeUnknown: true,
      candidate: unknownCandidate,
      runningRows: [observed(29, '1017', [AUDIT_JSON])],
    });
    assert.equal(decision.blocked, false);
    assert.equal(decision.impactUnknown, true);
  });

  test('a running row whose impact is unknown does not become an implicit project lock', () => {
    const decision = decideQueueParallelConflict({
      conservativeUnknown: true,
      candidate: predicted(32, ['www/app.js']),
      runningRows: [{ id: 29, promptNumber: '1017', content: 'x', preflight: { status: 'unavailable' } }],
    });
    assert.equal(decision.blocked, false);
  });

  test('nothing running remains clear', () => {
    const decision = decideQueueParallelConflict({
      conservativeUnknown: true,
      candidate: unknownCandidate,
      runningRows: [],
    });
    assert.equal(decision.blocked, false);
  });
});
