// ============================================================================
// Orbit — pipeline acceptance v3: the 2026-08-19 q10754 live wedge
// ----------------------------------------------------------------------------
// v1 establishes the regression floor and the polite hostile shapes; v2 attacks
// settlement, respawn adoption and dead-run boot recovery. The three scenarios
// here encode three DISTINCT defects observed together on one live queue row,
// q10754, on 2026-08-19. Each is reproduced in isolation so a fix for one can be
// scored without the other two masking it.
//
//   K  echo-poison-then-report   PROMPT-ECHO LATCH POISONING. The injected
//                                prompt carries the completion-report template.
//                                The TUI echoed it, and four seconds after spawn
//                                — before any real agent output existed — the
//                                stream latch accepted a shredded fragment of
//                                that echo as the run's completion report:
//                                  status="<Shipped," commit=missing
//                                The latch is one-way, so the agent's REAL
//                                report (clean STATUS: Shipped, full 40-hex
//                                COMMIT) repainted on screen for ~40 minutes and
//                                was never re-latched. report_seen_at stayed
//                                NULL and the row never settled.
//   L  park-no-report            PARK FOREVER, NO REPORT. Real work committed,
//                                no completion report ever emitted, no exit, and
//                                a small repaint every ~15s. The repaints keep
//                                last_stream_activity fresh so the stalled-run
//                                sweep never fires, and running-row liveness
//                                votes the live child alive. The only reason
//                                that fires the completion signal is
//                                'pty-completion-report' (src/server.js:27927-
//                                27928). The row is immortal.
//   M  no-run-branch             EXIT WITH A VERIFIED COMMIT AND NO RUN-BRANCH
//                                REF. Exit-time re-scrape read the report,
//                                process-exit attribution VERIFIED the commit
//                                (verdict_evidence source=git_commit,
//                                verified:true, accepted:true) — but
//                                refs/heads/run/q10754 did not exist, the git
//                                executor logged
//                                  REJECTION git rev-parse --verify --quiet
//                                  refs/heads/run/q10754^{commit} ...
//                                  caller=repository-snapshot code=1
//                                integration never ran, and the verdict fell
//                                through to FAILED with the headline
//                                "Attributed commit ... at process exit" while
//                                the publication queue looped
//                                state=WORK_NOT_COMMITTED reason=no-upstream.
//
// These scenarios are EXPECTED TO FAIL at the HEAD that produced q10754. A
// green run here means the defect is gone (or the scenario stopped reaching it,
// which the emitted evidence lines are there to disambiguate).
//
// Run the whole file:
//   node scripts/run-electron-node-test.mjs tests/pipeline-acceptance-v3.test.mjs
// Run one scenario:
//   node scripts/run-electron-node-test.mjs --test-name-pattern="Scenario K" tests/pipeline-acceptance-v3.test.mjs
//   node scripts/run-electron-node-test.mjs --test-name-pattern="Scenario L" tests/pipeline-acceptance-v3.test.mjs
//   node scripts/run-electron-node-test.mjs --test-name-pattern="Scenario M" tests/pipeline-acceptance-v3.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  approve,
  assertNoRealProviderLaunched,
  assertSettledRow,
  captureWedgeEvidence,
  describeFailure,
  durableSnapshot,
  enqueue,
  git,
  gitOk,
  rowById,
  SETTLED_STATUSES,
  settled,
  sleep,
  startHarness,
  SUCCESS_STATUSES,
  SUCCESS_VERDICTS,
  waitFor,
} from './helpers/pipeline-acceptance-harness.mjs';

const execFileAsync = promisify(execFile);
const lower = value => String(value ?? '').trim().toLowerCase();

// A healthy report-then-park run takes ~186s to settle BY DESIGN: Orbit reaps a
// parked PTY three minutes after the last chunk it saw. Every bound below is
// that window plus real margin, so what these scenarios measure is a wedge and
// never impatience.
const PARK_SETTLE_TIMEOUT_MS = 330_000;
const EXIT_SETTLE_TIMEOUT_MS = 300_000;
// The stub's own self-termination bound outlives every settle bound above, so a
// parked stub can never mask a wedge by exiting first and letting exit-time
// re-scrape rescue the run.
const PARK_STUB_HANG_MS = 900_000;
// Defect 2's repaint cadence. The live agent repainted every ~15-20s; anything
// under the stalled-run sweep's idle threshold reproduces the shape.
const PARK_REPAINT_MS = 15_000;
const RUNNING_PTY_TIMEOUT_MS = 120_000;
const WORK_EVIDENCE_TIMEOUT_MS = 240_000;

