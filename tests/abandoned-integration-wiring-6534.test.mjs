// #6534 — the abandoned-integration sweep must be WIRED, not merely written.
//
// `src/abandoned-integration-sweep.js` encoded the correct conservative policy
// on 2026-08-18 and shipped with ZERO production callers. Three days later six
// more runs stranded committed work: q10812 (failed), q10810 (failed), q10814
// (finalizing_blocked, genuine conflict), q10807 (finalizing_blocked), q10804
// (partial) and q10815 (running, and therefore correctly untouchable).
//
// These tests drive the REAL settlement janitor selection path
// (settleVerifiedDeadOwnerRows) against real Git repositories. They must not
// reimplement the predicate: a test that reasons about the SQL by hand cannot
// catch the SQL being wrong.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { ensureRunLifecycleSchema } from '../src/worktree-run-isolation.js';
import { settleVerifiedDeadOwnerRows } from '../src/worktree-recovery-spine.js';
import {
  ACTIVE_ROW_STATUSES,
  DELIBERATE_STOP_STATUSES,
} from '../src/abandoned-integration-sweep.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

// Long enough ago that any null-owner grace window has expired.
const LONG_AGO = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.hooksPath=.disabled-hooks', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ORBIT_TEST_DISABLE_GIT_HOOKS: '1',
      MEMTRACE_PRECOMMIT: 'off',
    },
  }).trim().toLowerCase();
}

/**
 * A repository plus queue database holding one isolated run whose commit never
 * reached canonical. Mirrors production exactly on the two facts that matter:
 * the lifecycle row survives cleanup with a NULL owner pid, and the row is
 * terminal.
 */
