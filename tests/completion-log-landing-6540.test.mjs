// ============================================================================
// Orbit — completion-log landing acceptance (Batch 2)
// ----------------------------------------------------------------------------
// Drives a real isolated Orbit server through the shared pipeline-acceptance
// harness and pins the SHIPPED completion-log design for a steady-state
// settled run:
//
//   (a) the configured completion log on the canonical branch contains this
//       run's entry — allowing for the fact that the projection is ASYNC BY
//       DESIGN: it lands 5-12s (bounded here at 120s) AFTER the row publishes
//       its terminal status, exactly like push confirmation (Stage B4). A
//       previous revision of this test read canonical at the instant of
//       settlement and misdiagnosed the lag as a silent projection skip.
//   (b) that entry is COMMITTED — the log file is porcelain-clean after the
//       projection (a written-but-uncommitted log is the failure mode that
//       historically produced false "merge conflict" launch blocks), and
//   (c) EXACTLY ONE `[orbit-auto]` projection commit exists for the run.
//       One idempotent projection commit per run IS the design (the 3,543-
//       commit churn was the retired per-sweep reconcile variant); the marker
//       must stay because eight consumer modules classify it as
//       non-implementation evidence. Zero would mean the entry never landed
//       or landed unmarked; more than one is churn returning.
//
//       The projection commit must be SEPARATE from the run's integration
//       commit: integration filters completion-log paths out of run commits
//       on purpose (_isIgnoredCompletionLogPath), and on fast-forward the
//       canonical tip IS the run's own commit, which can never carry an entry
//       whose verdict is only known after settlement. Folding the two into
//       one landing requires publish-after-settle (Program C territory).
//
// This suite ADDS assertions; it does not relax any existing one. It reuses
// assertSettledRow's full eleven-point contract verbatim.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/completion-log-landing-6540.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  approve,
  assertSettledRow,
  describeFailure,
  durableSnapshot,
  enqueue,
  git,
  request,
  settled,
  startHarness,
  waitFor,
} from './helpers/pipeline-acceptance-harness.mjs';

const ORBIT_AUTO_MARKER = '[orbit-auto]';
const PROJECTION_WAIT_MS = 120_000;
// Three rows is the harness's configured parallel width (maxParallelSessions).
const PARALLEL_ROWS = 3;

/** Commit subjects landed on the canonical branch since the harness baseline. */
async function landedSubjects(repo) {
  const raw = await git(
    repo.work, 'log', '--format=%H|%s', `${repo.baseline}..${repo.branch}`,
  );
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const separator = line.indexOf('|');
      return {
        hash: separator === -1 ? line : line.slice(0, separator).trim(),
        subject: separator === -1 ? '' : line.slice(separator + 1).trim(),
      };
    });
}

function rowProjection(configDir, rowId) {
  const { row } = durableSnapshot(configDir, rowId);
  let metadata = {};
  try { metadata = JSON.parse(String(row.metadata || '{}')) || {}; } catch { metadata = {}; }
  return { row, metadata, projection: metadata.worktreeProjection || null };
}

