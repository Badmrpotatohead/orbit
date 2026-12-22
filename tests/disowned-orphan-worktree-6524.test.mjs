// ============================================================================
// Orbit — reclaiming an EMPTY worktree directory Git has permanently disowned
// (board #24)
// ----------------------------------------------------------------------------
// EMPTY DISOWNED ORPHAN CONTRACT. The registry-missing recovery path may remove
// only a directory that:
//   - has passed the existing inactive-row and dead/pid-reused owner checks;
//   - is proven by the lifecycle/ownership record to be this exact sanctioned
//     worktree path;
//   - is unregistered according to a SUCCESSFUL `git worktree list --porcelain`;
//   - can be removed by a NON-RECURSIVE OS directory removal.
// Its contents are never recursively inspected or deleted.
//
// FAILURE CONDITIONS pinned below:
//   - recursive deletion anywhere in orphan recovery
//   - reclaiming without exact ownership/worktree-path provenance
//   - changing the refusal for a NON-EMPTY unregistered directory
//   - treating an unverifiable registry query as "unregistered"
//   - reclaiming while the row is active or the owner is live/unknown
//
// WHY THE STATE EXISTS (measured 2026-08-20, not inferred): `git worktree remove`
// deletes a worktree's contents and its .git back-pointer, then removes the
// directory. On Windows that last step can fail after the admin entry is already
// gone. `git worktree repair` cannot rebuild it and removal never recognises the
// path again, so the empty shell is permanent — and it wedged real queue rows.
//
// Case 1 builds that state for real: it holds the directory as a live process's
// current directory so Git's own removal fails exactly the way it does in
// production, rather than simulating the aftermath.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/disowned-orphan-worktree-6524.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

const TEST_ROOT = resolve('.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });
const sleep = ms => new Promise(resolve_ => setTimeout(resolve_, ms));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function repo(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  git(root, 'init', '-q', '.');
  git(root, 'config', 'user.email', 'orbit-test@example.invalid');
  git(root, 'config', 'user.name', 'Orbit Test');
  writeFileSync(join(root, 'a.txt'), 'alpha\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  return root;
}

/** Reproduce the real split state: registration gone, empty directory left. */
async function makeDisownedOrphan(root, name = 'run-q1') {
  const wt = join(root, '.worktrees', name);
  mkdirSync(join(root, '.worktrees'), { recursive: true });
  git(root, 'worktree', 'add', wt, '-b', `run/${name}`);
  writeFileSync(join(wt, 'scratch.txt'), 'work git will delete before it fails\n');

  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    cwd: wt, windowsHide: true, stdio: 'ignore',
  });
  await sleep(700);
  let removeFailed = false;
  try {
    execFileSync('git', ['worktree', 'remove', wt, '--force'], { cwd: root, windowsHide: true, stdio: 'ignore' });
  } catch { removeFailed = true; }
  return { wt, holder, removeFailed };
}

function ownershipFor(worktreePath, overrides = {}) {
  return {
    rowActive: false,
    rowState: 'cleanup-pending',
    ownerPid: null,
    ownerProcessStartedAt: null,
    worktreePath,
    ...overrides,
  };
}

// ── 1 + 2 + 6: the real state, reclaimed, idempotent, and locked-first ───────