// ── shared local helpers ────────────────────────────────────────────────────
//
// Deliberately re-implemented rather than imported: the equivalents in v2 are
// module-private (`stubAgentPids`, `killServerAndAgents`, `renderDeadRunRow`),
// and this suite is not permitted to refactor v1/v2 to export them.

const psLiteral = value => String(value).split("'").join("''");

/**
 * PIDs of every process for THIS harness whose command line names its stub.
 * `$_.ProcessId -ne $PID` is load-bearing: the query's own powershell process
 * carries the stub path inside its -Command string, so without the exclusion
 * the sweep always finds exactly one immortal "surviving agent" — itself.
 */
async function stubAgentPids(harness) {
  const stubPath = path.join(harness.configDir, 'pipeline-acceptance-stub-agent.mjs');
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${psLiteral(stubPath)}*' } | ForEach-Object { $_.ProcessId }`;
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 60_000,
    });
    return String(stdout).split(/\r?\n/)
      .map(line => Number.parseInt(line.trim(), 10))
      .filter(value => Number.isSafeInteger(value) && value > 0);
  } catch { return []; }
}

/**
 * Teardown for the parking scenarios. `harness.stop()` taskkills the server
 * tree, but ConPTY can reparent an agent out of that tree, and these stubs are
 * built to run for fifteen minutes. Sweep this harness's own stub explicitly.
 */
async function killStubAgents(harness) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const pids = await stubAgentPids(harness);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      } catch { /* already gone, or gone by the time taskkill looked */ }
    }
    await sleep(1000);
  }
}

function renderRow(row) {
  const value = row || {};
  return `status=${lower(value.status)} verdict=${lower(value.verdict)} `
    + `report_status=${JSON.stringify(String(value.report_status ?? ''))} `
    + `report_seen_at=${value.report_seen_at} reported=${value.reported_commit_hash} `
    + `verified=${value.commit_verified_hash} integrated=${value.integrated_commit_hash} `
    + `push_state=${value.integration_push_state} launch_stage=${value.launch_stage} `
    + `error=${JSON.stringify(String(value.error ?? '').slice(0, 400))} `
    + `terminal_reason=${JSON.stringify(String(value.terminal_reason ?? '').slice(0, 600))}`;
}

/**
 * orbit.log AND the server's own stdout capture, concatenated.
 *
 * Reading orbit.log alone is not enough: it is flushed lazily, so a line the
 * server has already emitted (measured: the `caller=repository-snapshot`
 * REJECTION in Scenario M) is routinely absent from the file at the moment a
 * settled row is inspected, and the scenario then reports zero occurrences of
 * the very signature it exists to prove.
 */
async function readServerLog(harness) {
  const file = await readFile(path.join(harness.configDir, 'orbit.log'), 'utf8').catch(() => '');
  return `${file}\n${harness.logs()}`;
}

/** Log lines matching `pattern`, most recent last, bounded. */
function grepLog(text, pattern, limit = 40) {
  return String(text || '').split(/\r?\n/).filter(line => pattern.test(line)).slice(-limit);
}

/**
 * Wait until the agent is genuinely running under a registered PTY. Without
 * this a later settle timeout could be a launch failure wearing a wedge's
 * clothes.
 */
async function awaitRunningPty(harness, rowId, label) {
  return waitFor(async () => {
    const row = await rowById(harness.baseUrl, rowId);
    const status = lower(row.status);
    if (status === 'running' && row.owner_session_id) return row;
    return SETTLED_STATUSES.has(status) ? row : null;
  }, {
    timeoutMs: RUNNING_PTY_TIMEOUT_MS,
    description: `${label}: agent reaches a registered running PTY`,
    logs: harness.logs,
  });
}

/** Bounded settle wait that returns null instead of throwing, so the caller
 *  can assemble a defect-specific failure message. */
