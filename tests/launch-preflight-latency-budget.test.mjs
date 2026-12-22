// ============================================================================
// Orbit — launch pre-flight latency budget (regression tripwire)
// ----------------------------------------------------------------------------
// Chris's bar is "approve to agent-running must not take minutes". Two distinct
// components produce that wall clock: DISPATCH DELAY (the queue poll cadence,
// deliberately untouched here) and LAUNCH PRE-FLIGHT — the work between a queue
// claim and the agent process spawn. This suite guards the second one.
//
// It asserts two independent things, because a pure stopwatch on a shared
// Windows box is a flaky gate and a pure structural check misses a slow
// operation that was never duplicated:
//
//   [A] STRUCTURAL — the redundant scan is gone and stays gone. Capturing the
//       launch repository snapshot already runs
//       `git status --porcelain=v2 -z --untracked-files=all` over the execution
//       root; the tree-debt observation used to re-run the byte-identical
//       command against the same root microseconds later. This pins that the
//       captured scan is reusable, that reusing it yields exactly the entries
//       the second scan would have produced, and that the durable snapshot
//       artifact is byte-unchanged by the reuse channel. No server, no timing.
//
//   [B] BUDGET — a real isolated Orbit server dispatches settled rows and the
//       measured claim -> provisioned interval must stay inside a budget sized
//       from post-fix measurement (see BUDGET NUMBERS below).
//
//   [C] SINGLE-CALL — no launch stage may record more than one timed call per
//       launch attempt. The observed production pathology was a stage costing
//       9.2s across THREE calls in one attempt; that shape fails here.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/launch-preflight-latency-budget.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  capturedStatusPorcelainV2,
  createRepositorySnapshot,
  readRepositorySnapshot,
} from '../src/repository-snapshot.js';
import { captureTreeSnapshot, parsePorcelainV2Z } from '../src/tree-debt-observation.js';

import {
  approve,
  enqueue,
  git,
  makeRepo,
  PROJECT,
  request,
  rowById,
  startHarness,
  waitFor,
  waitForSettlementOrWedge,
} from './helpers/pipeline-acceptance-harness.mjs';

// ── BUDGET NUMBERS ──────────────────────────────────────────────────────────
//
// Measured on this Windows host with tests/launch-latency-measure.probe.mjs,
// three settled rows per run, three consecutive runs (nine launches) AFTER the
// pre-flight de-duplication:
//
//   claim-to-provisioned (ms), sorted:
//     892, 948, 1031, 1208, 1363, 1487, 1648, 1680, 1971
//   p95 = 1971ms, median = 1363ms
//
// Before the fix, the same probe on the same host produced 2422 / 3614 / 4830
// and 1064 / 1909 / 3056 for the same three-row shape, and the live production
// log that motivated this work recorded `claim-to-provisioned total 18293ms`.
//
// MEDIAN_BUDGET_MS is 2x the measured p95. The median (not the max) is the
// budgeted statistic because on a shared host one row of three can lose its
// slice to an unrelated process; a central-tendency regression is the thing
// worth failing on. ROW_CEILING_MS is a separate hard ceiling on any single
// launch: ~7.6x p95, far above anything measured here, and still comfortably
// below the 18.3s production regression this suite exists to catch. Together
// they trip on a real regression without tripping on a busy machine.
const MEDIAN_BUDGET_MS = 4_000;
const ROW_CEILING_MS = 15_000;
const ROW_COUNT = 3;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

// ── [A] structural: the launch snapshot's scan is reusable and exact ─────────

