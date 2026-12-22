// Failed-ship audit — flag-only re-audit of terminal failed rows whose work
// is verifiably on the canonical branch (the 2026-08-19 blc OOM-kill class).
// Run via ELECTRON_RUN_AS_NODE (node:sqlite fallback keeps plain node working).

import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS,
  auditFailedShipCandidates,
  clampFailedShipAuditWindowDays,
  clearFailedShipAuditFindingsForTests,
  collectFailedShipAuditCandidates,
  getFailedShipAuditFindings,
  runFailedShipAudit,
} from '../src/failed-ship-audit.js';
import { buildNeedsYouInventory, evaluateNeedsYouAdmission } from '../src/needs-you.js';

const NOW = Date.parse('2026-08-19T12:00:00.000Z');
const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);
const HASH_C = 'c'.repeat(40);
const HASH_D = 'd'.repeat(40);

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      prompt_number TEXT,
      status TEXT,
      verdict TEXT,
      completed_at TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      terminal_reason TEXT,
      verdict_evidence TEXT
    );
    CREATE TABLE prompt_run_commits (
      id INTEGER PRIMARY KEY,
      queue_row_id INTEGER,
      run_branch TEXT
    );
  `);
  return db;
}

function insertRow(db, { id, project = 'blc', promptNumber = null, status = 'failed', verdict = 'failed', completedAt, commitVerifiedHash = null }) {
  db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, status, verdict, completed_at, commit_verified_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, project, promptNumber, status, verdict, completedAt, commitVerifiedHash);
}

test('window cap: candidates never reach further back than 7 days', () => {
  assert.equal(clampFailedShipAuditWindowDays(undefined), FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS);
  assert.equal(clampFailedShipAuditWindowDays(60), FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS);
  assert.equal(clampFailedShipAuditWindowDays(3), 3);
  assert.equal(clampFailedShipAuditWindowDays(0), FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS);

  const db = makeDb();
  insertRow(db, { id: 1, completedAt: '2026-08-18T00:00:00.000Z' });
  insertRow(db, { id: 2, completedAt: '2026-06-19T00:00:00.000Z' }); // two months old
  insertRow(db, { id: 3, completedAt: '2026-08-18T06:00:00.000Z', status: 'completed', verdict: 'shipped' });
  const candidates = collectFailedShipAuditCandidates(db, { windowDays: 90, now: () => NOW });
  assert.deepEqual(candidates.map(row => row.id), [1]);
});

test('candidate SQL joins the latest declared run branch and honors verdict-over-status', () => {
  const db = makeDb();
  insertRow(db, { id: 10, completedAt: '2026-08-18T00:00:00.000Z', verdict: null, status: 'failed' });
  db.prepare('INSERT INTO prompt_run_commits (queue_row_id, run_branch) VALUES (?, ?)').run(10, 'run/q10');
  db.prepare('INSERT INTO prompt_run_commits (queue_row_id, run_branch) VALUES (?, ?)').run(10, 'orbit/agy/q10-tok');
  // A failed status whose verdict was later corrected to shipped is NOT a candidate.
  insertRow(db, { id: 11, completedAt: '2026-08-18T00:00:00.000Z', status: 'failed', verdict: 'shipped' });
  const candidates = collectFailedShipAuditCandidates(db, { now: () => NOW });
  assert.deepEqual(candidates.map(row => [row.id, row.run_branch]), [[10, 'orbit/agy/q10-tok']]);
});

function fakeRunGit({ branches = {}, containedCommits = [] }) {
  const calls = [];
  const runGit = async (_root, args) => {
    calls.push(args);
    if (args[0] === 'for-each-ref') {
      const stdout = Object.entries(branches).map(([name, tip]) => `${name}\t${tip}`).join('\n');
      return { status: 0, stdout };
    }
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${HASH_D}\n` };
    if (args[0] === 'rev-list') {
      // rev-list --no-walk <commits> --not <ref> prints the NOT-contained subset.
      const commits = args.slice(2, args.indexOf('--not'));
      const contained = new Set(containedCommits.map(value => value.toLowerCase()));
      return { status: 0, stdout: commits.filter(commit => !contained.has(commit.toLowerCase())).join('\n') };
    }
    return { status: 1, stdout: '' };
  };
  return { runGit, calls };
}

