// CONTRACT CHANGE, 2026-08-29 (Chris): report_status records what the AGENT
// reported and no grader rewrites it. Disagreement between the verdict and the
// agent's report is therefore MEANINGFUL, not corruption -- round 7 produced
// seven honestly demoted rows in one batch, every one of which this healer
// would have swept and re-decided from git reachability.
//
// The healer's remaining class is a stored report_status that cannot be read as
// a status at all: legacy blobs and truncated writes. Every fixture below that
// used to express "the fields disagree" now expresses "the stored value is
// unreadable", and the first test asserts the inversion directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { getDatabase } from '../src/db-driver.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  collectVerdictHealCandidates,
  healVerdictSplit,
} from '../src/verdict-heal.js';

const BLOB = 'legacy report payload that is intentionally longer than thirty-two characters';

function createFixtureDb(path = ':memory:') {
  const db = getDatabase(path);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      report_status TEXT,
      terminal_reason TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      push_confirmed_at TEXT,
      error TEXT,
      stderr TEXT,
      verdict TEXT
    )
  `);
  return db;
}

test('an agent report disagreeing with its verdict is evidence, not a candidate', () => {
  const db = createFixtureDb();
  try {
    // The round-7 q11210 shape: the agent reported Shipped and the post-publish
    // gates demoted it to partial. The report is the agent's word and survives.
    db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (1, 'orbit', '6124', 'partial', 'Shipped', 'partial')`).run();
    // Unreadable stored data is still corruption and still a candidate.
    db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (2, 'orbit', '6125', 'partial', ?, 'partial')`).run(BLOB);

    const candidates = collectVerdictHealCandidates(db);
    assert.deepEqual(candidates.map(row => row.id), [2],
      'healing a demoted row would re-decide it from git and re-invent the lying verdict');
    assert.equal(candidates[0].contradictionClass, 'partial / blob');
    assert.equal(candidates[0].blob, true);
  } finally {
    db.close();
  }
});

test('candidate normalization preserves legacy blob classification without flagging equivalent vocabulary', () => {
  const db = createFixtureDb();
  try {
    const insert = db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (?, 'orbit', ?, ?, ?, ?)`);
    insert.run(1, '1', 'completed', 'Shipped', 'shipped');
    insert.run(2, '2', 'partial', BLOB, 'partial');
    // q3 disagrees (failed verdict, Partial report) but its report is readable:
    // that is now an agent contradicting its grade, which is allowed to stand.
    insert.run(3, '3', 'failed', 'Partial', 'failed');

    const candidates = collectVerdictHealCandidates(db);
    assert.deepEqual(candidates.map(row => row.id), [2]);
    assert.equal(candidates[0].blob, true);
    assert.equal(candidates[0].contradictionClass, 'partial / blob');
  } finally {
    db.close();
  }
});

