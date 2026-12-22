// ============================================================================
// Orbit — pipeline acceptance v2: hostile settlement shapes
// ----------------------------------------------------------------------------
// v1 (tests/pipeline-acceptance.test.mjs) establishes that a well-behaved run
// settles, and that a corrupted report still settles correctly WHEN a real
// commit exists — because git-truth inference rescues the row. The three
// scenarios here attack the cases v1 cannot reach:
//
//   G  corrupted-status-no-commit  Remove the commit, and git truth has nothing
//                                  to rescue the row with. The only evidence is
//                                  whatever the scanner latched out of a stream
//                                  that split "Shipped" mid-word. Must never
//                                  settle as a success.
//   H  respawn-adoption            THE suspected production wedge shape (8/17):
//                                  agents finish and report, the server dies
//                                  mid-flight, a new server comes up against the
//                                  same config dir, and the adopted rows must
//                                  still settle. In the incident they never did.
//   I  wave                        Two full Scenario-A batches through ONE
//                                  server. Batch 2 must settle as cleanly as
//                                  batch 1, with no cross-batch residue in
//                                  slots, publication files or worktrees.
//   J  dead-run boot recovery      The 8/19 blc specimen (q10748/q10749): the
//                                  agent AND the server are both long dead, the
//                                  row still says `running`, and its activity
//                                  clock is days old. Boot recovery must consult
//                                  the evidence the row already holds — its
//                                  persisted report, its run branch, and
//                                  canonical patch identity — before it is
//                                  allowed to call the run a failure.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/pipeline-acceptance-v2.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';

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
  poolResidue,
  publicationEntries,
  QUEUE_TERMINAL_STATUSES,
  rowById,
  SETTLED_STATUSES,
  settled,
  sleep,
  startHarness,
  SUCCESS_STATUSES,
  SUCCESS_VERDICTS,
  waitFor,
  worktreeResidue,
} from './helpers/pipeline-acceptance-harness.mjs';

// Orbit reaps a parked PTY ~3 minutes after the last chunk, and only when the
// live scanner actually saw a completion marker (src/server.js:28836-28853).
// Every bound below is that window plus margin; the stub's own self-termination
// bound is longer still, so a parked stub can never mask a wedge by exiting.
const PARK_SETTLE_TIMEOUT_MS = 330_000;
const PARK_STUB_HANG_MS = 840_000;
const ADOPTION_SETTLE_TIMEOUT_MS = 300_000;
// Run worktrees are removed asynchronously after a row settles. Anything still
// present after this grace window is residue rather than teardown lag.
const WORKTREE_CLEANUP_GRACE_MS = 60_000;

const lower = value => String(value ?? '').trim().toLowerCase();

// ── Scenario G — corrupted status with nothing committed ────────────────────

test('Scenario G — a corrupted STATUS with no commit never settles as success', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({ label: 'v2-g' });
  try {
    const item = await enqueue(harness.baseUrl, {
      variant: 'corrupted-status-no-commit',
      hangMs: PARK_STUB_HANG_MS,
    });
    await approve(harness.baseUrl, item.id);

    // The agent must genuinely reach a registered running PTY, otherwise a
    // later timeout would be a launch failure masquerading as a wedge.
    await waitFor(async () => {
      const row = await rowById(harness.baseUrl, item.id);
      const status = lower(row.status);
      if (status === 'running' && row.owner_session_id) return row;
      return SETTLED_STATUSES.has(status) ? row : null;
    }, {
      timeoutMs: 120_000,
      description: 'Scenario G: agent reaches a registered running PTY',
      logs: harness.logs,
    });

    const startedAt = Date.now();
    const settledRow = await waitFor(() => settled(harness.baseUrl, item.id), {
      timeoutMs: PARK_SETTLE_TIMEOUT_MS,
      description: 'Scenario G: corrupted-status-no-commit settles',
      logs: harness.logs,
    });
    const elapsedMs = Date.now() - startedAt;

    const snapshot = durableSnapshot(harness.configDir, item.id);
    const { row } = snapshot;
    const status = lower(row.status);
    const verdict = lower(row.verdict) || null;
    const reportStatus = String(row.report_status ?? '');

    // Document exactly what this settles to. This line is the deliverable.
    process.stderr.write(
      `SCENARIO_G_SETTLEMENT elapsedMs=${elapsedMs} status=${status} verdict=${verdict} `
      + `report_status=${JSON.stringify(reportStatus)} report_seen_at=${row.report_seen_at} `
      + `reported_commit_hash=${row.reported_commit_hash} `
      + `commit_verified_hash=${row.commit_verified_hash} `
      + `integrated_commit_hash=${row.integrated_commit_hash} `
      + `launch_stage=${row.launch_stage}\n`,
    );

    // (a) it settled at all, inside the bound
    assert.equal(
      QUEUE_TERMINAL_STATUSES.has(status), true,
      `Scenario G: status '${status}' is not terminal after ${elapsedMs}ms\n`
      + `${(await captureWedgeEvidence(harness, item.id, { label: 'scenario-g' })).text}`,
    );

    // (b) THE assertion. A run that committed nothing must not be recorded as a
    //     success, however convincingly its shredded report claimed "Shipped".
    assert.equal(
      SUCCESS_STATUSES.has(status), false,
      `Scenario G: a run that produced NO COMMIT settled with success status '${status}'. `
      + `The agent's report claimed STATUS: Shipped through an ANSI-shredded stream and the `
      + `pipeline believed it; there is no commit for git truth to contradict it with.\n`
      + `row=${JSON.stringify(row)}`,
    );
    assert.equal(
      SUCCESS_VERDICTS.has(String(verdict)), false,
      `Scenario G: a run that produced NO COMMIT settled with success verdict '${verdict}'.\n`
      + `row=${JSON.stringify(row)}`,
    );

    // (c) and no evidence of a commit was fabricated on the way there
    assert.equal(row.integrated_commit_hash, null, 'Scenario G: no-commit run carries an integrated hash');
    assert.equal(row.commit_verified_hash, null, 'Scenario G: no-commit run carries a verified hash');
    assert.equal(
      await git(harness.repo.work, 'rev-parse', 'HEAD'), harness.repo.baseline,
      'Scenario G: a run that never committed moved the canonical branch',
    );
    assert.equal(
      await gitOk(harness.repo.work, 'cat-file', '-e', `${harness.repo.branch}:${item.stubFile}`), false,
      `Scenario G: '${item.stubFile}' leaked onto ${harness.repo.branch}`,
    );

    // (d) the full settlement contract still holds for whichever non-success
    //     family this actually lands in. The family is DERIVED from the
    //     observed verdict rather than predicted, because documenting the real
    //     settlement is the point of this scenario — but an unclassifiable
    //     verdict is still a hard failure.
    const expectation = ['partial', 'evidence_incomplete'].includes(String(verdict))
      ? 'partial'
      : String(verdict) === 'failed'
        ? 'failed'
        : ['cancelled', 'superseded'].includes(String(verdict))
          ? 'cancelled'
          : null;
    assert.ok(
      expectation,
      `Scenario G settled with an unclassified verdict '${verdict}' (status '${status}'). `
      + 'It is not a success, but it belongs to no known non-success family either.\n'
      + `row=${JSON.stringify(row)}`,
    );
    const { advisory } = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: item.id,
      variant: item.variant,
      expectation,
      expectedFile: item.stubFile,
      logs: harness.logs,
    });
    if (advisory.length) process.stderr.write(`SCENARIO_G_ADVISORY ${advisory.join(' | ')}\n`);
    await assertNoRealProviderLaunched(harness);
    assert.ok(settledRow, 'Scenario G: settlement row missing');
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
});

