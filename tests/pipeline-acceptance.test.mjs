// ============================================================================
// Orbit — end-to-end queue pipeline acceptance harness (v1 scenarios)
// ----------------------------------------------------------------------------
// Drives a real, isolated Orbit server (Electron-as-node, its own
// ORBIT_CONFIG_DIR, its own scratch git repositories) over the public HTTP
// surface and asserts the durable settlement contract for every queue row it
// creates. Nothing here mocks the pipeline: rows are enqueued, approved,
// dispatched into run worktrees, integrated, and settled by production code.
//
// All shared machinery — scratch repos, the isolated server lifecycle, the
// durable-state readers, the eleven-point settlement contract and the wedge
// forensics — lives in tests/helpers/pipeline-acceptance-harness.mjs so the v2
// hostile suite can reuse it verbatim.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/pipeline-acceptance.test.mjs
//
// The HEAD blocker documented in the original version of this file (the
// production-queue-guard preload relabelling a sandbox queue.db as
// "production", so src/db-driver.js refused to open it and every isolated
// server exited 7) is fixed in tests/helpers/production-queue-guard.mjs: the
// pin is computed once in the runner process and inherited, never recomputed
// from a child's own config dir. The inherited NODE_OPTIONS is therefore passed
// through untouched.
// ============================================================================

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  approve,
  assertNoRealProviderLaunched,
  assertSettledRow,
  captureWedgeEvidence,
  describeFailure,
  durableSnapshot,
  enqueue,
  git,
  parsedObject,
  PROJECT,
  request,
  rowById,
  SETTLED_STATUSES,
  settled,
  startHarness,
  waitFor,
  waitForSettlementOrWedge,
} from './helpers/pipeline-acceptance-harness.mjs';

const HANG_SCENARIO_ENABLED = process.env.ORBIT_PIPELINE_ACCEPTANCE_HANG === '1';

// ── Scenario A — concurrent capacity gate ───────────────────────────────────