test('dry-run reports every class but refuses to propose an unproved repair', () => {
  const db = createFixtureDb();
  try {
    db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (1, 'orbit', '6124', 'partial', ?, 'partial')`).run(BLOB);

    const result = healVerdictSplit({
      db,
      dryRun: true,
      projectPathResolver: () => null,
      gitEvidenceResolver: () => null,
    });
    assert.equal(result.candidates.length, 1);
    assert.deepEqual(result.classCounts, { 'partial / blob': 1 });
    assert.equal(result.samples.length, 1);
    assert.equal(result.healedCount, 0);
    assert.equal(result.unresolved.length, 1);
    assert.equal(result.unresolved[0].kind, 'verdict_split_unproved');
    assert.equal(db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id=1').get().status, 'partial');
  } finally {
    db.close();
  }
});

test('bounded writes examine only the limit and audit the proving commit for each applied repair', () => {
  const db = createFixtureDb();
  try {
    const insert = db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (?, 'orbit', ?, 'partial', ?, 'partial')`);
    insert.run(1, '1', BLOB);
    insert.run(2, '2', BLOB);
    insert.run(3, '3', BLOB);
    const hashes = new Map([
      [1, 'a'.repeat(40)],
      [3, 'c'.repeat(40)],
    ]);
    const result = healVerdictSplit({
      db,
      dryRun: false,
      limit: 2,
      setVerdict: (id, verdict) => {
        const status = verdict === 'shipped' ? 'completed' : verdict;
        const reportStatus = verdict === 'shipped' ? 'Shipped' : verdict === 'partial' ? 'Partial' : 'Failed';
        db.prepare('UPDATE prompts SET status=?, verdict=?, report_status=? WHERE id=?')
          .run(status, verdict, reportStatus, id);
        return { changed: true };
      },
      projectPathResolver: () => 'fixture',
      gitEvidenceResolver: row => hashes.has(row.id) ? {
        hash: hashes.get(row.id),
        shortHash: hashes.get(row.id).slice(0, 7),
        remoteReachable: true,
        canonicalTip: hashes.get(row.id),
        reachableFromHead: true,
      } : null,
      now: () => '2026-08-08T00:00:00.000Z',
    });

    assert.equal(result.evaluatedCount, 2);
    assert.equal(result.healedCount, 1);
    assert.deepEqual({ ...db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id=1').get() }, {
      status: 'completed', verdict: 'shipped', report_status: 'Shipped',
    });
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id=2').get().status, 'partial');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id=3').get().status, 'partial');
    assert.deepEqual(
      { ...db.prepare('SELECT proving_commit_sha, applied FROM prompt_verdict_heal_audit WHERE prompt_row_id=1').get() },
      { proving_commit_sha: hashes.get(1), applied: 1 },
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_verdict_heal_audit').get().count, 1);
  } finally {
    db.close();
  }
});

