import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  settleAdvisoryVerificationRows,
} from '../src/queue-db-maintenance.js';
import { DatabaseSync } from './helpers/sqlite.mjs';


// Board #23: the sweep PROPOSES and the caller publishes through the canonical
// verdict gate. These suites are about DISCOVERY — which rows are candidates,
// which are skipped and why, how many Git checks run, and when the sweep is
// allowed to start — so they supply a minimal publisher and leave the AUTHORITY
// contract (verdict_source / rank / write_seq / history / precedence) to
// tests/advisory-settlement-through-gate-6522.test.mjs, which asserts it against
// the real gate on a real queue database.
/** The sweep's counters, without the proposal list it now also returns. */
function counters({ settlements, ...rest } = {}) {
  return rest;
}

function fixturePublisher(db) {
  const update = db.prepare(`UPDATE prompts
       SET status = 'completed', verdict = 'shipped', terminal_reason = @terminal_reason
     WHERE id = @id`);
  return ({ id, terminalReason }) => update.run({
    id,
    terminal_reason: JSON.stringify(terminalReason),
  }).changes > 0;
}

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function reason(state = 'VERIFICATION_UNREPORTED', status = 'unreported', answered = false) {
  return JSON.stringify({
    state,
    evidence: {
      verificationState: 'verification_unreported',
      verificationChecklist: [{ item: 'fixture check', status, answered }],
    },
  });
}

test('#6358 advisory settlement treats observed verification failures as record-only', () => {
  const scratchRoot = resolve('.orbit/tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const projectRoot = mkdtempSync(`${scratchRoot}/verification-advisory-6197-`);
  const db = new DatabaseSync(':memory:');
  try {
    git(projectRoot, 'init', '-b', 'main');
    git(projectRoot, 'config', 'user.name', 'Orbit Test');
    git(projectRoot, 'config', 'user.email', 'orbit-test@example.invalid');
    writeFileSync(resolve(projectRoot, 'reachable.txt'), 'reachable\n');
    git(projectRoot, 'add', 'reachable.txt');
    git(projectRoot, 'commit', '-m', '[Orbit] fixture reachable commit');
    const reachable = git(projectRoot, 'rev-parse', 'HEAD');
    const emptyTree = execFileSync('git', ['mktree'], { cwd: projectRoot, input: '', encoding: 'utf8' }).trim();
    const unreachable = execFileSync('git', ['commit-tree', emptyTree, '-m', '[Orbit] fixture unreachable commit'], {
      cwd: projectRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Orbit Test',
        GIT_AUTHOR_EMAIL: 'orbit-test@example.invalid',
        GIT_COMMITTER_NAME: 'Orbit Test',
        GIT_COMMITTER_EMAIL: 'orbit-test@example.invalid',
      },
    }).trim();

    db.transaction = fn => fn;
    db.pragma = () => 0;
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      status TEXT,
      verdict TEXT,
      commit_verified_hash TEXT,
      terminal_reason TEXT
    )`);
    const insert = db.prepare(`INSERT INTO prompts
      (id, project, status, verdict, commit_verified_hash, terminal_reason)
      VALUES (?, 'orbit', 'partial', 'partial', ?, ?)`);
    insert.run(1, reachable, reason());
    insert.run(2, unreachable, reason('EVIDENCE_INCOMPLETE'));
    insert.run(3, reachable, reason('VERIFICATION_UNREPORTED', 'fail', true));
    insert.run(4, reachable, reason('VERIFICATION_UNREPORTED', 'timeout', true));
    insert.run(5, reachable, reason('VERIFICATION_UNREPORTED', 'spawn-failure', true));
    insert.run(6, reachable, '{not-json');
    insert.run(7, reachable, reason('NEEDS_RECOVERY'));
    insert.run(8, 'not-a-hash', reason());

    const first = settleAdvisoryVerificationRows(db, {
      projects: { orbit: { path: projectRoot, canonicalBranch: 'main' } },
      publishSettlement: fixturePublisher(db),
    });
    assert.deepEqual(counters(first), {
      candidates: 8,
      settled: 4,
      skippedUnreachable: 2,
      skippedFailed: 1,
      skippedUnparseable: 1,
      total: 4,
    });
    assert.deepEqual(
      db.prepare('SELECT id, status, verdict FROM prompts ORDER BY id').all().map(row => ({ ...row })),
      [
        { id: 1, status: 'completed', verdict: 'shipped' },
        { id: 2, status: 'partial', verdict: 'partial' },
        { id: 3, status: 'completed', verdict: 'shipped' },
        { id: 4, status: 'completed', verdict: 'shipped' },
        { id: 5, status: 'completed', verdict: 'shipped' },
        { id: 6, status: 'partial', verdict: 'partial' },
        { id: 7, status: 'partial', verdict: 'partial' },
        { id: 8, status: 'partial', verdict: 'partial' },
      ],
    );
    const second = settleAdvisoryVerificationRows(db, {
      projects: { orbit: { path: projectRoot, canonicalBranch: 'main' } },
      publishSettlement: fixturePublisher(db),
    });
    assert.deepEqual(counters(second), {
      candidates: 4,
      settled: 0,
      skippedUnreachable: 2,
      skippedFailed: 1,
      skippedUnparseable: 1,
      total: 0,
    });
  } finally {
    db.close();
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