test('[A] launch snapshot exposes its status scan for in-attempt reuse, and the reuse is exact', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'orbit-launch-latency-structural-'));
  try {
    const repo = await makeRepo(base, 'scan-reuse');
    const snapshotsDir = path.join(base, 'snapshots');
    await mkdir(snapshotsDir, { recursive: true });

    // A tree with staged, unstaged and untracked residue, so the porcelain
    // output is non-trivial and every record type is exercised.
    await writeFile(path.join(repo.work, 'staged.txt'), 'staged\n');
    await git(repo.work, 'add', 'staged.txt');
    await writeFile(path.join(repo.work, 'README.md'), 'pipeline acceptance — modified\n');
    await writeFile(path.join(repo.work, 'untracked.txt'), 'untracked\n');

    const snapshot = await createRepositorySnapshot({
      repositoryRoot: repo.work,
      snapshotsDir,
      rootQueueRowId: 1,
      authoritativePromptNumber: '1',
    });

    // (1) The scan this attempt paid for is available to the rest of the attempt.
    const captured = capturedStatusPorcelainV2(snapshot);
    assert.equal(
      typeof captured, 'string',
      'the launch snapshot must expose the porcelain-v2 scan it already ran, or the '
      + 'tree-debt observation silently pays for a second full-tree scan again',
    );
    assert.ok(captured.length > 0, 'a dirty tree must produce a non-empty scan');

    // (2) Reusing it is EXACT: identical entries to running the second scan.
    // Explicit `exec` takes captureTreeSnapshot's direct-spawn path. Its default
    // routes through the server's IO governor, which does not exist in a bare
    // test process, so the governed job would never drain.
    const rescanned = await captureTreeSnapshot(repo.work, {
      exec: (command, args, options, callback) => execFile(command, args, options, callback),
    });
    assert.equal(rescanned.treeDebtStatus, 'captured');
    assert.deepEqual(
      parsePorcelainV2Z(captured), rescanned.entries,
      'reusing the snapshot scan must produce the same observation as re-running it — '
      + 'the check is done once, never skipped or weakened',
    );
    assert.ok(
      rescanned.entries.some(entry => entry.path === 'untracked.txt'),
      'the fixture must actually produce untracked residue for this comparison to mean anything',
    );

    // (3) The durable artifact is unchanged: raw scan bytes must never enter it,
    //     or its schema and integrity hash change under every reader.
    const artifact = JSON.parse(
      await readFile(path.join(snapshotsDir, `${snapshot.snapshotId}.json`), 'utf8'),
    );
    assert.equal(
      Object.hasOwn(artifact, 'statusPorcelainV2'), false,
      'the reuse channel must stay in-process; the snapshot artifact must not gain a field',
    );
    assert.equal(Object.hasOwn(artifact, 'statusIdentity'), true);
    // readRepositorySnapshot re-validates the integrity hash, so this passing
    // proves the artifact is still self-consistent.
    const reread = readRepositorySnapshot(snapshot.snapshotId, snapshotsDir);
    assert.equal(reread.snapshotId, snapshot.snapshotId);

    // (4) A snapshot this process did NOT capture reports null — "no reusable
    //     scan", never "the tree is clean". A launch reading null must rescan.
    assert.equal(
      capturedStatusPorcelainV2(reread), null,
      'a snapshot read back from disk carries no scan and must not be mistaken for a clean tree',
    );
    assert.equal(capturedStatusPorcelainV2(null), null);
    assert.equal(capturedStatusPorcelainV2({ snapshotId: 'not-a-real-snapshot' }), null);
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => {});
  }
});

// ── [B]/[C] budget + single-call, against a real isolated server ─────────────

test('[B][C] launch pre-flight stays inside its budget and runs each stage once', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({
    label: `latency-budget-${process.pid}`,
  });
  try {
    const queued = [];
    for (let index = 0; index < ROW_COUNT; index += 1) {
      queued.push(await enqueue(harness.baseUrl, { variant: 'plain' }));
    }
    for (const item of queued) await approve(harness.baseUrl, item.id);
    for (const item of queued) {
      await waitForSettlementOrWedge(harness, item.id, {
        timeoutMs: 300_000,
        label: `latency-budget-${item.variant}`,
      });
    }

    // ── [B] budget ────────────────────────────────────────────────────────
    const timingDb = new Database(path.join(harness.configDir, 'queue.db'), { readonly: true, fileMustExist: true });
    let timingRows;
    try {
      timingRows = timingDb.prepare(`
        SELECT launch_attempt_id, SUM(duration_ms) AS total_ms
          FROM launch_stage_latency_samples
         GROUP BY launch_attempt_id
      `).all();
    } finally {
      try { timingDb.close(); } catch { /* best effort */ }
    }
    const totals = timingRows.map(row => Number(row.total_ms));
    assert.equal(
      totals.length >= ROW_COUNT, true,
      `expected at least ${ROW_COUNT} claim-to-provisioned measurements, got ${totals.length}. `
      + 'Durable launch-stage instrumentation is missing.',
    );
    const evidence = `timings=${JSON.stringify(timingRows)}`;

    const observedMedian = median(totals);
    assert.equal(
      observedMedian <= MEDIAN_BUDGET_MS, true,
      `[B] median durable launch-stage total was ${observedMedian}ms, over the `
      + `${MEDIAN_BUDGET_MS}ms budget. The named marks above say which stage grew.\n${evidence}`,
    );
    const worst = Math.max(...totals);
    assert.equal(
      worst <= ROW_CEILING_MS, true,
      `[B] a single launch spent ${worst}ms in pre-flight, over the ${ROW_CEILING_MS}ms `
      + `per-row ceiling.\n${evidence}`,
    );

    // ── [C] single call per stage per launch attempt ──────────────────────
    const db = new Database(path.join(harness.configDir, 'queue.db'), { readonly: true, fileMustExist: true });
    let samples;
    try {
      samples = db.prepare(`
        SELECT stage, launch_attempt_id, COUNT(*) AS calls, SUM(duration_ms) AS total_ms
          FROM launch_stage_latency_samples
         GROUP BY stage, launch_attempt_id
         HAVING calls > 1
      `).all();
    } finally {
      try { db.close(); } catch { /* best effort */ }
    }
    assert.deepEqual(
      samples, [],
      '[C] a launch stage ran more than once inside a single launch attempt. Repeating a '
      + 'stage is how pre-flight grew to minutes (repository_snapshot once measured 9.2s '
      + 'across three calls in one attempt). Reuse the first result instead of rescanning:\n'
      + `${JSON.stringify(samples, null, 2)}\n${evidence}`,
    );
  } finally {
    await harness.stop();
  }
});