test('a settled run lands its completion-log entry as one [orbit-auto] projection commit', {
  timeout: 600_000,
}, async () => {
  const harness = await startHarness({ label: 'cl6540', completionLog: 'COMPLETION_LOG.md' });
  try {
    const item = await enqueue(harness.baseUrl, { variant: 'plain' });
    await approve(harness.baseUrl, item.id);
    await waitFor(
      () => settled(harness.baseUrl, item.id),
      { timeoutMs: 180_000, description: 'q settles', logs: harness.logs },
    );

    // The full existing settlement contract still holds, unweakened.
    await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: item.id,
      variant: item.variant,
      expectation: 'success',
      expectedFile: item.stubFile,
      logs: harness.logs,
    });

    // The projection is deliberately deferred past settlement. Bounded wait,
    // Stage-B4 style: the row's metadata names the projection commit when it
    // has actually landed.
    await waitFor(
      () => /^[0-9a-f]{40}$/.test(
        String(rowProjection(harness.configDir, item.id).projection?.projectionCommit || '').toLowerCase(),
      ),
      {
        timeoutMs: PROJECTION_WAIT_MS,
        description: `q${item.id} projection commit recorded in metadata`,
        logs: harness.logs,
      },
    );

    const { row, metadata, projection } = rowProjection(harness.configDir, item.id);
    const projectionCommit = String(projection?.projectionCommit || '').toLowerCase();
    const subjects = await landedSubjects(harness.repo);
    const history = subjects.map(entry => `${entry.hash.slice(0, 12)} ${entry.subject}`).join('\n')
      + `\nworktreeIntegration=${JSON.stringify(metadata.worktreeIntegration)}`
      + `\nworktreeProjection=${JSON.stringify(projection)}`;

    // (a) the entry is present in the configured completion log on canonical.
    const logPath = 'COMPLETION_LOG.md';
    const logContent = await git(harness.repo.work, 'show', `${harness.repo.branch}:${logPath}`);
    assert.match(
      logContent,
      new RegExp(`\\*\\*Queue Row ID:\\*\\*\\s*q${item.id}\\b`),
      `(a) q${item.id} has no completion-log entry on ${harness.repo.branch}:${logPath}\n`
      + `log:\n${logContent}\nhistory:\n${history}`,
    );

    // (b) it is COMMITTED, not left dirty: the log file specifically is
    //     tracked and unmodified after the projection landed.
    const logPorcelain = await git(
      harness.repo.work, 'status', '--porcelain=v1', '--untracked-files=all', '--', logPath,
    );
    assert.equal(
      logPorcelain.trim(), '',
      `(b) q${item.id} left the completion log uncommitted:\n${logPorcelain}\nhistory:\n${history}`,
    );

    // (c) exactly ONE [orbit-auto] projection commit for this run — the
    //     designed idempotent landing, no returning churn, and not zero.
    const orbitAuto = subjects.filter(entry => entry.subject.includes(ORBIT_AUTO_MARKER));
    assert.equal(
      orbitAuto.length, 1,
      `(c) q${item.id} produced ${orbitAuto.length} [orbit-auto] commit(s); the design is exactly one `
      + `idempotent projection commit per settled run.\nhistory:\n${history}`,
    );

    // That one commit is the recorded projection commit, and it carries the entry.
    assert.equal(
      orbitAuto[0].hash.toLowerCase(), projectionCommit,
      `(c) q${item.id} [orbit-auto] commit ${orbitAuto[0].hash.slice(0, 12)} is not the recorded `
      + `projection commit ${projectionCommit.slice(0, 12)}\nhistory:\n${history}`,
    );
    const carriesEntry = await git(harness.repo.work, 'show', `${projectionCommit}:${logPath}`);
    assert.match(
      carriesEntry,
      new RegExp(`\\*\\*Queue Row ID:\\*\\*\\s*q${item.id}\\b`),
      `(c) q${item.id} projection commit ${projectionCommit.slice(0, 12)} does not carry the entry\n${history}`,
    );

    // And it is DISTINCT from the integration commit: run commits never carry
    // completion-log paths (_isIgnoredCompletionLogPath), and the entry's
    // verdict is only knowable after settlement.
    const integrated = String(row.integrated_commit_hash || '').toLowerCase();
    assert.notEqual(
      projectionCommit, integrated,
      `(c) q${item.id} projection commit equals its integration commit — run commits must not `
      + `carry completion-log paths under the shipped design.\nhistory:\n${history}`,
    );
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
});