async function awaitSettlement(harness, rowId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await settled(harness.baseUrl, rowId).catch(() => null);
    if (row) return row;
    await sleep(1000);
  }
  return null;
}

/** True when the canonical branch actually carries the run's file. */
const canonicalHasFile = (harness, file) => gitOk(
  harness.repo.work, 'cat-file', '-e', `${harness.repo.branch}:${file}`,
);

// ── Scenario K — prompt-echo latch poisoning ────────────────────────────────

test('Scenario K — a poisoned prompt-echo latch must not deafen the run to its real report', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({ label: 'v3-k' });
  const startedAt = Date.now();
  try {
    const item = await enqueue(harness.baseUrl, {
      variant: 'echo-poison-then-report',
      hangMs: PARK_STUB_HANG_MS,
    });
    await approve(harness.baseUrl, item.id);
    await awaitRunningPty(harness, item.id, 'Scenario K');

    const settleStartedAt = Date.now();
    const settledRow = await awaitSettlement(harness, item.id, PARK_SETTLE_TIMEOUT_MS);
    const elapsedMs = Date.now() - settleStartedAt;

    const orbitLog = await readServerLog(harness);
    // The mechanism proof: the latch line the live run emitted four seconds
    // after spawn. Its presence is what makes a Scenario K failure the SAME
    // defect as q10754 rather than a generic non-settlement.
    const latchLines = grepLog(orbitLog, /completion_report latched mid-stream/i, 12);
    const poisonedLatch = latchLines.filter(line => /status="[^"]*<\s*Shipped|status="<Shipped,/i.test(line));
    const rejectionLines = grepLog(orbitLog, /stream latch discarded/i, 12);
    const row = durableSnapshot(harness.configDir, item.id).row;

    // What the agent actually produced, read from git rather than from the
    // stream the scenario is accusing. If this is absent the stub failed and
    // the scenario proves nothing.
    const runBranch = `run/q${item.id}`;
    const runTip = (await gitOk(harness.repo.work, 'rev-parse', '--verify', runBranch))
      ? await git(harness.repo.work, 'rev-parse', runBranch)
      : null;

    process.stderr.write(
      `SCENARIO_K_SETTLEMENT elapsedMs=${elapsedMs} settled=${Boolean(settledRow)}\n`
      + `SCENARIO_K_ROW ${renderRow(row)}\n`
      + `SCENARIO_K_RUNBRANCH ${runBranch} tip=${runTip} canonicalHasFile=${await canonicalHasFile(harness, item.stubFile)}\n`
      + `SCENARIO_K_LATCH poisoned=${poisonedLatch.length} total=${latchLines.length} rejected=${rejectionLines.length}\n`
      + `${latchLines.map(line => `  ${line}`).join('\n')}\n`,
    );

    // (a) the mechanism was actually reached — otherwise this run tested nothing
    assert.equal(
      latchLines.length > 0, true,
      'Scenario K: the stream latch never fired at all, so the poisoned-echo mechanism was not '
      + `reached and this run proves nothing.\n${renderRow(row)}\n${harness.logs().slice(-6000)}`,
    );
    assert.equal(
      poisonedLatch.length > 0, true,
      'Scenario K: the latch fired but never on the poisoned echo — the stub\'s echo did not '
      + `reproduce the q10754 shred signature (status="<Shipped,").\nlatch lines:\n${latchLines.join('\n')}`,
    );

    // (b) THE assertion. The run committed real work and printed a clean,
    //     well-formed report carrying the real hash, over and over. It must
    //     settle on THAT, not on the template echo that arrived first.
    assert.ok(
      settledRow,
      `Scenario K: q${item.id} never settled within ${PARK_SETTLE_TIMEOUT_MS}ms. The stream latch `
      + `accepted the echoed prompt template ${poisonedLatch.length ? 'as ' + JSON.stringify(poisonedLatch[0]) : ''} `
      + 'before the agent had done any work, and the first-capture-kept rule then deafened the '
      + "detector to the agent's real report for the rest of the run.\n"
      + `  row: ${renderRow(row)}\n`
      + `  run branch ${runBranch} tip: ${runTip}\n`
      + `${(await captureWedgeEvidence(harness, item.id, { label: 'scenario-k' })).text}`,
    );

    const finalRow = durableSnapshot(harness.configDir, item.id).row;
    assert.equal(
      SUCCESS_STATUSES.has(lower(finalRow.status)) || SUCCESS_VERDICTS.has(lower(finalRow.verdict)), true,
      `Scenario K: q${item.id} settled, but not as a success, despite a real commit and a clean `
      + `report.\n  ${renderRow(finalRow)}\n  run branch tip: ${runTip}`,
    );

    // (c) the persisted report is the AGENT's, not the template's. A row that
    //     settled shipped while still carrying "<Shipped," and no commit would
    //     mean git-truth inference rescued the verdict and the poisoning is
    //     merely invisible rather than absent.
    assert.match(
      String(finalRow.report_status || '').trim(), /^shipped$/i,
      `Scenario K: q${item.id} settled carrying the POISONED status `
      + `${JSON.stringify(String(finalRow.report_status ?? ''))} rather than the agent's own `
      + `"Shipped". The verdict was rescued by git truth; the latch is still poisoned.\n  ${renderRow(finalRow)}`,
    );
    assert.match(
      String(finalRow.reported_commit_hash || ''), /^[0-9a-f]{40,64}$/i,
      `Scenario K: q${item.id} carries no real reported commit hash — the template echo's `
      + `"[full hash]" placeholder won.\n  ${renderRow(finalRow)}`,
    );

    const { advisory } = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: item.id,
      variant: item.variant,
      expectation: 'success',
      expectedFile: item.stubFile,
      logs: harness.logs,
    });
    if (advisory.length) process.stderr.write(`SCENARIO_K_ADVISORY ${advisory.join(' | ')}\n`);
    await assertNoRealProviderLaunched(harness);
    process.stderr.write(`SCENARIO_K_TOTAL_MS ${Date.now() - startedAt}\n`);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await killStubAgents(harness);
    await harness.stop();
  }
});