// ── [D] dispatch delay: resuming one project dispatches on the event ─────────

test('[D] resuming a single project dispatches immediately instead of waiting for the poll', {
  timeout: 600_000,
}, async () => {
  const harness = await startHarness({ label: `resume-kick-${process.pid}` });
  try {
    // Pause dispatch for this project, then queue and approve a row. Approval
    // already kicks dispatch (src/routes/queue.js), so the pause is what holds
    // the row — proving the resume, not the approval, is what releases it.
    await request(harness.baseUrl, '/api/queue/pause', {
      method: 'POST',
      body: { paused: true, project: PROJECT },
    });
    const item = await enqueue(harness.baseUrl, { variant: 'plain' });
    await approve(harness.baseUrl, item.id);

    // Give the approval's own dispatch kick time to be refused by the pause,
    // then confirm the row really is held rather than already running.
    const orbitLog = () => readFile(path.join(harness.configDir, 'orbit.log'), 'utf8').catch(() => '');
    const serverText = async () => `${harness.logs()}\n${await orbitLog()}`;
    await waitFor(
      async () => (/\[queue-pause\]/.test(await serverText()) ? true : null),
      { timeoutMs: 60_000, description: 'paused-dispatch refusal', logs: harness.logs },
    );
    const held = await rowById(harness.baseUrl, item.id);
    assert.equal(
      ['running', 'launching'].includes(String(held.status || '').toLowerCase()), false,
      `q${item.id} dispatched while the project queue was paused (status=${held.status})`,
    );

    const resumedAt = Date.now();
    await request(harness.baseUrl, '/api/queue/pause', {
      method: 'POST',
      body: { paused: false, project: PROJECT },
    });

    // Causal proof, not a stopwatch race: the dispatch that picks this row must
    // be attributed to the resume event itself. A row that only moved because the
    // next scheduled poll came around would carry source 'queue', not
    // 'queue-resume', and would fail this assertion no matter how fast it was.
    await waitFor(
      async () => (/queue-resume/.test(await serverText()) ? true : null),
      {
        timeoutMs: 25_000,
        description: 'resume-attributed dispatch',
        logs: harness.logs,
      },
    );
    const elapsedMs = Date.now() - resumedAt;
    process.stdout.write(`RESUME_TO_DISPATCH_MS ${elapsedMs}\n`);
    // The queue poll reschedules itself at least 30s after the previous poll
    // settles, so anything under that floor cannot have come from the cadence.
    assert.equal(
      elapsedMs < 30_000, true,
      `[D] resume -> dispatch took ${elapsedMs}ms, at or past the 30s poll floor — `
      + 'the resume event is no longer driving dispatch',
    );

    await waitForSettlementOrWedge(harness, item.id, {
      timeoutMs: 300_000,
      label: 'resume-kick',
    });
  } finally {
    await harness.stop();
  }
});