// ── Scenario H — respawn adoption ───────────────────────────────────────────
//
// The 8/17 production incident: two agents finished their work, and their rows
// never settled across a server respawn. This reproduces the shape exactly.
//
// Sequence:
//   1. two report-then-park runs commit and emit their reports in-stream
//   2. wait until BOTH rows carry report_seen_at — i.e. the pipeline has really
//      ingested the report and the only thing left is settlement
//   3. taskkill /F the server PID (NOT /T — the agent PTY grandchildren must
//      survive; that is the production shape: Orbit dies, agents keep running)
//   4. start a new server generation against the SAME ORBIT_CONFIG_DIR
//   5. both adopted rows must settle inside a generous bound
//
// A failure here is a reproduced defect, not a harness bug, PROVIDED step 2
// succeeded — which the harness verifies before it kills anything.

const RESPAWN_ROWS = 2;
// Each attempt costs up to (240s report wait + 300s adoption wait + startup), so
// three of them do not fit in a single node:test timeout comfortably. The count
// is therefore tunable: run with ORBIT_PIPELINE_ACCEPTANCE_RESPAWN_ATTEMPTS=1 to
// characterize one failure in isolation.
const RESPAWN_ATTEMPTS = Math.max(
  1,
  Number.parseInt(process.env.ORBIT_PIPELINE_ACCEPTANCE_RESPAWN_ATTEMPTS || '3', 10) || 3,
);

/** Render one attempt's forensics. Emitted immediately so a suite-level timeout
 *  can never swallow the evidence. */
function renderRespawnFailure(failure) {
  return [
    `--- Scenario H attempt ${failure.attempt} ---`,
    failure.harnessError ? `HARNESS ERROR: ${failure.harnessError}` : '',
    `queued=${JSON.stringify(failure.queued)} unsettled=${JSON.stringify(failure.unsettled)} `
    + `settledBeforeKill=${JSON.stringify(failure.preKillSettled || [])} `
    + `adoptionElapsedMs=${failure.adoptionElapsedMs}`,
    `timeline:\n${(failure.timeline || []).join('\n')}`,
    `DB rows:\n${JSON.stringify(failure.rows, null, 2)}`,
    `wedge evidence:\n${(failure.evidence || []).join('\n\n')}`,
    `--- server generation 1 stdout tail ---\n${failure.generation1LogTail}`,
    `--- server generation 2 stdout tail ---\n${failure.generation2LogTail}`,
    `--- orbit.log tail (both generations) ---\n${failure.orbitLogTail}`,
  ].filter(Boolean).join('\n');
}

