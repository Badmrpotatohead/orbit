// [Orbit] q11075 — the office-model merge deadlock.
//
// Under Section 1.6 the finalization contract tells every agent to commit its
// WORK (STEP 2), then merge the canonical branch into its own run branch and
// integrate (STEP 3), and to report "the COMMIT field stays your STEP 2 WORK
// commit, never a merge commit". Orbit's post-commit attribution, meanwhile,
// records every commit the run produces and advances commit_verified_hash to
// the newest one — which, after STEP 3, is the agent's integration MERGE.
//
// The exact-owner evidence planner then compared the row's verified commit
// (the merge) against the report's reported commit (the work commit), found
// them unequal, and refused adjudication with EXISTING_VERIFICATION_CONFLICT.
// The agent's real report had nowhere to land. Live specimen 2026-08-28:
//
//   20:23:11  47b8a38  work commit          (canary-c #32 "Add gamma scorer")
//   20:23:13  commit_verified_hash = 47b8a38
//   20:25:28  db031b4  merge master into run/q11075   -> verified advances
//   20:26:04  report arrives naming 47b8a38 -> EXISTING_VERIFICATION_CONFLICT
//   ...       row sits RUNNING, holding a slot, for THIRTY MINUTES
//   20:56:47  only the PTY finally dying let exit-time recovery settle it
//
// q11073 hit the identical refusal. The 180s quiet-PTY fallback rescued q11073
// and q11074 but never fired for q11075, whose TUI kept repainting — so the
// stall is unbounded whenever the agent idles at an interactive prompt.
//
// Two hashes that are BOTH this run's own recorded commits are not a
// contradiction: they are the work commit and the merge that carried it. A
// commit this run never made still refuses, exactly as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-pty-run-commit-agreement-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;
writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: { fixture: { path: testDir } },
}));

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch {}
});

// The live q11075 hashes, kept as the leading digits so the specimen stays
// legible; each seeded run gets its own suffix because commit identity is
// globally unique in the attribution tables.
let promptCounter = 4000;
const hash = (prefix, nonce) => prefix.slice(0, 32) + nonce.toString(16).padStart(8, '0');
const WORK_PREFIX = '47b8a38b82829610eafb8dcc5137e81e1f91e08b';
const MERGE_PREFIX = 'db031b47de6e993dd7a84c53e3f8ca2f8b83a356';
const FOREIGN_PREFIX = '9999999999999999999999999999999999999999';

/**
 * Build a row in exactly the state q11075 was in at 20:26:04: RUNNING, owned by
 * a live PTY, work commit and merge commit both recorded as this run's commits,
 * and commit_verified_hash already advanced to the merge.
 */
function seedRunAtReportTime({ recordMergeAsRunCommit = true, verifiedIsForeign = false } = {}) {
  const promptNumber = String(promptCounter += 1);
  const nonce = promptCounter;
  const workCommit = hash(WORK_PREFIX, nonce);
  const mergeCommit = hash(MERGE_PREFIX, nonce);
  const foreignCommit = hash(FOREIGN_PREFIX, nonce);
  const verifiedCommit = verifiedIsForeign ? foreignCommit : mergeCommit;
  const inserted = queue.assignAndEnqueue(
    'fixture',
    `[fixture] PROMPT #${promptNumber} — office model merge deadlock fixture\ncomplexity: low`,
    null,
    'pending',
    null,
    { candidateFactory: () => promptNumber, expectedOutcome: 'commit' },
  );
  const rowId = Number(inserted?.id ?? inserted);
  const exactOwner = {
    project: 'fixture',
    ownerPid: 30000 + (promptCounter % 1000),
    ownerSessionId: `fixture--q${rowId}`,
    launchAttemptId: randomUUID(),
  };

  db.prepare(`
    UPDATE prompts
       SET status = 'running',
           verdict = NULL,
           cancelled_by_user = 0,
           owner_pid = ?,
           owner_session_id = ?,
           launch_attempt_id = ?,
           commit_verified_hash = ?,
           commit_verified_at = ?
     WHERE id = ?
  `).run(
    exactOwner.ownerPid,
    exactOwner.ownerSessionId,
    exactOwner.launchAttemptId,
    verifiedCommit,
    new Date().toISOString(),
    rowId,
  );

  const runToken = `run-${randomUUID()}`;
  const baseline = 'be63c9af96511ba74369ad60a635b21da450223a';
  const recordRunCommit = (hash, sequence) => {
    db.prepare(`
      INSERT INTO prompt_run_commits
        (queue_row_id, project, commit_hash, commit_sequence, run_branch,
         baseline_commit, run_token, launch_attempt_id, record_source, recorded_at)
      VALUES (?, 'fixture', ?, ?, ?, ?, ?, ?, 'recorded-post-commit', ?)
    `).run(
      rowId, hash, sequence, `run/q${rowId}`, baseline, runToken,
      exactOwner.launchAttemptId, new Date().toISOString(),
    );
  };
  recordRunCommit(workCommit, 1);
  if (recordMergeAsRunCommit) recordRunCommit(mergeCommit, 2);

  return { rowId, exactOwner, workCommit, mergeCommit, foreignCommit };
}

