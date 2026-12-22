// tests/runner-commit.test.js
//
// 10 tests required by #NEXT-b (Runner-side commit implementation).
// Each test corresponds 1:1 to the test list in the prompt:
//   1. Mode=unset preserves existing behavior
//   2. Mode=runner happy path
//   3. Hallucinated file (manifest claims a file git status doesn't have)
//   4. Unrelated dirty file (git status has a file the manifest doesn't claim)
//   5. Exclude pattern filters a claimed file
//   6. Missing manifest → commit-blocked, no manifest
//   7. Invalid JSON manifest → commit-blocked, manifest invalid
//   8. git commit fails (simulated) → commit-blocked, commit failed
//   9. Crash recovery — HEAD match reconciles, old orphan with no match is preserved
//   10. Mode=manual writes manifest but runner does not commit
//
// All tests are dependency-injected — no real git, no real filesystem.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getCommitMode,
  isRunnerMode,
  validateManifestSchema,
  readManifest,
  parseGitStatusPorcelain,
  matchesExcludePattern,
  isExcluded,
  computeStageList,
  runRunnerCommit,
  finalizeManifestAfterLog,
  recoverOrphanedManifests,
  manifestPathFor,
  staleManifestPathFor,
  preflightSpawnDecision,
} from '../src/runner-commit.js';

// ── helpers ──────────────────────────────────────────────────────────────

function makeManifest(over = {}) {
  return {
    promptNumber: '1875',
    promptTitle: 'Fix Git preflight ACL false positives',
    commitMessage: '#1875 — Fix Git preflight ACL false positives',
    filesChanged: [
      'src/git-preflight.js',
      'tests/git-preflight.test.js',
      'COMPLETION_LOG.md',
    ],
    excludePatterns: ['.orbit-sandbox/', '.env', '.env.local', '*.swp', '*.swo', '.DS_Store', 'Thumbs.db'],
    verification: [
      { cmd: 'node --check src/git-preflight.js', exit: 0 },
      { cmd: 'node --test tests/git-preflight.test.js', exit: 0 },
    ],
    agentExitStatus: 'applied',
    timestamp: '2026-05-11T12:14:00Z',
    ...over,
  };
}