test('Scenario A — three concurrent commit runs all settle correctly', {
  timeout: 600_000,
}, async () => {
  const harness = await startHarness({ label: 'a' });
  const advisories = [];
  try {
    const startedAt = Date.now();
    const queued = [];
    for (let index = 0; index < 3; index += 1) {
      queued.push(await enqueue(harness.baseUrl, { variant: 'plain' }));
    }
    for (const item of queued) {
      const before = await rowById(harness.baseUrl, item.id);
      assert.equal(
        before.status, 'pending_approval',
        `q${item.id} should await approval; got '${before.status}'`,
      );
      assert.equal(before.expected_outcome, 'commit');
      assert.equal(parsedObject(before.metadata).expectedOutcomeSource, 'explicit');
    }
    for (const item of queued) await approve(harness.baseUrl, item.id);

    // Time bound is the core gate: three low-complexity rows must all reach a
    // settled state inside 180s.
    await waitFor(async () => {
      const rows = await Promise.all(queued.map(item => settled(harness.baseUrl, item.id)));
      return rows.every(Boolean) ? rows : null;
    }, {
      timeoutMs: 180_000,
      description: 'Scenario A: all three rows settle',
      logs: harness.logs,
    });
    const elapsedMs = Date.now() - startedAt;

    for (const item of queued) {
      const { advisory } = await assertSettledRow({
        configDir: harness.configDir,
        repo: harness.repo,
        rowId: item.id,
        variant: item.variant,
        expectation: 'success',
        expectedFile: item.stubFile,
        logs: harness.logs,
      });
      advisories.push(...advisory);
    }

    // Every run integrated a distinct commit onto the canonical branch.
    const integrated = new Set();
    for (const item of queued) {
      const { row } = durableSnapshot(harness.configDir, item.id);
      integrated.add(String(row.integrated_commit_hash || '').toLowerCase());
    }
    assert.equal(integrated.size, 3, `expected 3 distinct integrated commits, got ${[...integrated]}`);
    const head = await git(harness.repo.work, 'rev-parse', 'HEAD');
    const landed = await git(
      harness.repo.work, 'rev-list', '--count', `${harness.repo.baseline}..${head}`,
    );
    assert.equal(
      Number(landed) >= 3, true,
      `expected at least 3 commits on ${harness.repo.branch}; got ${landed}\n`
      + await git(harness.repo.work, 'log', '--oneline', '-10'),
    );

    await assertNoRealProviderLaunched(harness);
    process.stderr.write(`SCENARIO_A_ELAPSED_MS ${elapsedMs}\n`);
    if (advisories.length) process.stderr.write(`SCENARIO_A_ADVISORY ${advisories.join(' | ')}\n`);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
});

// ── Scenario B — variant matrix ─────────────────────────────────────────────

test('Scenario B — no-commit, crash-no-report, and needs-input settle honestly', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({ label: 'b' });
  const advisories = [];
  const questionBarrierFile = path.join(harness.state, 'needs-input-release');
  try {
    // B1 — declared commit, agent commits nothing and reports Partial.
    const noCommit = await enqueue(harness.baseUrl, { variant: 'no-commit' });
    await approve(harness.baseUrl, noCommit.id);
    const noCommitStart = Date.now();
    await waitFor(() => settled(harness.baseUrl, noCommit.id), {
      timeoutMs: 240_000,
      description: 'Scenario B1: no-commit settles',
      logs: harness.logs,
    });
    const noCommitResult = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: noCommit.id,
      variant: noCommit.variant,
      expectation: 'partial',
      expectedFile: noCommit.stubFile,
      logs: harness.logs,
    });
    advisories.push(...noCommitResult.advisory);
    assert.equal(
      noCommitResult.snapshot.row.reported_commit_hash, null,
      'B1: a no-commit run must not report a commit hash',
    );
    assert.equal(
      noCommitResult.snapshot.row.commit_verified_hash, null,
      'B1: a no-commit run must not carry a verified commit hash',
    );
    assert.equal(
      noCommitResult.snapshot.row.integrated_commit_hash, null,
      'B1: a no-commit run must not carry an integrated commit hash',
    );
    assert.equal(
      await git(harness.repo.work, 'rev-parse', 'HEAD'), harness.repo.baseline,
      'B1: a no-commit run moved the canonical branch',
    );
    process.stderr.write(`SCENARIO_B1_ELAPSED_MS ${Date.now() - noCommitStart}\n`);

    // B2 — hard crash with no completion report at all.
    const crash = await enqueue(harness.baseUrl, { variant: 'crash-no-report' });
    await approve(harness.baseUrl, crash.id);
    const crashStart = Date.now();
    await waitFor(() => settled(harness.baseUrl, crash.id), {
      timeoutMs: 240_000,
      description: 'Scenario B2: crash-no-report settles',
      logs: harness.logs,
    });
    const crashResult = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: crash.id,
      variant: crash.variant,
      expectation: 'failed',
      expectedFile: crash.stubFile,
      logs: harness.logs,
    });
    advisories.push(...crashResult.advisory);
    assert.equal(
      crashResult.snapshot.row.report_seen_at, null,
      'B2: a run that never reported must not carry a report timestamp',
    );
    process.stderr.write(`SCENARIO_B2_ELAPSED_MS ${Date.now() - crashStart}\n`);

    // B3 — idle NEEDS_INPUT sentinel parks the row; the operator then cancels.
    const needsInput = await enqueue(harness.baseUrl, {
      variant: 'needs-input',
      hangMs: 240_000,
      questionBarrierFile,
    });
    await approve(harness.baseUrl, needsInput.id);
    const inputStart = Date.now();
    // A LIVE PTY park writes 'awaiting_input' (src/queue.js markAwaitingInput,
    // called from src/server.js:28342). 'needs_input' is the terminal variant
    // written when the row is settled rather than parked, so accept either.
    const parked = await waitFor(async () => {
      const row = await rowById(harness.baseUrl, needsInput.id);
      const status = String(row.status || '').trim().toLowerCase();
      return ['awaiting_input', 'needs_input'].includes(status) ? row : null;
    }, {
      timeoutMs: 240_000,
      description: 'Scenario B3: row parks awaiting operator input',
      logs: harness.logs,
    });
    assert.ok(
      parked.needs_input_question,
      `B3: parked row carries no question: ${JSON.stringify(parked)}`,
    );

    await request(harness.baseUrl, `/queue/${PROJECT}/${needsInput.id}/cancel`, { method: 'POST' });
    await writeFile(questionBarrierFile, 'release\n');
    await waitForSettlementOrWedge(harness, needsInput.id, {
      timeoutMs: 240_000,
      label: 'Scenario B3 cancel-from-parked',
    });
    const inputResult = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: needsInput.id,
      variant: needsInput.variant,
      expectation: 'cancelled',
      expectedFile: needsInput.stubFile,
      logs: harness.logs,
    });
    advisories.push(...inputResult.advisory);
    process.stderr.write(`SCENARIO_B3_ELAPSED_MS ${Date.now() - inputStart}\n`);

    await assertNoRealProviderLaunched(harness);
    if (advisories.length) process.stderr.write(`SCENARIO_B_ADVISORY ${advisories.join(' | ')}\n`);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await writeFile(questionBarrierFile, 'release\n').catch(() => {});
    await harness.stop();
  }
});