// ── PARALLEL variant ────────────────────────────────────────────────────────
// Same three-part contract as the serial test, applied to EVERY row of a
// concurrent burst at the harness's configured parallel width: the entry is on
// canonical, the log is committed clean, and each row produced exactly one
// [orbit-auto] projection commit — no row lost to contention, no churn.
//
// HONEST SCOPE. This is a CONTENTION regression instrument, not the proof of the
// cleanup-pending projection race. Measured both ways: this test passes at the
// pre-fix revision too. This scratch repo's teardown finishes cleanly every
// time, so the burst never actually parks a run at CLEANUP_PENDING — the state
// that a deferred cleanup produces routinely on a loaded machine (dependency
// pool slots, expired leases, dirty run worktrees) and that projection used to
// reject with a no-retry 'not-applicable'. That defect is pinned deterministically
// in tests/completion-projection-cleanup-race-6519.test.mjs, which DOES go red
// at the pre-fix revision. Do not read a green here as coverage of that race.
test('every row of a parallel burst lands its own completion-log entry', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({ label: 'cl6540p', completionLog: 'COMPLETION_LOG.md' });
  try {
    const items = [];
    for (let index = 0; index < PARALLEL_ROWS; index += 1) {
      items.push(await enqueue(harness.baseUrl, { variant: 'plain' }));
    }
    // Approved together so the rows dispatch as one burst and contend for
    // integration, cleanup and projection at the same time.
    await Promise.all(items.map(item => approve(harness.baseUrl, item.id)));

    await waitFor(
      async () => (await Promise.all(items.map(item => settled(harness.baseUrl, item.id)))).every(Boolean),
      {
        timeoutMs: 420_000,
        description: `all ${PARALLEL_ROWS} parallel rows settle`,
        logs: harness.logs,
      },
    );

    for (const item of items) {
      await assertSettledRow({
        configDir: harness.configDir,
        repo: harness.repo,
        rowId: item.id,
        variant: item.variant,
        expectation: 'success',
        expectedFile: item.stubFile,
        logs: harness.logs,
      });
    }

    // Deferred by design, exactly as in the serial case — bounded per row.
    await waitFor(
      () => items.every(item => /^[0-9a-f]{40}$/.test(
        String(rowProjection(harness.configDir, item.id).projection?.projectionCommit || '').toLowerCase(),
      )),
      {
        timeoutMs: PROJECTION_WAIT_MS,
        description: `all ${PARALLEL_ROWS} rows record a projection commit`
          + ` (recorded: ${items.map(item => `q${item.id}=`
            + String(rowProjection(harness.configDir, item.id).projection?.projectionCommit || 'none').slice(0, 12)).join(' ')})`,
        logs: harness.logs,
      },
    );

    const subjects = await landedSubjects(harness.repo);
    const history = subjects.map(entry => `${entry.hash.slice(0, 12)} ${entry.subject}`).join('\n');
    const logPath = 'COMPLETION_LOG.md';
    const logContent = await git(harness.repo.work, 'show', `${harness.repo.branch}:${logPath}`);
    const orbitAuto = subjects.filter(entry => entry.subject.includes(ORBIT_AUTO_MARKER));

    for (const item of items) {
      const { projection } = rowProjection(harness.configDir, item.id);
      const projectionCommit = String(projection?.projectionCommit || '').toLowerCase();

      // (a) every row's entry is present on canonical.
      assert.match(
        logContent,
        new RegExp(`\\*\\*Queue Row ID:\\*\\*\\s*q${item.id}\\b`),
        `q${item.id} has no completion-log entry on ${harness.repo.branch}:${logPath} after a parallel burst\n`
        + `log:\n${logContent}\nhistory:\n${history}`,
      );

      // (c) each row owns exactly one [orbit-auto] commit, and it carries the entry.
      const owned = orbitAuto.filter(entry => entry.hash.toLowerCase() === projectionCommit);
      assert.equal(
        owned.length, 1,
        `q${item.id} recorded projection commit ${projectionCommit.slice(0, 12)} but ${owned.length} matching `
        + `[orbit-auto] commit(s) landed\nhistory:\n${history}`,
      );
      const carriesEntry = await git(harness.repo.work, 'show', `${projectionCommit}:${logPath}`);
      assert.match(
        carriesEntry,
        new RegExp(`\\*\\*Queue Row ID:\\*\\*\\s*q${item.id}\\b`),
        `q${item.id} projection commit ${projectionCommit.slice(0, 12)} does not carry the entry\n${history}`,
      );
    }

    // No churn: the burst produced one projection commit per row and no more.
    assert.equal(
      orbitAuto.length, PARALLEL_ROWS,
      `a ${PARALLEL_ROWS}-row burst produced ${orbitAuto.length} [orbit-auto] commit(s); the design is exactly `
      + `one idempotent projection commit per settled run\nhistory:\n${history}`,
    );

    // (b) the log is committed, not left dirty by any of the concurrent writers.
    const logPorcelain = await git(
      harness.repo.work, 'status', '--porcelain=v1', '--untracked-files=all', '--', logPath,
    );
    assert.equal(
      logPorcelain.trim(), '',
      `a parallel burst left the completion log uncommitted:\n${logPorcelain}\nhistory:\n${history}`,
    );
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
});