function fixture(t, {
  queueRowId,
  status,
  conflict = false,
  integrated = null,
  ownerPid = null,
  reportedHash = 'match',
} = {}) {
  const repo = mkdtempSync(join(scratchRoot, `wiring-6534-q${queueRowId}-`));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'test@orbit.local']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'shared.txt'), 'base\n');
  git(repo, ['add', '--', 'shared.txt']);
  git(repo, ['commit', '-qm', 'base']);

  const baseline = git(repo, ['rev-parse', 'head']);
  git(repo, ['switch', '-qc', `run/q${queueRowId}`]);
  if (conflict) writeFileSync(join(repo, 'shared.txt'), 'run version\n');
  else writeFileSync(join(repo, `run-work-${queueRowId}.txt`), 'stranded work\n');
  git(repo, ['add', '-A', '--']);
  git(repo, ['commit', '-qm', `[Orbit] Prompt #${queueRowId} — stranded work`]);
  const runCommit = git(repo, ['rev-parse', 'head']);

  git(repo, ['switch', '-q', 'master']);
  if (conflict) writeFileSync(join(repo, 'shared.txt'), 'canonical version\n');
  else writeFileSync(join(repo, 'canonical.txt'), 'newer canonical work\n');
  git(repo, ['add', '-A', '--']);
  git(repo, ['commit', '-qm', 'advance canonical']);
  const canonicalBefore = git(repo, ['rev-parse', 'master']);

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, content TEXT, metadata TEXT,
    status TEXT, verdict TEXT, terminal_reason TEXT,
    reported_commit_hash TEXT, commit_verified_hash TEXT, run_commit_hash TEXT,
    integrated_commit_hash TEXT, integration_method TEXT,
    owner_pid INTEGER, owner_process_started_at TEXT
  )`);
  const reported = reportedHash === 'match' ? runCommit : reportedHash;
  db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, content, metadata, status, reported_commit_hash,
     commit_verified_hash, run_commit_hash, integrated_commit_hash, owner_pid, owner_process_started_at)
    VALUES (?, 'fixture', ?, 'stranded fixture', '{}', ?, ?, ?, ?, ?, ?, NULL)`)
    .run(queueRowId, String(queueRowId), status, reported, runCommit, runCommit, integrated, ownerPid);
  ensureRunLifecycleSchema(db);
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, cleanup_error, created_at, updated_at)
    VALUES (?, 'fixture', 'cleaned', ?, ?, NULL, 'released atomically with terminal verdict', ?, ?)`)
    .run(queueRowId, JSON.stringify({
      queueRowId,
      runToken: `run-token-${queueRowId}`,
      canonicalRef: 'refs/heads/master',
      baselineCommit: baseline,
      runBranch: `run/q${queueRowId}`,
      worktreePath: join(repo, '.orbit', 'tmp', `run-q${queueRowId}`),
    }), ownerPid, LONG_AGO, LONG_AGO);

  return {
    repo,
    db,
    queueRowId,
    runCommit,
    canonicalBefore,
    project: { path: repo, canonicalBranch: 'master', completion_log: 'COMPLETION_LOG.md' },
  };
}

async function sweep(f, overrides = {}) {
  const verdicts = [];
  const result = await settleVerifiedDeadOwnerRows({
    db: f.db,
    projectRootsBySlug: { fixture: f.repo },
    projectsBySlug: { fixture: f.project },
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    completeEndedRun: (id, request) => {
      verdicts.push({ id: Number(id), verdict: 'shipped', options: request });
      f.db.prepare("UPDATE prompts SET status = 'completed', verdict = 'shipped' WHERE id = ?")
        .run(Number(id));
      return { changed: true };
    },
    log: () => {},
    // Real repositories are slow on Windows CI-grade hardware; the production
    // 30s reconciler budget is a resource limit, not part of the policy under
    // test, so these assertions never race it.
    workerBudgetMs: 180_000,
    ...overrides,
  });
  return { ...result, verdicts };
}

function persisted(f) {
  return f.db.prepare('SELECT status, verdict, integrated_commit_hash FROM prompts WHERE id = ?').get(f.queueRowId);
}

test('(a) a FAILED row whose run branch holds a clean unintegrated commit is selected and landed', async (t) => {
  const f = fixture(t, { queueRowId: 10812, status: 'failed' });
  const result = await sweep(f);

  assert.deepEqual(result.settled.map(item => item.queueRowId), [f.queueRowId],
    `a failed row with real committed work must be a landing candidate; preserved=${JSON.stringify(result.preserved)}`);
  assert.equal(git(f.repo, ['merge-base', '--is-ancestor', f.runCommit, 'master']), '',
    'the stranded commit must now be on canonical');
  const row = persisted(f);
  assert.equal(row.verdict, 'shipped');
  assert.match(String(row.integrated_commit_hash || ''), /^[0-9a-f]{40}$/);
});

test('(b) a FINALIZING_BLOCKED row whose branch applies cleanly is selected and landed', async (t) => {
  const f = fixture(t, { queueRowId: 10807, status: 'finalizing_blocked' });
  const result = await sweep(f);

  assert.deepEqual(result.settled.map(item => item.queueRowId), [f.queueRowId],
    `a finalizing_blocked row with real committed work must be a landing candidate; preserved=${JSON.stringify(result.preserved)}`);
  assert.equal(git(f.repo, ['merge-base', '--is-ancestor', f.runCommit, 'master']), '');
  assert.match(String(persisted(f).integrated_commit_hash || ''), /^[0-9a-f]{40}$/);
});

test('(c) a genuinely conflicting branch is SURFACED for review and never force-integrated', async (t) => {
  const f = fixture(t, { queueRowId: 10814, status: 'finalizing_blocked', conflict: true });
  const result = await sweep(f, {
    completeEndedRun: () => assert.fail('a conflicted branch must never settle a verdict'),
  });

  assert.equal(result.settled.length, 0, 'a conflict must never be integrated');
  const surfaced = result.preserved.find(item => Number(item.queueRowId) === f.queueRowId);
  assert.ok(surfaced, `the conflicting row must be surfaced, not silently skipped; preserved=${JSON.stringify(result.preserved)}`);
  assert.match(String(surfaced.reason || ''), /conflict|overlap|review/i,
    `surfaced reason must name the conflict, got ${JSON.stringify(surfaced)}`);
  assert.equal(git(f.repo, ['rev-parse', 'master']), f.canonicalBefore, 'canonical must be untouched');
  assert.equal(persisted(f).integrated_commit_hash, null);
});

test('(d) every live status is never touched, even with no owner pid recorded', async (t) => {
  for (const status of ACTIVE_ROW_STATUSES) {
    const f = fixture(t, { queueRowId: 10900 + ACTIVE_ROW_STATUSES.indexOf(status), status });
    const result = await sweep(f, {
      verifyOwner: async () => assert.fail(`a live '${status}' row must not even be probed for owner death`),
      completeEndedRun: () => assert.fail(`a live '${status}' row must never be settled`),
    });
    assert.equal(result.settled.length, 0, status);
    assert.equal(git(f.repo, ['rev-parse', 'master']), f.canonicalBefore, status);
    assert.equal(persisted(f).integrated_commit_hash, null, status);
    assert.equal(persisted(f).status, status, status);
  }
});

test('(e) a deliberate stop is never resurrected', async (t) => {
  for (const status of DELIBERATE_STOP_STATUSES) {
    const f = fixture(t, { queueRowId: 10950 + DELIBERATE_STOP_STATUSES.indexOf(status), status });
    const result = await sweep(f, {
      completeEndedRun: () => assert.fail(`a '${status}' row must never be settled`),
    });
    assert.equal(result.settled.length, 0, status);
    assert.equal(git(f.repo, ['rev-parse', 'master']), f.canonicalBefore, status);
    assert.equal(persisted(f).integrated_commit_hash, null, status);
  }
});

test('(f) an already-integrated row is never double-applied', async (t) => {
  const f = fixture(t, { queueRowId: 10804, status: 'partial', integrated: 'c'.repeat(40) });
  const result = await sweep(f, {
    completeEndedRun: () => assert.fail('an already-integrated row must never be re-settled'),
  });

  assert.equal(result.settled.length, 0);
  assert.equal(git(f.repo, ['rev-parse', 'master']), f.canonicalBefore);
  assert.equal(persisted(f).integrated_commit_hash, 'c'.repeat(40), 'the recorded integration must be left alone');
});

test('(g) a live owner still blocks landing on a terminal row', async (t) => {
  const f = fixture(t, { queueRowId: 10820, status: 'failed', ownerPid: 4242 });
  const result = await sweep(f, {
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    completeEndedRun: () => assert.fail('a live owner must keep its own integration'),
  });
  assert.equal(result.settled.length, 0);
  assert.equal(git(f.repo, ['rev-parse', 'master']), f.canonicalBefore);
});

test('(h) a row whose reported and verified commits disagree is never landed on that evidence', async (t) => {
  const f = fixture(t, { queueRowId: 10830, status: 'failed', reportedHash: 'f'.repeat(40) });
  const result = await sweep(f, {
    completeEndedRun: () => assert.fail('mismatched commit evidence must never settle a verdict'),
  });
  assert.equal(result.settled.length, 0);
  assert.equal(git(f.repo, ['rev-parse', 'master']), f.canonicalBefore);
});