test('a declined canonical write is audited as unresolved and the batch continues', () => {
  const db = createFixtureDb();
  try {
    const insert = db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (?, 'orbit', ?, 'completed', ?, 'shipped')`);
    for (let id = 1; id <= 3; id++) insert.run(id, String(id), BLOB);
    const hash = 'a'.repeat(40);
    const result = healVerdictSplit({
      db,
      dryRun: false,
      limit: 3,
      setVerdict: (id, verdict) => {
        if (id === 2) {
          return { changed: false, rejected: true, reason: 'git-truth-row-no-longer-eligible' };
        }
        db.prepare(`UPDATE prompts
          SET status = 'completed', verdict = ?, report_status = 'Shipped' WHERE id = ?`).run(verdict, id);
        return { changed: true };
      },
      projectPathResolver: () => 'fixture',
      gitEvidenceResolver: () => ({
        hash,
        shortHash: hash.slice(0, 7),
        remoteReachable: true,
        canonicalTip: hash,
        reachableFromHead: true,
      }),
      now: () => '2026-08-09T00:00:00.000Z',
    });

    assert.equal(result.healedCount, 2);
    assert.deepEqual(result.healed.map(row => row.id), [1, 3], 'the batch must continue after q2 declines');
    assert.deepEqual(result.unresolved.map(finding => ({
      id: finding.queueRowId,
      kind: finding.kind,
      reason: finding.reason,
    })), [{
      id: 2,
      kind: 'verdict_split_writer_declined',
      reason: 'git-truth-row-no-longer-eligible',
    }]);
    assert.deepEqual(
      { ...db.prepare(`SELECT applied, failure_detail
        FROM prompt_verdict_heal_audit WHERE prompt_row_id = 2`).get() },
      { applied: 0, failure_detail: 'git-truth-row-no-longer-eligible' },
    );
  } finally {
    db.close();
  }
});

test('a canonical writer that leaves the row inconsistent still aborts and rolls back', () => {
  const db = createFixtureDb();
  try {
    db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (1, 'orbit', '1', 'completed', ?, 'shipped')`).run(BLOB);
    const hash = 'b'.repeat(40);

    assert.throws(() => healVerdictSplit({
      db,
      dryRun: false,
      limit: 1,
      setVerdict: id => {
        db.prepare("UPDATE prompts SET report_status = 'Partial' WHERE id = ?").run(id);
        return { changed: false, rejected: true, reason: 'test-decline-after-partial-write' };
      },
      projectPathResolver: () => 'fixture',
      gitEvidenceResolver: () => ({
        hash,
        shortHash: hash.slice(0, 7),
        remoteReachable: true,
        canonicalTip: hash,
        reachableFromHead: true,
      }),
    }), /setVerdict did not leave q1 mutually consistent/);
    assert.deepEqual(
      { ...db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id = 1').get() },
      { status: 'completed', verdict: 'shipped', report_status: BLOB },
      'the inconsistent writer, the blob clear, and the pending audit roll back together',
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_verdict_heal_audit').get().count, 0);
  } finally {
    db.close();
  }
});

test('scheduled verdict-integrity scan invokes the split healer read-only and persists visible counts', () => {
  const scanner = readFileSync(new URL('../scripts/verdict-integrity-scan.mjs', import.meta.url), 'utf8');
  const scheduler = readFileSync(new URL('../src/verdict-integrity-scheduler.js', import.meta.url), 'utf8');
  assert.match(scanner, /healVerdictSplit\(\{[\s\S]*?dryRun: true/);
  assert.match(scanner, /status\.verdictHeal = \{[\s\S]*?candidateCount/);
  assert.match(scheduler, /verdict-heal dry-run candidates=/);
});

test('CLI dry-run prints class counts and bounded samples while write mode requires a limit', () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const stateRoot = mkdtempSync(join(scratchRoot, 'verdict-heal-cli-6137-'));
  const dbPath = join(stateRoot, 'queue.db');
  const projectsRoot = join(stateRoot, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  const db = createFixtureDb(dbPath);
  try {
    writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({ projectsRoot, projects: {} }), 'utf8');
    const insert = db.prepare(`INSERT INTO prompts
      (id, project, prompt_number, status, report_status, verdict)
      VALUES (?, 'scratch6137', ?, ?, ?, ?)`);
    for (let id = 1; id <= 4; id++) insert.run(id, String(id), 'partial', BLOB, 'partial');
    insert.run(5, '5', 'failed', BLOB, 'failed');
    db.close();

    const env = { ...process.env, ORBIT_CONFIG_DIR: stateRoot, ORBIT_SANDBOX: '1' };
    // The CLI's dry-run path deliberately reads through node:sqlite (the repo's
    // better-sqlite3 binary is built for Electron), so it must be spawned on a
    // real Node. Under the Electron test runner process.execPath is
    // electron.exe-as-Node, which has no node:sqlite -- that mismatch is why
    // this subtest could only ever pass outside the runner.
    const nodeBin = process.versions.electron ? 'node' : process.execPath;
    const dryRun = spawnSync(nodeBin, [
      'scripts/heal-verdict-split.js', '--dry-run', '--db', dbPath,
    ], { cwd: process.cwd(), env, encoding: 'utf8' });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /dry-run candidates=5/);
    assert.match(dryRun.stdout, /unresolved q1 reason=Verdict fields disagree/);
    assert.match(dryRun.stdout, /class_counts=.*"failed \/ blob":1.*"partial \/ blob":4/);
    assert.match(dryRun.stdout, /sample_per_class=3/);
    assert.doesNotMatch(dryRun.stdout, /^4\tscratch6137\t4\tpartial \/ blob/m);

    const defaultRun = spawnSync(nodeBin, [
      'scripts/heal-verdict-split.js', '--db', dbPath,
    ], { cwd: process.cwd(), env, encoding: 'utf8' });
    assert.equal(defaultRun.status, 0, defaultRun.stderr);
    assert.match(defaultRun.stdout, /dry-run candidates=5/);

    const unsafeWrite = spawnSync(nodeBin, [
      'scripts/heal-verdict-split.js', '--write', '--db', dbPath,
    ], { cwd: process.cwd(), env, encoding: 'utf8' });
    assert.notEqual(unsafeWrite.status, 0);
    assert.match(unsafeWrite.stderr, /write pass requires --limit N/);

    const cleanDb = getDatabase(dbPath);
    cleanDb.exec("UPDATE prompts SET report_status = CASE status WHEN 'failed' THEN 'Failed' ELSE 'Partial' END");
    cleanDb.close();
    const zeroCandidates = spawnSync(nodeBin, [
      'scripts/heal-verdict-split.js', '--dry-run', '--db', dbPath,
    ], { cwd: process.cwd(), env, encoding: 'utf8' });
    assert.equal(zeroCandidates.status, 2);
    assert.match(zeroCandidates.stderr, /zero candidates is not proof/);
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