test('flags a failed row whose verified commit is on the canonical branch', async () => {
  const { runGit, calls } = fakeRunGit({ branches: { master: HASH_D }, containedCommits: [HASH_A] });
  const row = {
    id: 10648, project: 'blc', prompt_number: '213', status: 'failed', verdict: 'failed',
    commit_verified_hash: HASH_A,
  };
  const { findings, spawns } = await auditFailedShipCandidates({
    candidates: [row],
    projects: { blc: { path: 'C:/fake/blc' } },
    runGit,
    findEquivalent: async () => { throw new Error('patch equivalence must not run when ancestry answers'); },
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'failed_ship_audit_integrated');
  assert.equal(findings[0].queueRowId, 10648);
  assert.equal(findings[0].provingCommit, HASH_A);
  assert.equal(findings[0].method, 'canonical-ancestry');
  assert.equal(findings[0].canonicalRef, 'refs/heads/master');
  assert.match(findings[0].reason, /resolve-shipped/);
  // Batched: exactly one for-each-ref + one verify + one rev-list.
  assert.deepEqual(calls.map(args => args[0]), ['for-each-ref', 'rev-parse', 'rev-list']);
  assert.equal(spawns.byProject.blc, 3);
});

test('flags a row with NO recorded commit via its surviving orbit/agy run branch', async () => {
  const { runGit } = fakeRunGit({
    branches: { master: HASH_D, 'orbit/agy/q10748-abcdef123456': HASH_B },
    containedCommits: [HASH_B],
  });
  const row = { id: 10748, project: 'blc', status: 'failed', verdict: 'failed' };
  const { findings } = await auditFailedShipCandidates({
    candidates: [row],
    projects: { blc: { path: 'C:/fake/blc' } },
    runGit,
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].provingCommit, HASH_B);
  assert.equal(findings[0].sourceBranch, 'orbit/agy/q10748-abcdef123456');
});

test('does not flag unintegrated work; bounded patch-equivalence catches cherry-picked twins', async () => {
  const { runGit } = fakeRunGit({ branches: { master: HASH_D }, containedCommits: [] });
  const rows = [
    { id: 1, project: 'blc', status: 'failed', verdict: 'failed', commit_verified_hash: HASH_A },
    { id: 2, project: 'blc', status: 'failed', verdict: 'failed', commit_verified_hash: HASH_B },
  ];
  const probes = [];
  const { findings } = await auditFailedShipCandidates({
    candidates: rows,
    projects: { blc: { path: 'C:/fake/blc' } },
    runGit,
    patchEquivalenceLimit: 1,
    findEquivalent: async (_root, commit) => {
      probes.push(commit);
      return commit === HASH_A ? HASH_C : null;
    },
  });
  // Budget of 1: only the first row was probed; its twin was found.
  assert.deepEqual(probes, [HASH_A]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].method, 'patch-equivalence');
  assert.equal(findings[0].integratedAs, HASH_C);
  assert.equal(findings[0].resolveShippedCommit, HASH_C);
});

test('spawn count scales with projects, not rows', async () => {
  const { runGit, calls } = fakeRunGit({ branches: { master: HASH_D }, containedCommits: [HASH_A] });
  const rows = Array.from({ length: 25 }, (_, index) => ({
    id: index + 1, project: 'blc', status: 'failed', verdict: 'failed', commit_verified_hash: HASH_A,
  }));
  const { spawns } = await auditFailedShipCandidates({
    candidates: rows,
    projects: { blc: { path: 'C:/fake/blc' } },
    runGit,
  });
  assert.equal(spawns.byProject.blc, 3);
  assert.equal(calls.length, 3);
});

test('runFailedShipAudit publishes findings but never touches verdict columns', async () => {
  clearFailedShipAuditFindingsForTests();
  const db = makeDb();
  insertRow(db, { id: 10648, completedAt: '2026-08-18T00:00:00.000Z', commitVerifiedHash: HASH_A, promptNumber: '213' });
  const { runGit } = fakeRunGit({ branches: { master: HASH_D }, containedCommits: [HASH_A] });
  const result = await runFailedShipAudit({
    db,
    projects: { blc: { path: 'C:/fake/blc', settings: { worktree: { canonicalBranch: 'master' } } } },
    runGit,
    now: () => NOW,
  });
  assert.equal(result.windowDays, FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS);
  assert.equal(result.findings.length, 1);
  assert.deepEqual(getFailedShipAuditFindings().map(finding => finding.queueRowId), [10648]);
  const after = db.prepare('SELECT status, verdict FROM prompts WHERE id = 10648').get();
  assert.deepEqual({ status: after.status, verdict: after.verdict }, { status: 'failed', verdict: 'failed' });
  clearFailedShipAuditFindingsForTests();
});

test('needs-you admits failed-ship-audit findings with the Resolve Shipped guidance', () => {
  const admission = evaluateNeedsYouAdmission({ policyKey: 'failed-ship-audit' });
  assert.equal(admission.admitted, true);
  assert.match(admission.reason, /Resolve Shipped/);

  const inventory = buildNeedsYouInventory({
    failedShipAuditFindings: [{
      kind: 'failed_ship_audit_integrated',
      project: 'blc',
      promptNumber: '213',
      queueRowId: 10648,
      provingCommit: HASH_A,
      method: 'canonical-ancestry',
      reason: `Row q10648 is recorded failed, but commit ${HASH_A.slice(0, 8)} is on refs/heads/master. Correct it with Resolve Shipped.`,
    }],
  });
  assert.equal(inventory.needsYou.length, 1);
  const entry = inventory.needsYou[0];
  assert.equal(entry.kind, 'failed_ship_audit_integrated');
  assert.equal(entry.queueRowId, 10648);
  assert.equal(entry.metadata.provingCommit, HASH_A);
  assert.ok(entry.actions.some(action => action.type === 'dismiss-item'));
});