async function runRespawnAdoption(attempt) {
  const harness = await startHarness({ label: `v2-h${attempt}` });
  const t0 = Date.now();
  const timeline = [];
  const mark = note => timeline.push(`+${Date.now() - t0}ms ${note}`);
  try {
    const queued = [];
    for (let index = 0; index < RESPAWN_ROWS; index += 1) {
      queued.push(await enqueue(harness.baseUrl, {
        variant: 'report-then-park',
        hangMs: PARK_STUB_HANG_MS,
      }));
    }
    for (const item of queued) await approve(harness.baseUrl, item.id);
    mark(`approved ${queued.map(item => `q${item.id}`).join(',')}`);

    // (2) Both agents have finished and their reports have been INGESTED. If we
    //     cannot get here the scenario is void — nothing was adopted.
    await waitFor(async () => {
      const rows = queued.map(item => durableSnapshot(harness.configDir, item.id).row);
      if (rows.some(row => !row)) return null;
      return rows.every(row => row.report_seen_at) ? rows : null;
    }, {
      timeoutMs: 240_000,
      description: 'Scenario H: both agents report and the pipeline ingests both reports',
      logs: harness.logs,
    });
    mark('both reports ingested (report_seen_at set)');

    const preKill = queued.map(item => durableSnapshot(harness.configDir, item.id).row);
    // A row that already settled before the kill teaches nothing about adoption.
    const preKillSettled = preKill.filter(row => SETTLED_STATUSES.has(lower(row.status)));

    // (3) Kill ONLY the server. Agents stay alive and parked.
    const killedPid = await harness.killServerHard();
    mark(`server generation 1 (pid ${killedPid}) SIGKILLed`);
    const generation1Log = harness.generations[0].output;
    await sleep(2000);

    // (4) New server, same config dir, same repository.
    await harness.respawn();
    mark(`server generation 2 up at ${harness.baseUrl}`);

    // (5) Adoption must settle both rows.
    const settleStartedAt = Date.now();
    const unsettled = [];
    const deadline = Date.now() + ADOPTION_SETTLE_TIMEOUT_MS;
    const remaining = new Map(queued.map(item => [item.id, item]));
    while (remaining.size > 0 && Date.now() < deadline) {
      for (const id of [...remaining.keys()]) {
        const row = durableSnapshot(harness.configDir, id).row;
        if (row && SETTLED_STATUSES.has(lower(row.status))) {
          mark(`q${id} settled status=${lower(row.status)} verdict=${lower(row.verdict)}`);
          remaining.delete(id);
        }
      }
      if (remaining.size > 0) await sleep(1000);
    }
    const adoptionElapsedMs = Date.now() - settleStartedAt;
    for (const id of remaining.keys()) unsettled.push(id);

    const evidence = [];
    for (const id of unsettled) {
      evidence.push((await captureWedgeEvidence(harness, id, { label: `scenario-h attempt ${attempt}` })).text);
    }
    const orbitLog = await readFile(path.join(harness.configDir, 'orbit.log'), 'utf8').catch(() => '');

    const result = {
      attempt,
      ok: unsettled.length === 0,
      adoptionElapsedMs,
      queued: queued.map(item => item.id),
      preKillSettled: preKillSettled.map(row => row.id),
      unsettled,
      timeline,
      rows: queued.map(item => durableSnapshot(harness.configDir, item.id).row),
      evidence,
      generation1LogTail: generation1Log.slice(-6000),
      generation2LogTail: harness.generations[1]?.output?.slice(-6000) || '',
      orbitLogTail: orbitLog.slice(-16000),
    };

    if (result.ok) {
      // Only a genuinely clean adoption gets the full contract applied; a
      // failure is characterized rather than re-asserted.
      for (const item of queued) {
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
      await assertNoRealProviderLaunched(harness);
    }
    return result;
  } catch (error) {
    return {
      attempt,
      ok: false,
      harnessError: String(error?.stack || error),
      timeline,
      queued: [],
      unsettled: [],
      evidence: [],
      generation1LogTail: harness.generations[0]?.output?.slice(-6000) || '',
      generation2LogTail: harness.generations[1]?.output?.slice(-6000) || '',
      orbitLogTail: await readFile(path.join(harness.configDir, 'orbit.log'), 'utf8')
        .then(text => text.slice(-16000)).catch(() => ''),
    };
  } finally {
    await harness.stop();
  }
}

test('Scenario H — rows adopted across a server respawn still settle', {
  timeout: 3_600_000,
}, async () => {
  const results = [];
  // One clean pass is a PASS. A failure is characterized across repeated runs so
  // the repro rate is measured rather than guessed.
  for (let attempt = 1; attempt <= RESPAWN_ATTEMPTS; attempt += 1) {
    const result = await runRespawnAdoption(attempt);
    results.push(result);
    process.stderr.write(
      `SCENARIO_H_ATTEMPT ${attempt} ok=${result.ok} `
      + `adoptionElapsedMs=${result.adoptionElapsedMs} queued=${JSON.stringify(result.queued)} `
      + `unsettled=${JSON.stringify(result.unsettled)}\n`
      + `SCENARIO_H_TIMELINE ${attempt}\n${(result.timeline || []).join('\n')}\n`,
    );
    // Flush the forensics for THIS attempt now. A suite-level timeout during a
    // later attempt must not be able to destroy evidence already collected.
    if (!result.ok) {
      process.stderr.write(`SCENARIO_H_EVIDENCE_BEGIN ${attempt}\n${renderRespawnFailure(result)}\nSCENARIO_H_EVIDENCE_END ${attempt}\n`);
    }
    if (result.ok) break;
  }

  const failures = results.filter(result => !result.ok);
  if (failures.length === 0) {
    process.stderr.write(`SCENARIO_H_RESULT PASS after ${results.length} attempt(s)\n`);
    return;
  }

  assert.fail(
    `Scenario H reproduced the respawn-adoption wedge: ${failures.length}/${results.length} runs failed `
    + `(repro rate ${failures.length}/${results.length}). Rows whose agents had already reported did not `
    + `settle within ${ADOPTION_SETTLE_TIMEOUT_MS}ms of a new server generation adopting them. `
    + 'Per-attempt forensics were already emitted above between SCENARIO_H_EVIDENCE_BEGIN/END markers.',
  );
});

// ── Scenario I — accumulated state across two waves ─────────────────────────

async function runWave(harness, waveLabel) {
  const startedAt = Date.now();
  const queued = [];
  for (let index = 0; index < 3; index += 1) {
    queued.push(await enqueue(harness.baseUrl, { variant: 'plain' }));
  }
  for (const item of queued) await approve(harness.baseUrl, item.id);

  await waitFor(async () => {
    const rows = await Promise.all(queued.map(item => settled(harness.baseUrl, item.id)));
    return rows.every(Boolean) ? rows : null;
  }, {
    timeoutMs: 240_000,
    description: `Scenario I ${waveLabel}: all three rows settle`,
    logs: harness.logs,
  });
  const elapsedMs = Date.now() - startedAt;

  const advisory = [];
  const integrated = new Set();
  for (const item of queued) {
    const result = await assertSettledRow({
      configDir: harness.configDir,
      repo: harness.repo,
      rowId: item.id,
      variant: `${waveLabel}:${item.variant}`,
      expectation: 'success',
      expectedFile: item.stubFile,
      logs: harness.logs,
    });
    advisory.push(...result.advisory);
    integrated.add(lower(result.snapshot.row.integrated_commit_hash));
  }
  assert.equal(
    integrated.size, 3,
    `Scenario I ${waveLabel}: expected 3 distinct integrated commits, got ${[...integrated]}`,
  );

  // Run worktrees are torn down asynchronously after settlement, so a snapshot
  // taken the instant a row settles cannot distinguish "cleanup is in flight"
  // from "cleanup never happened". Give teardown a bounded grace window; what
  // survives it is residue, not lag.
  const ownRunDirs = queued.map(item => `run-q${item.id}`);
  const graceDeadline = Date.now() + WORKTREE_CLEANUP_GRACE_MS;
  let worktrees = await worktreeResidue(harness.repo.work);
  while (Date.now() < graceDeadline && ownRunDirs.some(name => worktrees.includes(name))) {
    await sleep(2000);
    worktrees = await worktreeResidue(harness.repo.work);
  }

  const residue = {
    pool: poolResidue(harness.configDir).filter(entry => entry.owner_queue_row_id != null),
    publication: (await publicationEntries(harness.repo.work))
      .filter(entry => ['queued', 'publishing', 'retry_pending'].includes(entry.state)),
    worktrees,
    ownLeaked: ownRunDirs.filter(name => worktrees.includes(name)),
  };
  return {
    queued, elapsedMs, advisory, residue, ownRunDirs,
    head: await git(harness.repo.work, 'rev-parse', 'HEAD'),
  };
}

test('Scenario I — a second batch settles as cleanly as the first, with no residue', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({ label: 'v2-i' });
  try {
    const waveOne = await runWave(harness, 'wave-1');
    process.stderr.write(
      `SCENARIO_I_WAVE1 elapsedMs=${waveOne.elapsedMs} rows=${JSON.stringify(waveOne.queued.map(i => i.id))} `
      + `residue=${JSON.stringify(waveOne.residue)}\n`,
    );

    const waveTwo = await runWave(harness, 'wave-2');
    process.stderr.write(
      `SCENARIO_I_WAVE2 elapsedMs=${waveTwo.elapsedMs} rows=${JSON.stringify(waveTwo.queued.map(i => i.id))} `
      + `residue=${JSON.stringify(waveTwo.residue)}\n`,
    );

    // No cross-batch residue: nothing owned, nothing mid-publication.
    assert.deepEqual(
      waveTwo.residue.pool, [],
      `Scenario I: wave 2 left owned dependency-pool slots: ${JSON.stringify(waveTwo.residue.pool)}`,
    );
    assert.deepEqual(
      waveTwo.residue.publication, [],
      `Scenario I: wave 2 left unsettled publication entries: ${JSON.stringify(waveTwo.residue.publication)}`,
    );
    // Cross-batch residue proper: no run worktree belonging to a WAVE 1 row may
    // still exist once wave 2 has settled. Wave 2's own directories are allowed
    // to be mid-teardown and are reported as advisory instead.
    const waveOneLeaked = waveOne.ownRunDirs.filter(name => waveTwo.residue.worktrees.includes(name));
    assert.deepEqual(
      waveOneLeaked, [],
      `Scenario I: wave 1 run worktrees survived an entire second batch plus a `
      + `${WORKTREE_CLEANUP_GRACE_MS}ms cleanup grace window: ${JSON.stringify(waveOneLeaked)}\n`
      + `wave1 residue=${JSON.stringify(waveOne.residue.worktrees)}\n`
      + `wave2 residue=${JSON.stringify(waveTwo.residue.worktrees)}`,
    );
    if (waveTwo.residue.ownLeaked.length) {
      process.stderr.write(
        `SCENARIO_I_ADVISORY wave-2 run worktrees still present after `
        + `${WORKTREE_CLEANUP_GRACE_MS}ms: ${JSON.stringify(waveTwo.residue.ownLeaked)}\n`,
      );
    }

    // Wave 2 must not be materially slower than wave 1: a server that degrades
    // with accumulated state is exactly what this scenario exists to catch.
    assert.equal(
      waveTwo.elapsedMs <= waveOne.elapsedMs * 3 + 60_000, true,
      `Scenario I: wave 2 (${waveTwo.elapsedMs}ms) degraded badly against wave 1 (${waveOne.elapsedMs}ms)`,
    );

    // Six distinct commits landed on the canonical branch.
    const landed = await git(
      harness.repo.work, 'rev-list', '--count', `${harness.repo.baseline}..${waveTwo.head}`,
    );
    assert.equal(
      Number(landed) >= 6, true,
      `Scenario I: expected at least 6 commits on ${harness.repo.branch}; got ${landed}\n`
      + await git(harness.repo.work, 'log', '--oneline', '-15'),
    );

    await assertNoRealProviderLaunched(harness);
    const advisory = [...waveOne.advisory, ...waveTwo.advisory];
    if (advisory.length) process.stderr.write(`SCENARIO_I_ADVISORY ${advisory.join(' | ')}\n`);
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
});

// ── Scenario J — dead-run boot recovery must consult the evidence it holds ───
//
// The 2026-08-19 production specimen. Orbit was closed for two days; blc rows
// q10748/q10749 were still marked `running` with their agents long dead. On the
// next boot BOTH were settled status=failed / report_status='Failed' with
//
//   "Recovered stalled running row: no live agent process and no recent output
//    activity"
//
// while their work was, at that very moment, sitting in run sandboxes on
// orbit/agy/q10748-* and ALREADY present on the canonical branch patch-
// identically (`git cherry` '-') because an operator had landed it.
//
// Nothing about that verdict was true, and nothing about it was necessary: the
// rows carried persisted report evidence, their run branches held the commits,
// and canonical held the content. The boot writer simply never looked.
//
// PRODUCTION-SHAPE NOTE — why this is the nearest equivalent, not the literal
// specimen. The blc runs executed in run-SANDBOX mode: `~/.orbit/run-sandboxes/
// <slug>/q<N>-<token>` on `orbit/agy/q<N>-<token>` branches (src/antigravity-
// isolation.js:56,207-209). Sandbox mode is selected by ONE thing — the resolved
// runner being `antigravity` (src/server.js:4187) — and this harness poisons the
// `agy` CLI to a hard exit 91 so a real provider launch is a detectable failure
// rather than a silent fallback. Enabling sandbox mode here would mean changing
// production runner selection to accommodate a test, so the scenario instead
// reproduces the shape that actually carries the defect: agent dead + server
// dead + report evidence persisted + the committed work living on the run
// branch, with the row's activity clock aged to the specimen's two days. The
// isolation flavour (run-sandbox vs .worktrees/run-qN) is not what the boot
// writer inspects — it inspects nothing at all.
//
// WHICH dead run, precisely. A row that reached boot carrying an INGESTED
// report already settles honestly today — measured, not assumed: the canonical
// verdict writer refuses the blind boot `failed` when durable report evidence
// contradicts it, and the evidence-aware sweep then lands the run branch. The
// shape that still lies is the one where the agent committed and died before
// any report existed, so the row carries NO report evidence at all and the only
// proof of work is git. That is what these arms build, and it is why the stub
// variant is `commit-then-park-silently` rather than `report-then-park`.
//
// Two arms, each its own server and its own single row, because a row that
// settles before the kill teaches nothing about boot.
//
//   branch  the run branch holds the committed work; canonical does not
//   landed  an operator landed the same content on canonical under a DIFFERENT
//           hash AND an untagged message, so `git cherry` says '-' while
//           Orbit's own #N commit attribution finds nothing — the specimen
//
// Neither may settle as `failed`.

const DEAD_RUN_STALE_AGE_MS = 48 * 60 * 60 * 1000;
const DEAD_RUN_SETTLE_TIMEOUT_MS = 300_000;
const DEAD_RUN_EVIDENCE_TIMEOUT_MS = 420_000;
// Integration and publication are recorded AFTER the verdict is written, so a
// snapshot taken the instant a row settles cannot tell "integration is in
// flight" from "the work never landed". Anything still missing after this is
// silent loss, not lag.
const DEAD_RUN_DELIVERY_GRACE_MS = 90_000;
const execFileAsync = promisify(execFile);

/** The exact note the blind boot writer stamps (src/queue.js:9365). */
const BLIND_BOOT_NOTE = /no live agent process and no recent output activity/i;

const psLiteral = value => String(value).split("'").join("''");

/**
 * Kill the server AND every stub agent it launched. Scenario H deliberately
 * leaves the agents alive; this scenario is the opposite shape — in the
 * specimen the agents had been dead for two days before Orbit ever restarted.
 * The agents are matched on this harness's own scratch stub path so a
 * concurrent harness can never be caught in the sweep.
 */
async function killServerAndAgents(harness) {
  const stubPath = path.join(harness.configDir, 'pipeline-acceptance-stub-agent.mjs');
  const pid = harness.child?.pid || null;
  if (pid) {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } catch { /* already gone */ }
    await Promise.race([
      new Promise(resolve => harness.child.once('exit', resolve)),
      sleep(10_000),
    ]);
  }
  // ConPTY can reparent the agent out of the server's process tree, so /T alone
  // is not proof. Sweep by command line for this harness's stub specifically,
  // and keep sweeping: the pwsh wrapper and the agent it hosts both carry the
  // stub path, and killing one can leave the other mid-teardown for a beat.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const pids = await stubAgentPids(harness);
    if (pids.length === 0) break;
    for (const agentPid of pids) {
      try {
        await execFileAsync('taskkill', ['/PID', String(agentPid), '/T', '/F'], { windowsHide: true });
      } catch { /* already gone, or gone by the time taskkill looked */ }
    }
    await sleep(1000);
  }
  return pid;
}