// ── Hostile scenarios — the production wedge shapes ─────────────────────────
//
// Orbit reaps a parked PTY 3 minutes after the last chunk, and only when the
// live scanner actually saw a completion marker (src/server.js:28836-28853).
// The bound below is that window plus margin; the stub's own self-termination
// bound is longer still, so the stub can never mask a wedge by exiting first.
const PARK_SETTLE_TIMEOUT_MS = 330_000;
const PARK_STUB_HANG_MS = 540_000;

/**
 * Shared body for the three hostile variants: enqueue, approve, wait for the
 * agent to be really running, then require settlement inside the reap window.
 */
async function runHostileScenario({ label, variant, extra = {}, afterSettle = null }) {
  const harness = await startHarness({ label });
  try {
    const item = await enqueue(harness.baseUrl, {
      variant,
      hangMs: PARK_STUB_HANG_MS,
      ...extra,
    });
    await approve(harness.baseUrl, item.id);

    // The agent must genuinely reach a registered running PTY, otherwise a
    // later timeout would be a launch failure masquerading as a wedge.
    await waitFor(async () => {
      const row = await rowById(harness.baseUrl, item.id);
      const status = String(row.status || '').trim().toLowerCase();
      if (status === 'running' && row.owner_session_id) return row;
      return SETTLED_STATUSES.has(status) ? row : null;
    }, {
      timeoutMs: 120_000,
      description: `${label}: agent reaches a registered running PTY`,
      logs: harness.logs,
    });

    const startedAt = Date.now();
    await waitForSettlementOrWedge(harness, item.id, {
      timeoutMs: PARK_SETTLE_TIMEOUT_MS,
      label,
    });
    const elapsedMs = Date.now() - startedAt;

    const { advisory, snapshot } = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: item.id,
      variant,
      expectation: 'success',
      expectedFile: item.stubFile,
      logs: harness.logs,
    });
    assert.ok(
      snapshot.row.report_seen_at,
      `${label}: settled without ever ingesting the completion report `
      + `(report_seen_at is NULL) — the report was produced but lost in transport\n`
      + `${(await captureWedgeEvidence(harness, item.id, { label })).text}`,
    );

    // Report FIDELITY, not merely report presence. A truncated STATUS still
    // settles correctly whenever a real commit exists, because git truth
    // rescues the row through legacy inference — which is exactly why a
    // corrupted status can be persisted as "exact completion_report evidence"
    // and never be noticed. The stub emits STATUS: Shipped in every hostile
    // variant, so anything else here is transport corruption.
    const persistedStatus = String(snapshot.row.report_status || '').trim();
    assert.match(
      persistedStatus, /^shipped$/i,
      `${label}: the ingested completion report's STATUS was corrupted in transport. `
      + `The agent wrote "Shipped"; Orbit persisted "${persistedStatus}". `
      + 'The row still settled because a real commit existed and git-truth inference '
      + 'rescued it, so this corruption is invisible in the verdict.\n'
      + `${(await captureWedgeEvidence(harness, item.id, { label })).text}`,
    );
    await assertNoRealProviderLaunched(harness);
    process.stderr.write(`${label.toUpperCase()}_ELAPSED_MS ${elapsedMs}\n`);
    if (advisory.length) process.stderr.write(`${label.toUpperCase()}_ADVISORY ${advisory.join(' | ')}\n`);
    if (afterSettle) await afterSettle(harness);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
}

test('Scenario D — report-then-park: a clean in-stream report from an agent that never exits', {
  timeout: 900_000,
}, async () => {
  await runHostileScenario({ label: 'scenario-d', variant: 'report-then-park' });
});