test('a real failed Git removal leaves an empty orphan that is reclaimed, idempotently', async () => {
  const root = repo('orphan-reclaim-');
  const { wt, holder, removeFailed } = await makeDisownedOrphan(root);
  try {
    assert.equal(removeFailed, true, 'fixture must reproduce a FAILED git worktree remove');
    assert.equal(existsSync(wt), true, 'the directory must survive its own removal');
    assert.deepEqual(
      readdirSync(wt), [],
      'git deletes every byte before failing — the orphan is an empty shell, which is the '
      + 'entire basis for reclaiming it',
    );

    // (6) While still locked: retained with the specific reason, never quarantined.
    let quarantined = 0;
    const locked = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt),
      quarantine: () => { quarantined += 1; },
      log: () => {},
    });
    assert.equal(locked.ok, false);
    assert.equal(locked.retained, true);
    assert.equal(locked.reason, 'disowned-orphan-not-removable');
    assert.equal(
      quarantined, 0,
      'nothing unsafe was discovered — a locked empty shell is retention, not quarantine',
    );
    assert.equal(existsSync(wt), true, 'a locked orphan is left exactly as found');

    // (1) Once the lock clears, the same call reclaims it.
    holder.kill();
    await sleep(1200);
    const reclaimed = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt),
      log: () => {},
    });
    assert.equal(reclaimed.ok, true, JSON.stringify(reclaimed));
    assert.equal(reclaimed.removed, true);
    assert.equal(reclaimed.reason, 'disowned-empty-orphan-reclaimed');
    assert.equal(existsSync(wt), false);

    // (2) Idempotent: the second pass finds nothing and says so cleanly.
    const again = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt),
      log: () => {},
    });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.reason, 'already-removed');
  } finally {
    try { holder.kill(); } catch { /* already gone */ }
    await sleep(200);
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

// ── 3: a NON-EMPTY unregistered directory keeps the original refusal ─────────

test('a non-empty unregistered directory is refused exactly as before', async () => {
  const root = repo('orphan-nonempty-');
  const wt = join(root, '.worktrees', 'run-q2');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, 'someones-work.txt'), 'must never be touched\n');
  try {
    const result = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt),
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(
      result.reason, 'worktree-registry-entry-missing',
      'the original refusal is the case this rule was written for and must not move',
    );
    assert.equal(existsSync(join(wt, 'someones-work.txt')), true, 'contents are untouched');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

// ── 4: no provenance, no reclaim ─────────────────────────────────────────────

test('an empty unregistered directory without exact path provenance is retained', async () => {
  const root = repo('orphan-provenance-');
  const wt = join(root, '.worktrees', 'run-q3');
  mkdirSync(wt, { recursive: true });
  try {
    for (const [label, ownership] of [
      ['missing worktreePath', ownershipFor(undefined)],
      ['mismatched worktreePath', ownershipFor(join(root, '.worktrees', 'run-q999'))],
    ]) {
      const result = await removeOwnedWorktree({
        projectRoot: root,
        worktreePath: wt,
        ownership,
        log: () => {},
      });
      assert.equal(result.ok, false, `${label}: ${JSON.stringify(result)}`);
      assert.equal(
        result.reason, 'worktree-registry-entry-missing',
        `${label}: without Git registration, the ownership record is the ONLY identity proof; `
        + 'acting without it would be a generic delete-any-empty-directory capability',
      );
      assert.equal(existsSync(wt), true, `${label}: the directory must survive`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

// ── 5: a live or unknown owner is retained before reclaim is ever considered ──

test('an empty orphan whose owner is live or unverifiable is never reclaimed', async () => {
  const root = repo('orphan-liveowner-');
  const wt = join(root, '.worktrees', 'run-q4');
  mkdirSync(wt, { recursive: true });
  try {
    const live = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt, { ownerPid: process.pid, ownerProcessStartedAt: new Date().toISOString() }),
      verifyOwner: () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
      log: () => {},
    });
    assert.equal(live.ok, false);
    assert.notEqual(live.reason, 'disowned-empty-orphan-reclaimed');
    assert.equal(existsSync(wt), true);

    const unknown = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt, { ownerPid: 424242, ownerProcessStartedAt: new Date().toISOString() }),
      verifyOwner: () => PROCESS_IDENTITY_RESULTS.UNKNOWN,
      log: () => {},
    });
    assert.equal(unknown.ok, false);
    assert.notEqual(unknown.reason, 'disowned-empty-orphan-reclaimed');
    assert.equal(existsSync(wt), true);

    // And an active row never reaches the branch at all.
    const active = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt, { rowActive: true }),
      log: () => {},
    });
    assert.equal(active.reason, 'ownership-row-active');
    assert.equal(existsSync(wt), true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

// ── an unverifiable registry query must never be read as "unregistered" ──────

test('a failed registry query is fail-closed, not treated as unregistered', async () => {
  const root = repo('orphan-registry-unverifiable-');
  const wt = join(root, '.worktrees', 'run-q5');
  mkdirSync(wt, { recursive: true });
  try {
    const result = await removeOwnedWorktree({
      projectRoot: root,
      worktreePath: wt,
      ownership: ownershipFor(wt),
      runGit: () => ({ ok: false, status: 128, stdout: '', stderr: 'fatal: not a git repository' }),
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(
      result.reason, 'worktree-registration-unverifiable',
      'an unanswerable registry query is not evidence of absence',
    );
    assert.equal(existsSync(wt), true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