/**
 * PIDs of every process for this harness whose command line names its stub.
 * `$_.ProcessId -ne $PID` is load-bearing: this query's OWN powershell process
 * carries the stub path inside its `-Command` string, so without the exclusion
 * the sweep always reports exactly one immortal "surviving agent" — itself.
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

/** Count surviving stub-agent processes for this harness. */
async function liveStubAgents(harness) {
  return (await stubAgentPids(harness)).length;
}

/**
 * Age a still-`running` row's clocks so the next boot sees the specimen's
 * two-day-old stall rather than a fresh one. This is the ONLY thing the test
 * fakes, and it fakes the passage of time, not evidence: every commit, branch
 * and report the assertions rest on was produced by the real pipeline.
 */
function backdateRunningRow(configDir, rowId, ageMs) {
  const db = new Database(path.join(configDir, 'queue.db'), { fileMustExist: true });
  try {
    const iso = new Date(Date.now() - ageMs).toISOString();
    db.prepare(`
      UPDATE prompts
         SET last_stream_activity_at = ?, updated_at = ?, started_at = COALESCE(started_at, ?)
       WHERE id = ? AND status = 'running'
    `).run(iso, iso, iso, rowId);
    return db.prepare('SELECT id, status, last_stream_activity_at FROM prompts WHERE id = ?').get(rowId);
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

function renderDeadRunRow(row) {
  const value = row || {};
  return `status=${lower(value.status)} verdict=${lower(value.verdict)} `
    + `report_status=${JSON.stringify(String(value.report_status ?? ''))} `
    + `report_seen_at=${value.report_seen_at} reported=${value.reported_commit_hash} `
    + `verified=${value.commit_verified_hash} integrated=${value.integrated_commit_hash} `
    + `error=${JSON.stringify(String(value.error ?? '').slice(0, 400))} `
    + `terminal_reason=${JSON.stringify(String(value.terminal_reason ?? '').slice(0, 600))}`;
}

/**
 * One arm. Returns a characterization rather than throwing, so a void arm
 * (the pipeline settled the row before we could reach the dead-run shape) is
 * reported as void instead of masquerading as a defect.
 *
 * @param {{label: string, landOnCanonical: boolean}} options
 */
async function runDeadRunArm({ label, landOnCanonical }) {
  const harness = await startHarness({ label: `v2-j-${label}` });
  const t0 = Date.now();
  const timeline = [];
  const mark = (note) => {
    const line = `+${Date.now() - t0}ms ${note}`;
    timeline.push(line);
    process.stderr.write(`SCENARIO_J[${label}] ${line}\n`);
  };
  const finish = extra => ({
    label, landOnCanonical, timeline, ...extra,
  });
  try {
    // (1) A real run that commits its work on its run branch and then goes
    //     silent WITHOUT ever emitting a report — the specimen shape. The row
    //     is left carrying no report evidence at all, so the only proof the run
    //     shipped is the commit on run/q<rowId>.
    const item = await enqueue(harness.baseUrl, { variant: 'commit-then-park-silently', hangMs: PARK_STUB_HANG_MS });
    await approve(harness.baseUrl, item.id);
    mark(`approved q${item.id}`);

    // (2) Wait for the WORK, not for a report: the run branch must exist and
    //     carry a commit past the baseline. There is no report to wait for and
    //     never will be.
    const runBranch = `run/q${item.id}`;
    const tip = await waitFor(async () => {
      const row = durableSnapshot(harness.configDir, item.id).row;
      if (row && SETTLED_STATUSES.has(lower(row.status))) return 'settled';
      if (!(await gitOk(harness.repo.work, 'rev-parse', '--verify', runBranch))) return null;
      const head = await git(harness.repo.work, 'rev-parse', runBranch);
      return head && head !== harness.repo.baseline ? head : null;
    }, {
      timeoutMs: DEAD_RUN_EVIDENCE_TIMEOUT_MS,
      description: `Scenario J[${label}]: the agent commits its work on ${runBranch}`,
      logs: harness.logs,
    });

    // (3) Both the server and the agents die. This is the specimen exactly:
    //     Orbit was closed, and the agents did not outlive it. Kill FIRST,
    //     inspect after — every millisecond spent reading is a millisecond the
    //     live finalizer can use to settle the row out from under the scenario.
    await killServerAndAgents(harness);
    const evidenceRow = durableSnapshot(harness.configDir, item.id).row;
    mark(`server + agents killed; run branch tip=${tip}; row ${renderDeadRunRow(evidenceRow)}`);

    if (tip === 'settled' || SETTLED_STATUSES.has(lower(evidenceRow.status))) {
      mark(`VOID — the live pipeline settled q${item.id} before the dead-run shape was reached`);
      return finish({ void: true, reason: `settled before kill (status=${lower(evidenceRow.status)})`, rowId: item.id, row: evidenceRow });
    }
    // The defining trait of this shape: NO report evidence anywhere on the row.
    // If any turned up, the run reported after all and this is a different
    // scenario (the one Scenario H covers), not the dead-run one.
    const strayEvidence = ['report_seen_at', 'reported_commit_hash', 'commit_verified_hash', 'integrated_commit_hash']
      .filter(column => String(evidenceRow?.[column] || '').trim());
    if (strayEvidence.length) {
      mark(`VOID — q${item.id} carries report evidence (${strayEvidence.join(', ')}); this is not the no-report dead-run shape`);
      return finish({ void: true, reason: `unexpected report evidence: ${strayEvidence.join(', ')}`, rowId: item.id, row: evidenceRow });
    }
    const survivors = await liveStubAgents(harness);
    mark(`surviving stub agents: ${survivors}`);
    if (survivors > 0) {
      return finish({ void: true, reason: `${survivors} stub agent(s) survived the kill`, rowId: item.id, row: evidenceRow });
    }

    // (4) Where the work lives. The `branch` arm leaves it on the run branch
    //     only. The `landed` arm has an "operator" land the same content on
    //     canonical under a DIFFERENT hash AND a message that does NOT carry
    //     the prompt's #N tag — which is what makes `git cherry` say '-' while
    //     Orbit's own #N-tagged commit attribution finds nothing. That
    //     combination is the q10748/q10749 specimen.
    let operatorLanded = null;
    let cherryMark = '';
    if (landOnCanonical) {
      await git(harness.repo.work, 'cherry-pick', '--no-commit', tip);
      await git(harness.repo.work, 'commit', '-m', 'operator landing (no prompt tag)');
      operatorLanded = await git(harness.repo.work, 'rev-parse', 'HEAD');
      cherryMark = await git(harness.repo.work, 'cherry', harness.repo.branch, runBranch);
      mark(`operator landed content as ${operatorLanded.slice(0, 12)} (run tip ${String(tip).slice(0, 12)}); git cherry => ${JSON.stringify(cherryMark)}`);
      assert.match(
        cherryMark, new RegExp(`^-\\s+${tip}`, 'im'),
        `Scenario J[${label}]: canonical does not contain the work patch-identically; got ${JSON.stringify(cherryMark)}`,
      );
      assert.notEqual(
        operatorLanded.toLowerCase(), String(tip).toLowerCase(),
        `Scenario J[${label}]: the operator landing must carry a different hash than the run commit`,
      );
    }

    // (5) Two days pass with Orbit closed.
    const aged = backdateRunningRow(harness.configDir, item.id, DEAD_RUN_STALE_AGE_MS);
    if (lower(aged?.status) !== 'running') {
      return finish({ void: true, reason: `row was not left running to be aged (status=${lower(aged?.status)})`, rowId: item.id, row: durableSnapshot(harness.configDir, item.id).row });
    }
    mark(`aged to ${DEAD_RUN_STALE_AGE_MS}ms stale`);

    // (6) Orbit boots.
    await harness.respawn();
    mark(`server generation 2 up at ${harness.baseUrl}`);

    // (7) Boot recovery gets its bound to settle the row.
    const deadline = Date.now() + DEAD_RUN_SETTLE_TIMEOUT_MS;
    let settledRow = null;
    while (Date.now() < deadline) {
      const row = durableSnapshot(harness.configDir, item.id).row;
      if (row && SETTLED_STATUSES.has(lower(row.status))) { settledRow = row; break; }
      await sleep(1000);
    }
    const finalRow = settledRow || durableSnapshot(harness.configDir, item.id).row;
    mark(`post-boot ${renderDeadRunRow(finalRow)}`);

    // Delivery, not just verdict. A `shipped` row whose work never reached the
    // canonical branch is the silent-loss shape this whole program exists to
    // remove, and a recovery that settles SHIPPED off run-branch evidence is
    // exactly where it could reappear. Integration is recorded after the
    // verdict is written, so give it a bounded grace window and then check git
    // itself: canonical must contain the run tip by ancestry OR by patch
    // identity (`git cherry` marks an equivalent commit with '-').
    const deliveryDeadline = Date.now() + DEAD_RUN_DELIVERY_GRACE_MS;
    let delivered = false;
    let deliveryProof = 'not delivered';
    while (Date.now() < deliveryDeadline) {
      if (await gitOk(harness.repo.work, 'merge-base', '--is-ancestor', tip, harness.repo.branch)) {
        delivered = true;
        deliveryProof = `ancestry: ${String(tip).slice(0, 12)} is reachable from ${harness.repo.branch}`;
        break;
      }
      const cherry = await git(harness.repo.work, 'cherry', harness.repo.branch, runBranch).catch(() => '');
      if (new RegExp(`^-\\s+${tip}`, 'im').test(cherry)) {
        delivered = true;
        deliveryProof = `patch identity: git cherry marks ${String(tip).slice(0, 12)} as already present`;
        break;
      }
      await sleep(1000);
    }
    mark(`canonical delivery: ${delivered ? deliveryProof : 'NOT DELIVERED'} (head=${await git(harness.repo.work, 'rev-parse', 'HEAD')})`);

    const orbitLog = await readFile(path.join(harness.configDir, 'orbit.log'), 'utf8').catch(() => '');
    const decisions = orbitLog.split(/\r?\n/).filter(line => (
      /stall-recovery|run-reconcile|Orphan recovery|zombie-sweep|finalize-trace|boot-evidence/i.test(line)
      && (line.includes(`q${item.id}`) || /Orphan recovery/i.test(line))
    ));

    await assertNoRealProviderLaunched(harness);
    return finish({
      void: false,
      rowId: item.id,
      runBranch,
      runBranchTip: tip,
      operatorLanded,
      cherryMark,
      settled: Boolean(settledRow),
      delivered,
      deliveryProof,
      row: finalRow,
      decisions,
      orbitLogTail: orbitLog.slice(-16000),
    });
  } catch (error) {
    throw await describeFailure(harness, error);
  } finally {
    await harness.stop();
  }
}

test('Scenario J — a dead run is not failed at boot while its evidence still exists', {
  timeout: 3_600_000,
}, async () => {
  const arms = [
    await runDeadRunArm({ label: 'branch', landOnCanonical: false }),
    await runDeadRunArm({ label: 'landed', landOnCanonical: true }),
  ];

  for (const arm of arms) {
    process.stderr.write(
      `SCENARIO_J_ARM ${arm.label} void=${Boolean(arm.void)}${arm.void ? ` reason=${arm.reason}` : ''} `
      + `settled=${arm.settled} delivered=${arm.delivered} (${arm.deliveryProof || 'n/a'}) rowId=${arm.rowId}\n`
      + `  row: ${renderDeadRunRow(arm.row)}\n`
      + `  runBranch=${arm.runBranch || 'n/a'} tip=${arm.runBranchTip || 'n/a'} `
      + `operatorLanded=${arm.operatorLanded || 'n/a'} cherry=${JSON.stringify(arm.cherryMark || '')}\n`
      + `SCENARIO_J_TIMELINE[${arm.label}]\n${arm.timeline.join('\n')}\n`
      + (arm.decisions?.length ? `SCENARIO_J_DECISIONS[${arm.label}]\n${arm.decisions.slice(-60).join('\n')}\n` : ''),
    );
  }

  const live = arms.filter(arm => !arm.void);
  assert.equal(
    live.length > 0, true,
    'Scenario J: every arm was void — the dead-run shape was never reached, so nothing was tested:\n'
    + arms.map(arm => `  ${arm.label}: ${arm.reason}`).join('\n'),
  );

  // ── the assertion this scenario exists for ────────────────────────────────
  // A run whose evidence still exists must never be called a failure.
  const lies = [];
  for (const arm of live) {
    const row = arm.row || {};
    const status = lower(row.status);
    const verdict = lower(row.verdict);
    const note = `${row.error ?? ''} ${row.terminal_reason ?? ''}`;
    const holding = arm.landOnCanonical
      ? `canonical holds the work patch-identically as ${String(arm.operatorLanded).slice(0, 12)} and `
        + `${arm.runBranch} still holds ${String(arm.runBranchTip).slice(0, 12)}`
      : `${arm.runBranch} holds the committed work ${String(arm.runBranchTip).slice(0, 12)}`;
    if (status === 'failed' || verdict === 'failed') {
      lies.push(
        `[${arm.label}] q${arm.rowId}: settled status=${status} verdict=${verdict} while ${holding}`
        + (BLIND_BOOT_NOTE.test(note) ? ' — written by the BLIND boot writer, which consulted no evidence at all' : '')
        + `\n    ${renderDeadRunRow(row)}`
        + `\n    decisions:\n      ${(arm.decisions || []).slice(-25).join('\n      ')}`,
      );
    }
  }
  assert.deepEqual(
    lies, [],
    'Scenario J: boot recovery wrote a dishonest failure verdict for a run whose evidence it still held:\n'
    + lies.join('\n'),
  );

  // The run-branch arm holds unambiguous, row-keyed git truth: a #N-tagged
  // commit on run/q<rowId>, landable without conflict and reachable from
  // nowhere else. It must actually SETTLE, and settle as a success.
  const branchArm = live.find(arm => !arm.landOnCanonical);
  if (branchArm) {
    assert.equal(
      branchArm.settled, true,
      `Scenario J[branch]: q${branchArm.rowId} never settled within ${DEAD_RUN_SETTLE_TIMEOUT_MS}ms of boot even `
      + `though ${branchArm.runBranch} held its committed work: ${renderDeadRunRow(branchArm.row)}\n`
      + `decisions:\n${(branchArm.decisions || []).slice(-40).join('\n')}`,
    );
    assert.equal(
      SUCCESS_STATUSES.has(lower(branchArm.row.status)) || SUCCESS_VERDICTS.has(lower(branchArm.row.verdict)), true,
      `Scenario J[branch]: q${branchArm.rowId} did not settle as a success despite its committed work sitting on `
      + `${branchArm.runBranch}: ${renderDeadRunRow(branchArm.row)}\n`
      + `decisions:\n${(branchArm.decisions || []).slice(-40).join('\n')}`,
    );
  }

  // A success verdict has to mean the work is on the canonical branch. Settling
  // SHIPPED off run-branch evidence and then leaving the branch unintegrated
  // would trade a dishonest failure for a dishonest success, which is worse.
  for (const arm of live) {
    const succeeded = SUCCESS_STATUSES.has(lower(arm.row?.status)) || SUCCESS_VERDICTS.has(lower(arm.row?.verdict));
    if (!succeeded) continue;
    assert.equal(
      arm.delivered, true,
      `Scenario J[${arm.label}]: q${arm.rowId} settled as a SUCCESS but its work never reached `
      + `${'the canonical branch'} — ${arm.runBranch} tip ${String(arm.runBranchTip).slice(0, 12)} is neither an `
      + `ancestor of canonical nor patch-identically present there after a ${DEAD_RUN_DELIVERY_GRACE_MS}ms grace `
      + `window. That is silent loss wearing a shipped badge.\n    ${renderDeadRunRow(arm.row)}\n`
      + `decisions:\n${(arm.decisions || []).slice(-40).join('\n')}`,
    );
  }

  const landedArm = live.find(arm => arm.landOnCanonical);
  if (landedArm && !landedArm.settled) {
    // Not a lie, but not a resolution either. Reported rather than asserted:
    // the reconciler deliberately refuses to rewrite a row's provenance from
    // patch identity (src/run-branch-reconciler.js:517-530), so this arm's
    // honest outcome is "unresolved" until that policy grows a terminal state.
    process.stderr.write(
      `SCENARIO_J_ADVISORY [landed] q${landedArm.rowId} did not settle within ${DEAD_RUN_SETTLE_TIMEOUT_MS}ms. `
      + 'It is not a dishonest failure, but it is unresolved.\n',
    );
  }
});