// ── Scenario L — park forever with no report ────────────────────────────────

test('Scenario L — an agent that commits, never reports and never exits must still settle', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({ label: 'v3-l' });
  const startedAt = Date.now();
  try {
    const item = await enqueue(harness.baseUrl, {
      variant: 'park-no-report',
      hangMs: PARK_STUB_HANG_MS,
    });
    await approve(harness.baseUrl, item.id);
    await awaitRunningPty(harness, item.id, 'Scenario L');

    // The WORK is the evidence, and it has to exist before the wedge claim
    // means anything: a run that never committed would legitimately be allowed
    // to fail. Wait for the commit on the run branch, not for a report — there
    // will never be a report.
    const runBranch = `run/q${item.id}`;
    const runTip = await waitFor(async () => {
      const row = durableSnapshot(harness.configDir, item.id).row;
      if (row && SETTLED_STATUSES.has(lower(row.status))) return 'settled';
      if (!(await gitOk(harness.repo.work, 'rev-parse', '--verify', runBranch))) return null;
      const head = await git(harness.repo.work, 'rev-parse', runBranch);
      return head && head !== harness.repo.baseline ? head : null;
    }, {
      timeoutMs: WORK_EVIDENCE_TIMEOUT_MS,
      description: `Scenario L: the agent commits its work on ${runBranch}`,
      logs: harness.logs,
    });
    process.stderr.write(`SCENARIO_L_WORK runBranch=${runBranch} tip=${runTip}\n`);

    const settleStartedAt = Date.now();
    const settledRow = await awaitSettlement(harness, item.id, EXIT_SETTLE_TIMEOUT_MS);
    const elapsedMs = Date.now() - settleStartedAt;

    const row = durableSnapshot(harness.configDir, item.id).row;
    const orbitLog = await readServerLog(harness);
    const liveAgents = await stubAgentPids(harness);
    // The two disarmed safety nets, quantified.
    const sweepLines = grepLog(orbitLog, /stalled|stall-recovery|no recent output activity|liveness/i, 25);
    const activityAgeMs = row?.last_stream_activity_at
      ? Date.now() - Date.parse(row.last_stream_activity_at)
      : null;

    process.stderr.write(
      `SCENARIO_L_SETTLEMENT elapsedMs=${elapsedMs} settled=${Boolean(settledRow)} `
      + `liveStubAgents=${liveAgents.length} lastStreamActivityAgeMs=${activityAgeMs}\n`
      + `SCENARIO_L_ROW ${renderRow(row)}\n`
      + `SCENARIO_L_SWEEP\n${sweepLines.map(line => `  ${line}`).join('\n')}\n`,
    );

    // THE assertion. The completion signal fires only on reason
    // 'pty-completion-report' (src/server.js:27927-27928); there is no report
    // and there never will be. Every other backstop is disarmed by the repaint
    // cadence. If this row is still running, it is immortal.
    assert.ok(
      settledRow,
      `Scenario L: q${item.id} did not reach a terminal state within ${EXIT_SETTLE_TIMEOUT_MS}ms of its `
      + `work landing on ${runBranch} (${runTip}). The agent committed real work, never emitted a `
      + `completion report, never exited, and repainted every ${PARK_REPAINT_MS}ms — which keeps `
      + `last_stream_activity fresh (age ${activityAgeMs}ms) so the stalled-run sweep never fires, and `
      + `keeps ${liveAgents.length} live child process(es) for running-row liveness to vote alive on. `
      + "The only reason that fires the completion signal is 'pty-completion-report'.\n"
      + `  row: ${renderRow(row)}\n`
      + `${(await captureWedgeEvidence(harness, item.id, { label: 'scenario-l' })).text}`,
    );

    const finalRow = durableSnapshot(harness.configDir, item.id).row;
    // Settling is necessary but not sufficient: the work is committed and
    // provable from git, so a settlement that discards it would trade an
    // immortal row for silent loss.
    assert.equal(
      SUCCESS_STATUSES.has(lower(finalRow.status)) || SUCCESS_VERDICTS.has(lower(finalRow.verdict)), true,
      `Scenario L: q${item.id} settled, but not as a success, even though ${runBranch} (${runTip}) `
      + `holds its committed work and git is unambiguous about it.\n  ${renderRow(finalRow)}`,
    );
    assert.equal(
      await canonicalHasFile(harness, item.stubFile), true,
      `Scenario L: q${item.id} settled as a success but '${item.stubFile}' never reached `
      + `${harness.repo.branch} — silent loss wearing a shipped badge.\n  ${renderRow(finalRow)}\n`
      + `${await git(harness.repo.work, 'log', '--oneline', '-8')}`,
    );

    await assertNoRealProviderLaunched(harness);
    process.stderr.write(`SCENARIO_L_TOTAL_MS ${Date.now() - startedAt}\n`);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await killStubAgents(harness);
    await harness.stop();
  }
});