const reportFor = (commit) => ({
  status: 'Shipped',
  summary: 'Added the gamma scorer and its test while preserving existing scorers.',
  commit,
});

test('the agent report naming its WORK commit is adjudicated when the run has since merged', () => {
  const { rowId, exactOwner, workCommit } = seedRunAtReportTime();

  const result = queue.setPtyReportSignal(rowId, {
    report: reportFor(workCommit),
    exactOwner,
    broadcast: false,
  });

  assert.ok(result, 'adjudication returned nothing');
  assert.notEqual(
    result.code,
    'EXISTING_VERIFICATION_CONFLICT',
    'the work commit and the merge that carried it are the same run — this is not a contradiction',
  );
  assert.equal(result.ok, true, `adjudication refused: ${result.code || 'unknown'}`);

  const row = db.prepare('SELECT report_status, reported_commit_hash, report_seen_at FROM prompts WHERE id = ?').get(rowId);
  assert.equal(String(row.report_status || '').toLowerCase(), 'shipped');
  assert.equal(row.reported_commit_hash, workCommit, 'the WORK commit owns the report, per the contract');
  assert.ok(row.report_seen_at, 'the report must become durable so the row can settle without waiting for process death');
});

test('a commit this run never made is still refused', () => {
  const { rowId, exactOwner, foreignCommit } = seedRunAtReportTime();

  const result = queue.setPtyReportSignal(rowId, {
    report: reportFor(foreignCommit),
    exactOwner,
    broadcast: false,
  });

  assert.ok(result, 'adjudication returned nothing');
  assert.equal(result.ok, false, 'a foreign commit must never be accepted against a verified one');
  assert.equal(result.code, 'EXISTING_VERIFICATION_CONFLICT');
});

test('a verified commit outside this run still refuses the report', () => {
  const { rowId, exactOwner, workCommit } = seedRunAtReportTime({
    recordMergeAsRunCommit: false,
    verifiedIsForeign: true,
  });

  const result = queue.setPtyReportSignal(rowId, {
    report: reportFor(workCommit),
    exactOwner,
    broadcast: false,
  });

  assert.ok(result, 'adjudication returned nothing');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXISTING_VERIFICATION_CONFLICT');
});

// ── SIBLING SWEEP (parity round 2, q11116/q11117, 2026-08-29) ────────────────
//
// The first fix taught only the EXISTING_VERIFICATION_CONFLICT guard about
// office-model run commits. Its SIBLINGS compare the same identities in the
// other combinations and were left behind, so round 2 produced two LYING
// verdicts: canary-b #44 and canary-c #44 both reported "STATUS: Shipped" with
// 28 tests passing and their work landed as ancestors of master, and Orbit
// recorded them FAILED after refusing the report with VERIFIED_COMMIT_CONFLICT.
// That guard fired on six rows across the two rounds.
//
// Section 1.4's sibling-sweep rule exists for exactly this: "when a root cause
// is found in one helper, grep for every other site with the same pattern
// before closing." It was not done, and the round caught it.
test('VERIFIED_COMMIT_CONFLICT: a verified merge and a verified work commit from the SAME run agree', () => {
  const { rowId, exactOwner, workCommit } = seedRunAtReportTime();

  // Orbit verified the MERGE (the run branch tip); the agent's own report is
  // verified against its STEP 2 WORK commit, exactly as the contract requires.
  const result = queue.setPtyReportSignal(rowId, {
    report: reportFor(workCommit),
    verifiedCommitHash: workCommit,
    exactOwner,
    broadcast: false,
  });

  assert.ok(result, 'adjudication returned nothing');
  assert.notEqual(
    result.code,
    'VERIFIED_COMMIT_CONFLICT',
    'the work commit and the merge that carried it are the same run — this is the q11116/q11117 lying verdict',
  );
  assert.equal(result.ok, true, `adjudication refused: ${result.code || 'unknown'}`);

  const row = db.prepare('SELECT report_status FROM prompts WHERE id = ?').get(rowId);
  assert.equal(String(row.report_status || '').toLowerCase(), 'shipped', 'the agent said Shipped; the row must not say otherwise');
});

test('VERIFIED_COMMIT_CONFLICT still refuses a verified commit this run never made', () => {
  const { rowId, exactOwner, foreignCommit } = seedRunAtReportTime();

  const result = queue.setPtyReportSignal(rowId, {
    report: reportFor(foreignCommit),
    verifiedCommitHash: foreignCommit,
    exactOwner,
    broadcast: false,
  });

  assert.ok(result, 'adjudication returned nothing');
  assert.equal(result.ok, false, 'a commit from outside this run must never be accepted');
});