test('Scenario E — ansi-repaint-report: the report survives ANSI repaints and mid-word chunk splits', {
  timeout: 900_000,
}, async () => {
  await runHostileScenario({ label: 'scenario-e', variant: 'ansi-repaint-report' });
});

// src/pty-stream-worker-pool.js:6-10 — ingest pauses above a 16MB backlog
// (4MB under heap pressure) and resumes at 12MB, and nothing paused is replayed.
const PTY_STREAM_BACKLOG_BYTES = 16 * 1024 * 1024;

test('Scenario F — flood-then-report: the report survives scan-worker backpressure', {
  timeout: 900_000,
}, async () => {
  await runHostileScenario({
    label: 'scenario-f',
    variant: 'flood-then-report',
    extra: { floodBytes: 24 * 1024 * 1024, floodMs: 120_000 },
    async afterSettle(harness) {
      // A green Scenario F only means anything if the flood actually reached
      // the backlog ceiling. Report the achieved volume either way so a pass
      // can never be mistaken for "backpressure was exercised".
      const raw = await readFile(
        path.join(harness.configDir, 'pipeline-acceptance-flood.json'), 'utf8',
      ).catch(() => null);
      assert.ok(raw, 'Scenario F: the stub wrote no flood telemetry — the flood never ran');
      const flood = JSON.parse(raw);
      process.stderr.write(
        `SCENARIO-F_FLOOD bytes=${flood.bytesFlooded} elapsedMs=${flood.elapsedMs} `
        + `target=${flood.bytesTarget} reachedTarget=${flood.reachedTarget} `
        + `ceiling=${PTY_STREAM_BACKLOG_BYTES}\n`,
      );
      assert.equal(
        flood.bytesFlooded >= PTY_STREAM_BACKLOG_BYTES, true,
        `Scenario F did NOT exercise backpressure: only ${flood.bytesFlooded} bytes reached the `
        + `PTY in ${flood.elapsedMs}ms, below the ${PTY_STREAM_BACKLOG_BYTES}-byte scan-worker `
        + 'backlog ceiling. The scenario passed vacuously — raise STUB_FLOOD_MS or lower the '
        + 'per-write size until the ceiling is genuinely crossed.',
      );
    },
  });
});

// ── Scenario C — silent hang under a shortened liveness window ──────────────
//
// The liveness window IS overridable, but only through project settings, not
// through an env var: src/heartbeat-watchdog.js:322-336 reads
// heartbeat.notifyMin (floor 1) and heartbeat.terminateMin (floor 2) from the
// project's settings, alongside timeouts.maxRuntimeMin (floor 5) and
// timeouts.inactivityMin (floor 0). The hard-coded LIVENESS_WINDOW_MINUTES
// table at line 9 is only the per-complexity default for rows that do not
// override it. Because the shortest reachable window is still minutes, this
// scenario is opt-in: ORBIT_PIPELINE_ACCEPTANCE_HANG=1.
test('Scenario C — a silent hang is reaped by the shortened liveness window', {
  timeout: 900_000,
  skip: HANG_SCENARIO_ENABLED ? false : 'set ORBIT_PIPELINE_ACCEPTANCE_HANG=1 (adds ~6 minutes)',
}, async () => {
  const harness = await startHarness({
    label: 'c',
    projectSettings: {
      heartbeat: { notifyMin: 1, terminateMin: 2 },
      timeouts: { maxRuntimeMin: 5, inactivityMin: 1, stuckAlertMin: 1 },
    },
  });
  const advisories = [];
  try {
    const hang = await enqueue(harness.baseUrl, { variant: 'silent-hang', hangMs: 540_000 });
    await approve(harness.baseUrl, hang.id);
    const startedAt = Date.now();
    await waitFor(() => settled(harness.baseUrl, hang.id), {
      timeoutMs: 480_000,
      description: 'Scenario C: silent hang is reaped',
      logs: harness.logs,
    });
    const result = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: hang.id,
      variant: hang.variant,
      expectation: 'failed',
      expectedFile: hang.stubFile,
      logs: harness.logs,
    });
    advisories.push(...result.advisory);
    process.stderr.write(`SCENARIO_C_ELAPSED_MS ${Date.now() - startedAt}\n`);
    if (advisories.length) process.stderr.write(`SCENARIO_C_ADVISORY ${advisories.join(' | ')}\n`);
    await assertNoRealProviderLaunched(harness);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
});