// ── Scenario M — verified commit, missing run-branch ref ────────────────────

test('Scenario M — a verified commit must integrate even without a run-branch ref', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({ label: 'v3-m' });
  const startedAt = Date.now();
  try {
    const item = await enqueue(harness.baseUrl, { variant: 'no-run-branch' });
    await approve(harness.baseUrl, item.id);
    await awaitRunningPty(harness, item.id, 'Scenario M');

    const settleStartedAt = Date.now();
    const settledRow = await awaitSettlement(harness, item.id, EXIT_SETTLE_TIMEOUT_MS);
    const elapsedMs = Date.now() - settleStartedAt;

    const row = durableSnapshot(harness.configDir, item.id).row;
    const orbitLog = await readServerLog(harness);
    // The stub reports what it did to the ref through a side channel, because
    // the PTY stream is exactly what this scenario cannot trust.
    const stubTelemetry = await readFile(
      path.join(harness.configDir, `pipeline-acceptance-no-run-branch-${row?.prompt_number}.json`), 'utf8',
    ).catch(() => null);
    const runBranch = `run/q${item.id}`;
    const runBranchExists = await gitOk(harness.repo.work, 'rev-parse', '--verify', runBranch);
    // The exact live signature: the git executor refusing to resolve a run ref
    // that was never there, on behalf of repository-snapshot.
    const rejectionLines = grepLog(orbitLog, /REJECTION[\s\S]*rev-parse[\s\S]*refs\/heads\/run\/q/i, 12);
    const snapshotRejections = rejectionLines.filter(line => /repository-snapshot/i.test(line));
    const publicationLines = grepLog(orbitLog, /WORK_NOT_COMMITTED|no-upstream/i, 12);
    const exitAttribution = grepLog(orbitLog, /at process exit|process-exit-attribution/i, 12);

    process.stderr.write(
      `SCENARIO_M_SETTLEMENT elapsedMs=${elapsedMs} settled=${Boolean(settledRow)}\n`
      + `SCENARIO_M_ROW ${renderRow(row)}\n`
      + `SCENARIO_M_STUB ${String(stubTelemetry || 'no stub telemetry').trim()}\n`
      + `SCENARIO_M_REF ${runBranch} exists=${runBranchExists} `
      + `canonicalHasFile=${await canonicalHasFile(harness, item.stubFile)}\n`
      + `SCENARIO_M_REJECTIONS snapshot=${snapshotRejections.length} total=${rejectionLines.length}\n`
      + `${rejectionLines.map(line => `  ${line}`).join('\n')}\n`
      + `SCENARIO_M_PUBLICATION\n${publicationLines.map(line => `  ${line}`).join('\n')}\n`
      + `SCENARIO_M_EXIT_ATTRIBUTION\n${exitAttribution.map(line => `  ${line}`).join('\n')}\n`,
    );

    // (a) the shape was actually built: the run-branch ref is gone.
    assert.equal(
      runBranchExists, false,
      `Scenario M: ${runBranch} still exists, so the missing-ref shape was never reached and this `
      + `run proves nothing. stub telemetry: ${String(stubTelemetry || 'none').trim()}`,
    );

    // (b) it settled at all.
    assert.ok(
      settledRow,
      `Scenario M: q${item.id} never settled within ${EXIT_SETTLE_TIMEOUT_MS}ms.\n  ${renderRow(row)}\n`
      + `${(await captureWedgeEvidence(harness, item.id, { label: 'scenario-m' })).text}`,
    );

    const finalRow = durableSnapshot(harness.configDir, item.id).row;

    // (c) THE assertion. Exit-time attribution verified the commit. A verdict
    //     that then falls through to FAILED because one ref lookup returned
    //     code=1 is calling a shipped run a failure on a technicality.
    assert.equal(
      lower(finalRow.status) === 'failed' || lower(finalRow.verdict) === 'failed', false,
      `Scenario M: q${item.id} settled FAILED even though its commit was attributed and verified at `
      + `process exit (commit_verified_hash=${finalRow.commit_verified_hash}). ${runBranch} does not `
      + 'exist because the agent committed on the slot worktree HEAD, so repository-snapshot\'s '
      + `rev-parse was refused (${snapshotRejections.length} REJECTION line(s)) and integration never `
      + `ran.\n  ${renderRow(finalRow)}\n`
      + `  rejections:\n    ${rejectionLines.join('\n    ')}\n`
      + `  publication:\n    ${publicationLines.join('\n    ')}`,
    );
    assert.equal(
      SUCCESS_STATUSES.has(lower(finalRow.status)) || SUCCESS_VERDICTS.has(lower(finalRow.verdict)), true,
      `Scenario M: q${item.id} did not settle as a success despite a verified commit.\n  ${renderRow(finalRow)}`,
    );

    // (d) and the work actually landed — a success verdict has to mean delivery.
    assert.equal(
      await canonicalHasFile(harness, item.stubFile), true,
      `Scenario M: q${item.id} settled as a success but '${item.stubFile}' never reached `
      + `${harness.repo.branch}; the publication queue was looping `
      + `${publicationLines.length} WORK_NOT_COMMITTED/no-upstream line(s).\n  ${renderRow(finalRow)}\n`
      + `${await git(harness.repo.work, 'log', '--oneline', '-8')}`,
    );

    const { advisory } = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: item.id,
      variant: item.variant,
      expectation: 'success',
      expectedFile: item.stubFile,
      logs: harness.logs,
    });
    if (advisory.length) process.stderr.write(`SCENARIO_M_ADVISORY ${advisory.join(' | ')}\n`);
    await assertNoRealProviderLaunched(harness);
    process.stderr.write(`SCENARIO_M_TOTAL_MS ${Date.now() - startedAt}\n`);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await killStubAgents(harness);
    await harness.stop();
  }
});