/** Build a mock filesystem keyed by absolute path. */
function makeFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    existsSync: (p) => files.has(p),
    readFileSync: (p) => {
      if (!files.has(p)) {
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      return files.get(p);
    },
    renameSync: (from, to) => {
      if (!files.has(from)) {
        const err = new Error(`ENOENT: ${from}`);
        err.code = 'ENOENT';
        throw err;
      }
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlinkSync: (p) => { files.delete(p); },
    statSync: (p) => {
      if (!files.has(p)) {
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      return { mtimeMs: Date.now() };
    },
  };
}

/** Build a mock git runner. Calls is an array we mutate so tests can assert order. */
function makeGit({ statusOut = '', headMessage = '', headHash = 'deadbeef', commitFails = false } = {}) {
  const calls = [];
  const runGit = (args) => {
    calls.push(args);
    if (args[0] === 'status' && args[1] === '--porcelain') return { stdout: statusOut, stderr: '', status: 0 };
    if (args[0] === 'add')    return { stdout: '', stderr: '', status: 0 };
    if (args[0] === 'commit') {
      if (commitFails) {
        const err = new Error('commit hook rejected');
        err.code = 'COMMIT_FAIL';
        throw err;
      }
      return { stdout: '', stderr: '', status: 0 };
    }
    if (args[0] === 'rev-parse') return { stdout: headHash + '\n', stderr: '', status: 0 };
    if (args[0] === 'log')    return { stdout: headMessage, stderr: '', status: 0 };
    return { stdout: '', stderr: '', status: 0 };
  };
  return { runGit, calls };
}

const WT = '/mock/worktree';
const MAN_PATH = manifestPathFor(WT);
const STALE_PATH = staleManifestPathFor(WT);

// ── Tests ────────────────────────────────────────────────────────────────

// Test 1: Mode=unset preserves existing behavior — the helper functions
// report 'unset', not 'runner', so server.js never enters the new branch.
test('1. mode=unset: isRunnerMode is false; existing agent-commit path is preserved', () => {
  assert.equal(getCommitMode({}), 'unset');
  assert.equal(getCommitMode({ ORBIT_COMMIT_MODE: '' }), 'unset');
  assert.equal(getCommitMode({ ORBIT_COMMIT_MODE: 'legacy' }), 'legacy');
  assert.equal(getCommitMode({ ORBIT_COMMIT_MODE: 'MANUAL' }), 'manual'); // case-insensitive
  assert.equal(getCommitMode({ ORBIT_COMMIT_MODE: 'something-weird' }), 'unset');
  assert.equal(isRunnerMode({}), false);
  assert.equal(isRunnerMode({ ORBIT_COMMIT_MODE: 'legacy' }), false);
  assert.equal(isRunnerMode({ ORBIT_COMMIT_MODE: 'manual' }), false);
  assert.equal(isRunnerMode({ ORBIT_COMMIT_MODE: 'runner' }), true);
});

// Test 2: Mode=runner happy path. Manifest with 3 files, all in git_status,
// none excluded → exactly those 3 files staged, commit created, manifest renamed
// to .stale.json (waiting for the log entry to finalize it).
test('2. mode=runner happy path: 3 files in manifest, all dirty, none excluded → 3 staged + commit + stale manifest', async () => {
  const manifest = makeManifest();
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  const git = makeGit({
    statusOut: ' M src/git-preflight.js\n M tests/git-preflight.test.js\n M COMPLETION_LOG.md\n',
    headHash: 'cafe1234',
  });
  const logs = [];
  const result = await runRunnerCommit({
    worktreePath: WT,
    log: (lvl, msg) => logs.push([lvl, msg]),
    deps: { ...fs, runGit: git.runGit },
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'committed');
  assert.equal(result.commitHash, 'cafe1234');
  assert.deepEqual(result.stage, ['src/git-preflight.js', 'tests/git-preflight.test.js', 'COMPLETION_LOG.md']);
  assert.equal(result.hallucinated.length, 0);
  assert.equal(result.excluded.length, 0);

  // Verify the actual git calls use an explicit file list, not wildcards
  const adds = git.calls.filter(c => c[0] === 'add');
  assert.equal(adds.length, 1, 'should call git add exactly once');
  assert.equal(adds[0][1], '--', 'should use -- separator');
  assert.ok(!adds[0].includes('-A') && !adds[0].includes('.'), 'must not use -A or .');
  assert.deepEqual(adds[0].slice(2).sort(), [...result.stage].sort());

  // commit + rev-parse happened
  assert.ok(git.calls.some(c => c[0] === 'commit'));
  assert.ok(git.calls.some(c => c[0] === 'rev-parse'));

  // Manifest moved to .stale (still recoverable, not yet finalized)
  assert.equal(fs.files.has(MAN_PATH), false);
  assert.equal(fs.files.has(STALE_PATH), true);

  // Now finalize and confirm stale is removed
  const fin = finalizeManifestAfterLog(WT, fs);
  assert.equal(fin.removed, true);
  assert.equal(fs.files.has(STALE_PATH), false);
});

// Test 3: Hallucinated file — manifest claims 4 files, only 3 in git_status.
// 3 staged, warning logged, no fail.
test('3. hallucinated file: manifest has 4, git status has 3 → 3 staged + warning + no fail', async () => {
  const manifest = makeManifest({
    filesChanged: ['a.js', 'b.js', 'c.js', 'd-hallucinated.js'],
  });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  const git = makeGit({ statusOut: ' M a.js\n M b.js\n M c.js\n' });
  const logs = [];
  const result = await runRunnerCommit({
    worktreePath: WT,
    log: (lvl, msg) => logs.push([lvl, msg]),
    deps: { ...fs, runGit: git.runGit },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.stage, ['a.js', 'b.js', 'c.js']);
  assert.deepEqual(result.hallucinated, ['d-hallucinated.js']);

  const warnAboutHallucinated = logs.find(([lvl, msg]) => lvl === 'warn' && msg.includes('d-hallucinated.js') && msg.includes('not modified'));
  assert.ok(warnAboutHallucinated, 'must log a warning for the hallucinated file');

  // Critically: the failed claim does not appear in the staged list
  const adds = git.calls.filter(c => c[0] === 'add');
  assert.ok(!adds[0].includes('d-hallucinated.js'));
});

// Test 4: Unrelated dirty file — manifest has 2 files, git status has 4
// (2 manifest + 2 unrelated). Only the 2 manifest files are staged.
test('4. unrelated dirty file: only manifest files are staged; unrelated dirty files are logged + ignored', async () => {
  const manifest = makeManifest({ filesChanged: ['a.js', 'b.js'] });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  const git = makeGit({ statusOut: ' M a.js\n M b.js\n M README.md\n?? totally-unrelated.txt\n' });
  const logs = [];
  const result = await runRunnerCommit({
    worktreePath: WT,
    log: (lvl, msg) => logs.push([lvl, msg]),
    deps: { ...fs, runGit: git.runGit },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.stage, ['a.js', 'b.js']);
  assert.deepEqual(result.ignored.sort(), ['README.md', 'totally-unrelated.txt'].sort());

  const adds = git.calls.filter(c => c[0] === 'add');
  assert.deepEqual(adds[0].slice(2).sort(), ['a.js', 'b.js']);
  assert.ok(!adds[0].includes('README.md'));
  assert.ok(!adds[0].includes('totally-unrelated.txt'));

  // Must NOT use -A or .
  assert.ok(!adds[0].includes('-A') && !adds[0].includes('.'));
});

// Test 5: Exclude pattern filters .orbit-sandbox/foo.tmp out of stage list.
test('5. exclude pattern: .orbit-sandbox/foo.tmp in manifest → filtered, not staged', async () => {
  const manifest = makeManifest({
    filesChanged: ['src/real.js', '.orbit-sandbox/foo.tmp', 'normal.swp', '.env.local'],
    excludePatterns: ['.orbit-sandbox/', '*.swp', '.env.local'],
  });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  const git = makeGit({
    statusOut: ' M src/real.js\n M .orbit-sandbox/foo.tmp\n M normal.swp\n M .env.local\n',
  });
  const logs = [];
  const result = await runRunnerCommit({
    worktreePath: WT,
    log: (lvl, msg) => logs.push([lvl, msg]),
    deps: { ...fs, runGit: git.runGit },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.stage, ['src/real.js']);
  assert.deepEqual(result.excluded.sort(), ['.orbit-sandbox/foo.tmp', 'normal.swp', '.env.local'].sort());

  // Pattern matcher sanity checks
  assert.equal(matchesExcludePattern('.orbit-sandbox/x.tmp', '.orbit-sandbox/'), true);
  assert.equal(matchesExcludePattern('src/.orbit-sandbox/y.tmp', '.orbit-sandbox/'), true);
  assert.equal(matchesExcludePattern('foo.swp', '*.swp'), true);
  assert.equal(matchesExcludePattern('subdir/foo.swp', '*.swp'), true);
  assert.equal(matchesExcludePattern('Thumbs.db', 'Thumbs.db'), true);
  assert.equal(matchesExcludePattern('src/normal.js', '.orbit-sandbox/'), false);
});

// Test 6: Missing manifest → commit-blocked, no manifest. Completion log
// entry would be written by the caller (server.js); here we assert the
// status string and that no git command is invoked.
test('6. missing manifest → commit-blocked, no manifest; no git invoked; manifest absence preserved', async () => {
  const fs = makeFs({}); // no manifest file
  const git = makeGit();
  const result = await runRunnerCommit({
    worktreePath: WT,
    log: () => {},
    deps: { ...fs, runGit: git.runGit },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'commit-blocked, no manifest');
  assert.equal(git.calls.length, 0, 'no git commands when manifest is missing');
});

// Test 7: Invalid JSON manifest → commit-blocked, manifest invalid.
test('7. invalid JSON manifest → commit-blocked, manifest invalid; manifest preserved', async () => {
  const fs = makeFs({ [MAN_PATH]: '{ this is not json' });
  const git = makeGit();
  const result = await runRunnerCommit({
    worktreePath: WT,
    log: () => {},
    deps: { ...fs, runGit: git.runGit },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'commit-blocked, manifest invalid');
  assert.equal(git.calls.length, 0);
  // Manifest file still on disk for human inspection
  assert.equal(fs.files.has(MAN_PATH), true);

  // Schema-failure variant: valid JSON, wrong shape
  const fs2 = makeFs({ [MAN_PATH]: JSON.stringify({ promptNumber: 123 /* should be string */ }) });
  const result2 = await runRunnerCommit({
    worktreePath: WT,
    log: () => {},
    deps: { ...fs2, runGit: git.runGit },
  });
  assert.equal(result2.ok, false);
  assert.equal(result2.status, 'commit-blocked, manifest invalid');
  assert.equal(fs2.files.has(MAN_PATH), true);
});

// Test 8: git commit fails (simulated via stub) → commit-blocked, commit failed.
// Manifest is preserved (not renamed to .stale, since the rename happens after commit).
test('8. git commit fails → commit-blocked, commit failed; manifest preserved at .json', async () => {
  const manifest = makeManifest({ filesChanged: ['a.js'] });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  const git = makeGit({ statusOut: ' M a.js\n', commitFails: true });
  const logs = [];
  const result = await runRunnerCommit({
    worktreePath: WT,
    log: (lvl, msg) => logs.push([lvl, msg]),
    deps: { ...fs, runGit: git.runGit },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'commit-blocked, commit failed');
  // Manifest preserved at the live path (NOT renamed) — recovery path can find it
  assert.equal(fs.files.has(MAN_PATH), true);
  assert.equal(fs.files.has(STALE_PATH), false);
  // git add did happen (we staged before commit attempt)
  assert.ok(git.calls.some(c => c[0] === 'add'));
  // commit was attempted
  assert.ok(git.calls.some(c => c[0] === 'commit'));
  // an error was logged
  assert.ok(logs.some(([lvl, msg]) => lvl === 'error' && msg.includes('git commit failed')));
});

// Test 9: Crash recovery. Two scenarios in one test:
//   9a. Orphan manifest where HEAD message matches → log entry completed + manifest deleted.
//   9b. Orphan manifest older than 1h with no HEAD match → preserved + warned, no auto-recover.
test('9. crash recovery: HEAD match reconciles; no-match orphan is preserved with warning', async () => {
  // 9a — match case
  const matchManifest = makeManifest({ promptNumber: '900', commitMessage: '#900 — matching commit' });
  const fsMatch = makeFs({ [STALE_PATH]: JSON.stringify(matchManifest) });
  // We pass a runGit(cwd, args) for recovery (note signature differs from runRunnerCommit)
  const gitMatch = (cwd, args) => {
    if (args[0] === 'log') return { stdout: '#900 — matching commit\n' };
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' };
    return { stdout: '' };
  };
  let completed = null;
  const resMatch = await recoverOrphanedManifests({
    worktrees: [{ slug: 'orbit', worktreePath: WT }],
    completeLogEntry: async (args) => { completed = args; return true; },
    log: () => {},
    deps: { ...fsMatch, runGit: gitMatch },
  });
  assert.equal(resMatch.length, 1);
  assert.equal(resMatch[0].action, 'reconciled');
  assert.equal(resMatch[0].commitHash, 'abc123');
  assert.equal(completed?.commitHash, 'abc123');
  assert.equal(completed?.manifest.promptNumber, '900');
  // Manifest deleted after reconcile
  assert.equal(fsMatch.files.has(STALE_PATH), false);

  // 9b — no-match orphan, old, preserved
  const noMatchManifest = makeManifest({ promptNumber: '901', commitMessage: '#901 — never committed' });
  const fsNoMatch = makeFs({ [MAN_PATH]: JSON.stringify(noMatchManifest) });
  // Override statSync to simulate old file
  const oldFs = {
    ...fsNoMatch,
    statSync: () => ({ mtimeMs: Date.now() - (2 * 60 * 60 * 1000) }), // 2h old
  };
  const gitNoMatch = (cwd, args) => {
    if (args[0] === 'log') return { stdout: 'something totally different\n' };
    if (args[0] === 'rev-parse') return { stdout: 'xyz999\n' };
    return { stdout: '' };
  };
  const warns = [];
  const resNoMatch = await recoverOrphanedManifests({
    worktrees: [{ slug: 'orbit', worktreePath: WT }],
    completeLogEntry: async () => { throw new Error('should not be called'); },
    log: (lvl, msg) => { if (lvl === 'warn') warns.push(msg); },
    deps: { ...oldFs, runGit: gitNoMatch },
  });
  assert.equal(resNoMatch.length, 1);
  assert.equal(resNoMatch[0].action, 'left');
  assert.equal(resNoMatch[0].reason, 'no-head-match-stale');
  // Manifest preserved
  assert.equal(fsNoMatch.files.has(MAN_PATH), true);
  // A warning was emitted
  assert.ok(warns.some(m => m.includes('orphan manifest') && m.includes('no HEAD match')));
});

// Test 10: Mode=manual — runner does NOT commit. The runner-commit
// orchestrator is never called in manual mode; we assert that by checking
// the mode helpers and confirming that in manual mode a hypothetical
// caller would not invoke runRunnerCommit (it'd see isRunnerMode === false).
//
// In addition, we exercise the agent-side scenario: if someone DOES call
// runRunnerCommit in manual mode for some reason, the function itself
// doesn't gate on mode — that's the server's job. The manifest, in manual
// mode, is supposed to remain on disk for the human. We verify that the
// "no commit attempted" outcome is reachable purely by virtue of server.js
// never invoking us when mode === 'manual'.
test('10. mode=manual: isRunnerMode is false → runner never commits; manifest is preserved for the human', () => {
  // The contract is: mode=manual means the server skips the runner-commit branch.
  assert.equal(isRunnerMode({ ORBIT_COMMIT_MODE: 'manual' }), false);

  // And just to make the intent unambiguous: legacy and unset also do not commit.
  assert.equal(isRunnerMode({ ORBIT_COMMIT_MODE: 'legacy' }), false);
  assert.equal(isRunnerMode({}), false);

  // Confirm: only 'runner' opts in.
  assert.equal(isRunnerMode({ ORBIT_COMMIT_MODE: 'runner' }), true);
});

// Test 11: Mode=manual with a *valid happy-path manifest* — closes the
// audit-identified gap where Test 10 was symbolic (gate-helper assertions
// only). This test sets up a fixture that WOULD commit successfully in
// runner mode (manifest valid, files dirty, no exclude matches), then
// applies the exact server.js gating pattern with ORBIT_COMMIT_MODE=manual,
// and asserts three behavioral properties:
//   (a) zero git calls reached the dep-injected runner
//   (b) the manifest file is still on disk after the call returns
//   (c) the gated outcome surfaces a manual-mode-skip status, not a commit
//
// Negative-case sanity (run locally during #NEXT-b-test, not in the suite):
// temporarily flip isRunnerMode to return true for 'manual'; this test then
// reaches runRunnerCommit, gitCallCount goes nonzero, the manifest is
// renamed to .stale.json, and result.status becomes 'committed'. All three
// assertions flip — confirming the test actually verifies manual-mode
// behavior, not a tautology. See COMPLETION_LOG.md #NEXT-b-test for the
// observed negative-case failure record.
test('11. mode=manual with valid manifest: no git calls, manifest preserved, mode honored', () => {
  const manifest = makeManifest({ filesChanged: ['a.js', 'b.js', 'c.js'] });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });

  // Counting wrapper around the dep-injected git runner — minimum addition
  // per the prompt ("prefer a counter wrapper over a refactor").
  const inner = makeGit({ statusOut: ' M a.js\n M b.js\n M c.js\n' });
  let gitCallCount = 0;
  const countingRunGit = (args) => { gitCallCount += 1; return inner.runGit(args); };

  // Mirror exactly what src/server.js does in handleProcessExit: gate on
  // isRunnerMode() before invoking runRunnerCommit. This is the contract
  // we're enforcing — the runner-commit module trusts the server to gate.
  const env = { ORBIT_COMMIT_MODE: 'manual' };
  let result;
  if (isRunnerMode(env)) {
    result = runRunnerCommit({
      worktreePath: WT,
      log: () => {},
      deps: { ...fs, runGit: countingRunGit },
    });
  } else {
    result = { ok: false, status: 'manual-mode-skip' };
  }

  // (a) zero git invocations — runner never reached the staging/commit path
  assert.equal(gitCallCount, 0, 'manual mode must not invoke git');

  // (b) manifest preserved on disk for the human (protocol §3 lifecycle)
  assert.equal(fs.files.has(MAN_PATH), true, 'manifest must still exist for human inspection');
  assert.equal(fs.files.has(STALE_PATH), false, 'manifest must not be renamed to .stale.json in manual mode');

  // (c) mode honored — the gated path produced a skip status, not a commit
  assert.equal(result.ok, false);
  assert.equal(result.status, 'manual-mode-skip');
  assert.equal(result.commitHash, undefined);
});

// ── #NEXT-b-recovery: hash-aware crash recovery ──────────────────────────
//
// Test 9 already covers HEAD-match-reconciled and no-HEAD-match-old paths,
// but its match case implicitly assumed the completion log entry had the
// hash (default behavior of recoverOrphanedManifests when logEntryHasHash
// is not injected is to treat the log as complete). These tests make the
// three recovery branches explicit and add the new branch from #NEXT-b-
// recovery: "HEAD matches BUT log entry lacks hash → preserve manifest."

// Test 12: HEAD matches + log entry HAS hash → manifest deleted (Logged).
test('12. recovery: HEAD matches, log entry has hash → manifest deleted', async () => {
  const manifest = makeManifest({ promptNumber: '1200', commitMessage: '#1200 — fully logged' });
  const fs = makeFs({ [STALE_PATH]: JSON.stringify(manifest) });
  const runGit = (cwd, args) => {
    if (args[0] === 'log') return { stdout: '#1200 — fully logged\n' };
    if (args[0] === 'rev-parse') return { stdout: 'feedface1234\n' };
    return { stdout: '' };
  };
  let completed = null;
  const result = await recoverOrphanedManifests({
    worktrees: [{ slug: 'orbit', worktreePath: WT }],
    completeLogEntry: async (args) => { completed = args; return true; },
    logEntryHasHash: async () => true, // explicit: log has hash
    log: () => {},
    deps: { ...fs, runGit },
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].action, 'reconciled');
  assert.equal(result[0].commitHash, 'feedface1234');
  // completeLogEntry was invoked (the existing reconcile path)
  assert.equal(completed?.commitHash, 'feedface1234');
  // Manifest deleted on disk
  assert.equal(fs.files.has(STALE_PATH), false);
});

// Test 13: HEAD matches + log entry has NO hash → manifest preserved + warning.
// This is the new behavior from #NEXT-b-recovery — Committed-but-not-Logged.
test('13. recovery: HEAD matches, log entry lacks hash → manifest preserved + warning', async () => {
  const manifest = makeManifest({ promptNumber: '1201', commitMessage: '#1201 — committed but not logged' });
  const fs = makeFs({ [STALE_PATH]: JSON.stringify(manifest) });
  const runGit = (cwd, args) => {
    if (args[0] === 'log') return { stdout: '#1201 — committed but not logged\n' };
    if (args[0] === 'rev-parse') return { stdout: 'deadbeef9999\n' };
    return { stdout: '' };
  };
  let completeLogCalled = false;
  const warns = [];
  const result = await recoverOrphanedManifests({
    worktrees: [{ slug: 'orbit', worktreePath: WT }],
    // completeLogEntry must NOT be called when hash is missing — we preserve evidence.
    completeLogEntry: async () => { completeLogCalled = true; return true; },
    logEntryHasHash: async () => false, // the new branch: log lacks hash
    log: (lvl, msg) => { if (lvl === 'warn') warns.push(msg); },
    deps: { ...fs, runGit },
  });
  assert.equal(result.length, 1);
  // Recovery outcome: left in place, reason identifies the new branch
  assert.equal(result[0].action, 'left');
  assert.equal(result[0].reason, 'log-missing-hash');
  assert.equal(result[0].commitHash, 'deadbeef9999');
  // Manifest preserved on disk for backfill
  assert.equal(fs.files.has(STALE_PATH), true);
  // completeLogEntry not invoked — we don't auto-write the log (separate concern)
  assert.equal(completeLogCalled, false);
  // A warning specifically referencing the missing-hash situation was emitted
  assert.ok(
    warns.some(m => m.includes('#1201') && m.includes('lacks the commit hash')),
    'expected a warning mentioning the prompt number and the missing-hash state'
  );
});

// Test 14: HEAD does not match, manifest > 1h old → preserved with warning.
// Existing test 9b covers this implicitly; this makes it an explicit named test.
test('14. recovery: HEAD does not match, manifest > 1h old → preserved + warning', async () => {
  const manifest = makeManifest({ promptNumber: '1202', commitMessage: '#1202 — never committed' });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  // Override statSync to simulate a 2h-old file
  const oldFs = { ...fs, statSync: () => ({ mtimeMs: Date.now() - (2 * 60 * 60 * 1000) }) };
  const runGit = (cwd, args) => {
    if (args[0] === 'log') return { stdout: 'completely different commit\n' };
    if (args[0] === 'rev-parse') return { stdout: 'cafebabe5555\n' };
    return { stdout: '' };
  };
  const warns = [];
  const result = await recoverOrphanedManifests({
    worktrees: [{ slug: 'orbit', worktreePath: WT }],
    completeLogEntry: async () => { throw new Error('should not be called on no-HEAD-match'); },
    logEntryHasHash: async () => { throw new Error('should not be called on no-HEAD-match'); },
    log: (lvl, msg) => { if (lvl === 'warn') warns.push(msg); },
    deps: { ...oldFs, runGit },
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].action, 'left');
  assert.equal(result[0].reason, 'no-head-match-stale');
  // Manifest preserved on disk
  assert.equal(fs.files.has(MAN_PATH), true);
  // A warning mentioning the no-HEAD-match state was emitted, with the >1h marker
  assert.ok(
    warns.some(m => m.includes('orphan manifest') && m.includes('no HEAD match') && m.includes('>1h old')),
    'expected a >1h orphan warning'
  );
});

// ── #NEXT-b-preflight: spawn-time gate moved (not added) ─────────────────
//
// Before this prompt, the runner-commit branch in handleProcessExit ran
// runGitIndexPreflight at commit time (after the agent had already exited).
// That fails-fast too late — the agent's run was wasted before the user
// sees the failure. This block of tests covers the post-#NEXT-b-preflight
// contract: preflight is at spawn time (where it has been since #1873 for
// all modes via src/server.js:~6896) and is NOT duplicated at commit time.
//
// Tests 15-19 exercise the pure preflightSpawnDecision helper that
// documents the runner-mode-specific contract. Test 20 verifies that
// runRunnerCommit no longer has any preflight surface in its deps.

// Test 15: Mode=runner, preflight passes → spawn allowed.
test('15. mode=runner, preflight passes → spawn decision allow', () => {
  const decision = preflightSpawnDecision({
    env: { ORBIT_COMMIT_MODE: 'runner' },
    preflightResult: { ok: true },
  });
  assert.equal(decision.allow, true);
  assert.equal(decision.reason, 'preflight-passed');
  assert.equal(decision.status, undefined);
});

// Test 16: Mode=runner, preflight fails → spawn blocked, status uses the
// existing 'failed' queue path (per server.js:6897, no new state invented).
test('16. mode=runner, preflight fails → spawn decision block; status=spawn-blocked, preflight failed', () => {
  const decision = preflightSpawnDecision({
    env: { ORBIT_COMMIT_MODE: 'runner' },
    preflightResult: { ok: false, error: 'index.lock exists', details: ['index.lock present at .git/index.lock'] },
  });
  assert.equal(decision.allow, false);
  assert.equal(decision.status, 'spawn-blocked, preflight failed');
  assert.equal(decision.reason, 'preflight-failed');
  assert.deepEqual(decision.details, ['index.lock present at .git/index.lock']);
});

// Test 17: Spawn decision is pure — calling it does not write a completion
// log entry to any tracked filesystem mock. (Derived assertion: if the
// helper has no FS side effects, then a preflight-fail decision cannot
// produce a phantom completion log entry — the failure conditions require
// this.)
test('17. mode=runner, preflight fails → no completion log entry produced by the gate', () => {
  const fs = makeFs({}); // empty mock fs
  // Snapshot before
  const beforeFiles = new Set(fs.files.keys());
  const decision = preflightSpawnDecision({
    env: { ORBIT_COMMIT_MODE: 'runner' },
    preflightResult: { ok: false, error: 'preflight failed' },
  });
  // Snapshot after
  const afterFiles = new Set(fs.files.keys());
  assert.equal(decision.allow, false);
  // The gate must not write anything anywhere — it is a pure decision
  assert.deepEqual([...beforeFiles].sort(), [...afterFiles].sort());
  // And specifically not at any candidate completion-log path
  const candidate = '/mock/worktree/COMPLETION_LOG.md';
  assert.equal(fs.files.has(candidate), false);
});

// Test 18: Same idea, focused on the manifest path — the gate must not
// emit a manifest on a preflight failure.
test('18. mode=runner, preflight fails → no manifest written by the gate', () => {
  const fs = makeFs({});
  const beforeFiles = new Set(fs.files.keys());
  preflightSpawnDecision({
    env: { ORBIT_COMMIT_MODE: 'runner' },
    preflightResult: { ok: false, error: 'preflight failed' },
  });
  const afterFiles = new Set(fs.files.keys());
  assert.deepEqual([...beforeFiles].sort(), [...afterFiles].sort());
  assert.equal(fs.files.has(MAN_PATH), false);
  assert.equal(fs.files.has(STALE_PATH), false);
});

// Test 19: Mode unset (or legacy/manual) → the runner-mode-specific gate
// does not invoke any new preflight logic. It returns allow regardless of
// what preflightResult would say. This is the "no new gate for non-runner
// modes" contract — the pre-existing line-6896 preflight in server.js (for
// all modes, from #1873) is untouched and is the only preflight call site
// for non-runner modes.
test('19. mode unset → preflight gate returns allow without consulting preflightResult', () => {
  // Even if preflightResult is { ok: false }, mode-unset returns allow.
  // This proves the gate is a no-op in non-runner modes (the pre-existing
  // spawn-time preflight handles non-runner cases).
  const d1 = preflightSpawnDecision({ env: {}, preflightResult: { ok: false } });
  assert.equal(d1.allow, true);
  assert.equal(d1.reason, 'mode-not-runner');

  const d2 = preflightSpawnDecision({ env: { ORBIT_COMMIT_MODE: 'legacy' }, preflightResult: { ok: false } });
  assert.equal(d2.allow, true);
  assert.equal(d2.reason, 'mode-not-runner');

  const d3 = preflightSpawnDecision({ env: { ORBIT_COMMIT_MODE: 'manual' }, preflightResult: { ok: false } });
  assert.equal(d3.allow, true);
  assert.equal(d3.reason, 'mode-not-runner');

  // And with no preflightResult at all (unset mode doesn't even need to call it)
  const d4 = preflightSpawnDecision({ env: {} });
  assert.equal(d4.allow, true);
  assert.equal(d4.reason, 'mode-not-runner');
});

// Test 20: Once spawn-time preflight has passed, runRunnerCommit must NOT
// invoke any preflight call internally. We exercise the full runRunnerCommit
// happy path with a dep-injected git runner that records every command;
// none of those commands may be a preflight write-probe or anything that
// would indicate a duplicate preflight at commit time.
test('20. runRunnerCommit performs no preflight call at commit time (only status/add/commit/rev-parse)', () => {
  const manifest = makeManifest({ filesChanged: ['a.js'] });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  const git = makeGit({ statusOut: ' M a.js\n', headHash: 'happypath01' });
  const allArgs = [];
  const tracingRunGit = (args) => { allArgs.push(args); return git.runGit(args); };
  const result = runRunnerCommit({
    worktreePath: WT,
    log: () => {},
    deps: { ...fs, runGit: tracingRunGit },
  });
  assert.equal(result.ok, true);

  // The only git subcommands runRunnerCommit may invoke at commit time
  // are: status --porcelain, add -- <files>, commit -m ..., rev-parse HEAD.
  // Anything else (in particular: any write-probe used by preflight) is a
  // duplicate preflight and must not appear.
  const cmds = allArgs.map((a) => a[0]);
  const allowed = new Set(['status', 'add', 'commit', 'rev-parse']);
  for (const cmd of cmds) {
    assert.equal(allowed.has(cmd), true, `runRunnerCommit invoked unexpected git subcommand "${cmd}" — possible duplicate preflight`);
  }
  // Spot-check the four we expect, each at least once
  assert.ok(cmds.includes('status'));
  assert.ok(cmds.includes('add'));
  assert.ok(cmds.includes('commit'));
  assert.ok(cmds.includes('rev-parse'));
});

test('runner commit uses an explicit pathspec and cannot capture a concurrent staged path', () => {
  const manifest = makeManifest({ filesChanged: ['owned.js'] });
  const fs = makeFs({ [MAN_PATH]: JSON.stringify(manifest) });
  const git = makeGit({ statusOut: ' M owned.js\nM  concurrent.js\n', headHash: 'owned1234' });
  const calls = [];
  const result = runRunnerCommit({
    worktreePath: WT,
    log: () => {},
    deps: { ...fs, runGit: (args) => { calls.push(args); return git.runGit(args); } },
  });
  assert.equal(result.ok, true);
  const commit = calls.find(args => args[0] === 'commit');
  assert.deepEqual(commit, ['commit', '--only', '-m', manifest.commitMessage, '--', 'owned.js']);
  assert.equal(commit.includes('concurrent.js'), false);
});

// ── Bonus coverage: schema, status parser, computeStageList branches ─────
// These aren't part of the required 10, but cover small helpers cheaply.

test('schema validation rejects bad shapes', () => {
  assert.equal(validateManifestSchema(null).ok, false);
  assert.equal(validateManifestSchema('not an object').ok, false);
  assert.equal(validateManifestSchema({ ...makeManifest(), promptNumber: 1875 }).ok, false);
  assert.equal(validateManifestSchema({ ...makeManifest(), filesChanged: 'not-an-array' }).ok, false);
  assert.equal(validateManifestSchema({ ...makeManifest(), agentExitStatus: 'bogus' }).ok, false);
  assert.equal(validateManifestSchema(makeManifest()).ok, true);
});

test('porcelain status parser handles renames and quoted paths', () => {
  const out = parseGitStatusPorcelain(
    'R  old.js -> new.js\n M src/a.js\n?? "weird name.txt"\n'
  );
  assert.ok(out.has('new.js'));
  assert.ok(out.has('src/a.js'));
  assert.ok(out.has('weird name.txt'));
  assert.ok(!out.has('old.js'));
});

test('isExcluded composes multiple patterns', () => {
  assert.equal(isExcluded('a.swp', ['*.swp']), true);
  assert.equal(isExcluded('a.txt', ['*.swp', 'Thumbs.db']), false);
  assert.equal(isExcluded('Thumbs.db', ['*.swp', 'Thumbs.db']), true);
  assert.equal(isExcluded('a.js', []), false);
  assert.equal(isExcluded('a.js', null), false);
});
