// Program C phase 01 — Git-backed run-truth derivation.
//
// Each test pins one of the required cases: commit on remote; commit local-only
// with a live upstream; commit-only project with a local commit; commit on the
// run branch while the row's fields are NULL; publication confirmed after the
// fact. The last test is the performance gate.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  observeGitRunTruth,
  applyDerivedRunTruth,
  publicationSettledTerminalReason,
  runBranchNamesFor,
  namedCommitCandidates,
  readStoredRunIntegrationRows,
} from '../src/run-truth.js';

const REMOTE_COMMIT = 'a'.repeat(40);
const LOCAL_COMMIT = 'b'.repeat(40);
const RUN_BRANCH_COMMIT = 'c'.repeat(40);

/**
 * A scripted git runner. `refs` maps a ref name to the set of commits reachable
 * from it, which is exactly what `rev-list --no-walk <commits> --not <ref>`
 * needs in order to answer for a whole batch at once.
 */
function fakeGit({ branches = {}, refs = {}, missingRefs = [] } = {}) {
  const calls = [];
  const syntheticRefs = new Map();
  const localTip = 'd'.repeat(40);
  const remoteTip = 'e'.repeat(40);
  const runner = async (cwd, args, options = {}) => {
    calls.push(args.join(' '));
    if (args[0] === 'for-each-ref') {
      const lines = Object.entries(branches).map(([name, tip]) => `${name}\t${tip}`);
      return { ok: true, status: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (args[0] === 'status') return { ok: true, status: 0, stdout: '', stderr: '' };
    if (args[0] === 'fetch') return { ok: true, status: 0, stdout: '', stderr: '' };
    if (args[0] === 'remote') return { ok: true, status: 0, stdout: 'fixture://origin', stderr: '' };
    if (args[0] === 'ls-remote') {
      const remote = args[3];
      const remoteRef = args[4];
      const branch = String(remoteRef || '').replace(/^refs\/heads\//, '');
      const trackingRef = `refs/remotes/${remote}/${branch}`;
      if (missingRefs.includes(trackingRef)) return { ok: false, status: 2, stdout: '', stderr: 'unknown revision' };
      syntheticRefs.set(remoteTip, new Set(refs[trackingRef] || []));
      return { ok: true, status: 0, stdout: `${remoteTip}\t${remoteRef}\n`, stderr: '' };
    }
    if (args[0] === 'rev-parse') {
      const ref = String(args[2] || '').replace(/\^\{commit\}$/, '');
      if (missingRefs.includes(ref)) return { ok: false, status: 128, stdout: '', stderr: 'unknown revision' };
      return { ok: true, status: 0, stdout: 'deadbeef', stderr: '' };
    }
    if (args[0] === 'cat-file' && args[1].startsWith('--batch-check')) {
      const inputs = String(options.input || '').trim().split(/\r?\n/).filter(Boolean);
      const lines = inputs.map(input => {
        const object = input.replace(/\^\{commit\}$/, '');
        if (object === 'refs/heads/master') {
          if (missingRefs.includes(object)) return `${input} missing`;
          syntheticRefs.set(localTip, new Set(refs[object] || []));
          return `${localTip} commit`;
        }
        if (syntheticRefs.has(object) || /^[0-9a-f]{40}$/i.test(object)) return `${object} commit`;
        return `${input} missing`;
      });
      return { ok: true, status: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (args[0] === 'rev-list') {
      const notAt = args.indexOf('--not');
      const commits = args.slice(2, notAt);
      const ref = args[notAt + 1];
      const reachable = syntheticRefs.get(ref) || new Set(refs[ref] || []);
      return { ok: true, status: 0, stdout: commits.filter(c => !reachable.has(c)).join('\n'), stderr: '' };
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  runner.calls = calls;
  return runner;
}

// better-sqlite3 is the Electron-runtime binding these tests run under; the
// bundled Node 20 has no node:sqlite.
const Database = createRequire(import.meta.url)('better-sqlite3');

function memoryDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, verdict TEXT,
    metadata TEXT, terminal_reason TEXT, expected_outcome TEXT,
    run_commit_hash TEXT, integrated_commit_hash TEXT, commit_verified_hash TEXT,
    reported_commit_hash TEXT, integration_push_state TEXT, push_confirmed_at TEXT,
    push_error TEXT, verdict_evidence TEXT
  )`);
  return db;
}

function insert(db, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO prompts (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
    .run(...columns.map(key => row[key]));
}

const PUSH_UPSTREAM = { orbit: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };
const COMMIT_ONLY = { hereforit: { mode: 'commit-only', remote: 'origin', branch: 'master' } };

test('commit on remote: a push-upstream row derives published', async () => {
  const runGit = fakeGit({
    branches: { 'run/q1': REMOTE_COMMIT },
    refs: { 'refs/heads/master': [REMOTE_COMMIT], 'refs/remotes/origin/master': [REMOTE_COMMIT] },
  });
  const { observations } = await observeGitRunTruth({
    rows: [{ id: 1, project: 'orbit', integrated_commit_hash: REMOTE_COMMIT, canonical_ref: 'refs/heads/master' }],
    projectRoots: { orbit: '/repo' }, policies: PUSH_UPSTREAM, runGit,
  });
  assert.equal(observations[0].publicationRequired, true);
  assert.equal(observations[0].onRemote, true);
  assert.equal(observations[0].published, true);
});

test('commit local-only with a live upstream: derivation says not published', async () => {
  const runGit = fakeGit({
    branches: { 'run/q2': LOCAL_COMMIT },
    // The upstream ref RESOLVES (live), it simply does not contain the commit.
    refs: { 'refs/heads/master': [LOCAL_COMMIT], 'refs/remotes/origin/master': [] },
  });
  const { observations } = await observeGitRunTruth({
    rows: [{ id: 2, project: 'orbit', integrated_commit_hash: LOCAL_COMMIT, canonical_ref: 'refs/heads/master' }],
    projectRoots: { orbit: '/repo' }, policies: PUSH_UPSTREAM, runGit,
  });
  assert.equal(observations[0].onCanonical, true);
  assert.equal(observations[0].onRemote, false);
  assert.equal(observations[0].published, false, 'push-upstream needs the remote');

  // Derivation wins: a stored `pushed` claim is corrected, not trusted.
  const db = memoryDb();
  insert(db, {
    id: 2, project: 'orbit', status: 'completed', verdict: 'shipped',
    integrated_commit_hash: LOCAL_COMMIT, integration_push_state: 'pushed',
    push_confirmed_at: '2026-08-17T00:00:00.000Z',
  });
  const rowed = observations.map(o => ({ ...o, row: db.prepare('SELECT * FROM prompts WHERE id=2').get() }));
  const corrections = applyDerivedRunTruth({ db, observations: rowed });
  assert.equal(corrections.length, 1);
  const after = db.prepare('SELECT * FROM prompts WHERE id=2').get();
  assert.equal(after.integration_push_state, 'integrated-awaiting-push');
  assert.equal(after.push_confirmed_at, null);
});

test('commit-only project: a local integrated commit IS shipped, with no remote asked about', async () => {
  const runGit = fakeGit({
    branches: { 'run/q3': LOCAL_COMMIT },
    refs: { 'refs/heads/master': [LOCAL_COMMIT] },
    missingRefs: ['refs/remotes/origin/master'],
  });
  const { observations } = await observeGitRunTruth({
    rows: [{ id: 3, project: 'hereforit', integrated_commit_hash: LOCAL_COMMIT, canonical_ref: 'refs/heads/master' }],
    projectRoots: { hereforit: '/repo' }, policies: COMMIT_ONLY, runGit,
  });
  assert.equal(observations[0].publicationRequired, false);
  assert.equal(observations[0].published, true, 'local canonical containment is delivery under commit-only');
  assert.ok(!runGit.calls.some(call => call.startsWith('fetch')), 'commit-only must not fetch');
  assert.ok(!runGit.calls.some(call => call.includes('refs/remotes/')), 'commit-only must not query a remote ref');

  const db = memoryDb();
  insert(db, { id: 3, project: 'hereforit', status: 'completed', integrated_commit_hash: LOCAL_COMMIT });
  const rowed = observations.map(o => ({ ...o, row: db.prepare('SELECT * FROM prompts WHERE id=3').get() }));
  applyDerivedRunTruth({ db, observations: rowed });
  const after = db.prepare('SELECT * FROM prompts WHERE id=3').get();
  assert.equal(after.integration_push_state, 'not-required');
  assert.ok(after.push_confirmed_at, 'a settled publication is always stamped');
});

test('commit on the run branch while the row fields are NULL: attribution is derived, not denied', async () => {
  // Mirrors q10728/#6505: an Antigravity run branch whose name the row never
  // recorded, and a terminal reason that names the commit while the columns say
  // nothing landed.
  const db = memoryDb();
  insert(db, {
    id: 10728, project: 'orbit', prompt_number: '6505', status: 'failed', verdict: 'failed',
    run_commit_hash: null, integrated_commit_hash: null, commit_verified_hash: null,
    metadata: JSON.stringify({ worktreeRunOwnership: { runBranch: 'run/q10728' } }),
    terminal_reason: JSON.stringify({
      state: 'FAILED',
      headline: `Attributed commit ${RUN_BRANCH_COMMIT.slice(0, 12)} at process exit`,
      evidence: { commit: RUN_BRANCH_COMMIT },
    }),
  });
  const row = db.prepare('SELECT * FROM prompts WHERE id=10728').get();

  assert.deepEqual(namedCommitCandidates(row), [RUN_BRANCH_COMMIT]);
  assert.deepEqual(
    runBranchNamesFor(row, ['master', 'run/q10728', 'orbit/agy/q10728-4c397ca1-657']),
    ['run/q10728', 'orbit/agy/q10728-4c397ca1-657'],
    'the token match finds the isolation branch the row never named',
  );

  const runGit = fakeGit({
    branches: { master: REMOTE_COMMIT, 'orbit/agy/q10728-4c397ca1-657': RUN_BRANCH_COMMIT },
    refs: { 'refs/heads/master': [REMOTE_COMMIT], 'refs/remotes/origin/master': [REMOTE_COMMIT] },
  });
  const { observations } = await observeGitRunTruth({
    rows: [{ ...row, canonical_ref: 'refs/heads/master' }],
    projectRoots: { orbit: '/repo' }, policies: PUSH_UPSTREAM, runGit,
  });
  assert.equal(observations[0].attributedCommit, RUN_BRANCH_COMMIT);
  assert.equal(observations[0].attributedBranch, 'orbit/agy/q10728-4c397ca1-657');
  assert.equal(observations[0].attributionIsUnintegrated, true);

  const rowed = observations.map(o => ({ ...o, row }));
  const corrections = applyDerivedRunTruth({ db, observations: rowed });
  const after = db.prepare('SELECT * FROM prompts WHERE id=10728').get();
  assert.equal(after.run_commit_hash, RUN_BRANCH_COMMIT, 'the row stops reading work-free');
  assert.equal(after.commit_verified_hash, RUN_BRANCH_COMMIT);
  assert.equal(after.verdict, 'failed', 'a record correction never re-judges the run');
  assert.ok(corrections.some(c => c.field === 'run_commit_hash'));
});

test('publication confirmed after the fact: the frozen reason is re-derived and the stamp lands', async () => {
  const db = memoryDb();
  insert(db, {
    id: 10732, project: 'orbit', prompt_number: '1159', status: 'completed', verdict: 'shipped',
    integrated_commit_hash: REMOTE_COMMIT, integration_push_state: 'pushed', push_confirmed_at: null,
    terminal_reason: JSON.stringify({
      state: 'REMOTE_STATUS_UNKNOWN',
      headline: 'Publication not confirmed; delivery is recorded',
      evidence: { integratedCommit: REMOTE_COMMIT, claimedVerdict: 'shipped' },
    }),
  });
  const runGit = fakeGit({
    branches: { master: REMOTE_COMMIT },
    refs: { 'refs/heads/master': [REMOTE_COMMIT], 'refs/remotes/origin/master': [REMOTE_COMMIT] },
  });
  const row = db.prepare('SELECT * FROM prompts WHERE id=10732').get();
  const { observations } = await observeGitRunTruth({
    rows: [{ ...row, canonical_ref: 'refs/heads/master' }],
    projectRoots: { orbit: '/repo' }, policies: PUSH_UPSTREAM, runGit,
  });
  applyDerivedRunTruth({ db, observations: observations.map(o => ({ ...o, row })) });

  const after = db.prepare('SELECT * FROM prompts WHERE id=10732').get();
  assert.ok(after.push_confirmed_at, 'pushed without a stamp is the row disagreeing with itself');
  const reason = JSON.parse(after.terminal_reason);
  assert.equal(reason.state, 'SHIPPED');
  assert.ok(!/not confirmed/i.test(reason.headline), reason.headline);
  assert.equal(reason.evidence.publicationDerivation.supersededState, 'REMOTE_STATUS_UNKNOWN',
    'the earlier observation is preserved as evidence, not erased');
  assert.equal(reason.evidence.claimedVerdict, 'shipped', 'unrelated evidence survives');
});

test('a real failure reason is never rewritten by publication settlement', () => {
  const failure = JSON.stringify({ state: 'FAILED', headline: 'The run failed', evidence: {} });
  assert.equal(publicationSettledTerminalReason(failure, { commit: REMOTE_COMMIT }), null);
  const doubt = JSON.stringify({ state: 'COMMITTED_NOT_PUSHED', headline: 'Committed locally, not pushed' });
  assert.equal(publicationSettledTerminalReason(doubt, { commit: REMOTE_COMMIT })?.state, 'SHIPPED');
});

test('an unanswerable remote question never reads as a negative answer', async () => {
  const runGit = fakeGit({
    branches: { 'run/q9': LOCAL_COMMIT },
    refs: { 'refs/heads/master': [LOCAL_COMMIT] },
    missingRefs: ['refs/remotes/origin/master'],
  });
  const { observations } = await observeGitRunTruth({
    rows: [{ id: 9, project: 'orbit', integrated_commit_hash: LOCAL_COMMIT, canonical_ref: 'refs/heads/master' }],
    projectRoots: { orbit: '/repo' }, policies: PUSH_UPSTREAM, runGit,
  });
  assert.equal(observations[0].onRemote, null);
  assert.equal(observations[0].published, null, 'unknown is not "not published"');

  const db = memoryDb();
  insert(db, { id: 9, project: 'orbit', integrated_commit_hash: LOCAL_COMMIT, integration_push_state: 'pushed', push_confirmed_at: 'x' });
  const corrections = applyDerivedRunTruth({
    db, observations: observations.map(o => ({ ...o, row: db.prepare('SELECT * FROM prompts WHERE id=9').get() })),
  });
  assert.deepEqual(corrections, [], 'an inconclusive check corrects nothing');
});

test('PERFORMANCE GATE: git spawns scale with projects, not rows', async () => {
  const branches = {};
  const rows = [];
  for (let index = 0; index < 200; index += 1) {
    const commit = String(index).padStart(40, '0');
    branches[`run/q${index}`] = commit;
    rows.push({ id: index, project: 'orbit', integrated_commit_hash: commit, canonical_ref: 'refs/heads/master' });
  }
  const runGit = fakeGit({
    branches,
    refs: { 'refs/heads/master': Object.values(branches), 'refs/remotes/origin/master': Object.values(branches) },
  });
  const { observations, spawns } = await observeGitRunTruth({
    rows, projectRoots: { orbit: '/repo' }, policies: PUSH_UPSTREAM, runGit,
  });
  assert.equal(observations.length, 200);
  assert.equal(runGit.calls.length, spawns.total);
  assert.ok(spawns.total <= 8, `expected a constant per-project spawn budget, got ${spawns.total}`);
  assert.ok(spawns.total / rows.length < 0.05, 'derivation must never approach one spawn per row');
});

test('the rederive read view lives inside the run-truth accessor', () => {
  const db = memoryDb();
  insert(db, { id: 5, project: 'orbit', status: 'partial', integrated_commit_hash: LOCAL_COMMIT });
  insert(db, { id: 6, project: 'blc', status: 'partial', integrated_commit_hash: LOCAL_COMMIT });
  const all = readStoredRunIntegrationRows(db, 'git-rederive-candidates', { sinceRowId: 0, limit: 10 });
  assert.equal(all.length, 2);
  const scoped = readStoredRunIntegrationRows(db, 'git-rederive-candidates', { sinceRowId: 0, limit: 10, project: 'blc' });
  assert.deepEqual(scoped.map(r => r.id), [6]);
});
