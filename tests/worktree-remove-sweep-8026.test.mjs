// ============================================================================
// #8026 — a failed forced removal must leave a registered worktree, never a
// non-empty directory Git has disowned.
// ----------------------------------------------------------------------------
// Observed 2026-10-05: `git worktree remove --force` on a session worktree
// deleted `.git` (the back-pointer), failed part way through the remaining
// contents, and still dropped the administrative entry. Every retry then failed
// with "is not a working tree", and git commands run inside the leftover climbed
// to the canonical checkout that contains `.worktrees/`.
//
// removeOwnedWorktree now deletes the contents first (keeping `.git` and Orbit
// owner markers) for forced removals of unlocked worktrees, and lets Git remove
// only the shell.
//
// The blocking condition is real, not simulated: a live process whose current
// directory is inside the worktree makes that directory undeletable on Windows.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/worktree-remove-sweep-8026.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';
import { HARDLINK_MIRROR_MARKER } from '../src/worktree-linked-dependencies.js';
import { seedGit } from './helpers/git.mjs';

const isWindows = process.platform === 'win32';
const TEST_ROOT = resolve('.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });
const sleep = ms => new Promise(resolve_ => setTimeout(resolve_, ms));

function git(cwd, ...args) {
  return seedGit(cwd, args);
}

function asyncRunGit(cwd, argv, { timeout = 30_000 } = {}) {
  return new Promise(resolve_ => {
    execFile('git', argv, { cwd, encoding: 'utf8', timeout, windowsHide: true }, (error, stdout, stderr) => {
      resolve_({ ok: !error, status: error ? (error.code ?? 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: null });
    });
  });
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

function addWorktree(root, name) {
  const wt = join(root, '.worktrees', name);
  mkdirSync(join(root, '.worktrees'), { recursive: true });
  git(root, 'worktree', 'add', '-q', wt, '-b', `session/${name}`);
  mkdirSync(join(wt, 'held', 'deep'), { recursive: true });
  writeFileSync(join(wt, 'held', 'deep', 'file.txt'), 'x\n');
  writeFileSync(join(wt, 'zz-untracked.txt'), 'scratch\n');
  writeFileSync(join(wt, '.orbit-session-owner.json'), '{"kind":"test"}\n');
  return wt;
}

function registered(root, wt) {
  const list = git(root, 'worktree', 'list', '--porcelain').replace(/\\/g, '/').toLowerCase();
  return list.includes(resolve(wt).replace(/\\/g, '/').toLowerCase());
}

function holdDirectory(dir) {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
}

const ownershipFor = worktreePath => ({ rowActive: false, rowState: 'ending', ownerPid: null, ownerProcessStartedAt: null, worktreePath });
const quiet = () => {};

test('plain git disowns a NON-EMPTY worktree when one directory is held (the measured cause)', { skip: !isWindows && 'Windows-only lock semantics' }, async () => {
  const root = repo('sweep-8026-git-');
  const wt = addWorktree(root, 'plain');
  const holder = holdDirectory(join(wt, 'held'));
  try {
    await sleep(700);
    try { execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, windowsHide: true, stdio: 'ignore' }); } catch { /* expected */ }
    assert.equal(existsSync(join(wt, '.git')), false, 'git deleted the back-pointer first');
    assert.equal(registered(root, wt), false, 'git dropped the registration despite failing');
    assert.equal(existsSync(join(wt, 'held')), true, 'and left a non-empty directory behind');
  } finally {
    holder.kill();
    await sleep(300);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of ['sync', 'async']) {
  test(`a held directory leaves a registered, retryable worktree (${mode} git authority)`, { skip: !isWindows && 'Windows-only lock semantics' }, async () => {
    const root = repo(`sweep-8026-${mode}-`);
    const wt = addWorktree(root, `held-${mode}`);
    const runGit = mode === 'async' ? asyncRunGit : undefined;
    const holder = holdDirectory(join(wt, 'held'));
    try {
      await sleep(700);
      const first = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit, attempts: 2, initialBackoffMs: 10, log: quiet });
      assert.equal(first.ok, false);
      // 2026-10-06: the sweep is check-then-delete. A held directory blocks the
      // staging rename, every staged entry is moved back, and nothing is deleted.
      assert.equal(first.reason, 'content-sweep-refused');
      assert.equal(first.retained, true);
      assert.equal(first.contentDeleted, 'none');
      assert.ok(first.attemptErrors.length === 2 && first.attemptErrors.every(e => /content sweep failed/.test(e)), JSON.stringify(first.attemptErrors));
      assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8').trim(), 'alpha', 'a tracked entry staged before the held one was restored, not deleted');
      assert.equal(readFileSync(join(wt, 'zz-untracked.txt'), 'utf8'), 'scratch\n', 'entries after the held one were never touched');
      assert.equal(readFileSync(join(wt, 'held', 'deep', 'file.txt'), 'utf8'), 'x\n');
      assert.equal(git(wt, 'status', '--porcelain', '--untracked-files=no'), '', 'no tracked file is missing');
      assert.equal(existsSync(join(wt, '.git')), true, '.git survives a failed sweep');
      assert.equal(existsSync(join(wt, '.orbit-session-owner.json')), true, 'owner marker survives for the retry');
      assert.equal(registered(root, wt), true, 'worktree stays registered');
      assert.equal(resolve(git(wt, 'rev-parse', '--show-toplevel')).toLowerCase(), resolve(wt).toLowerCase(), 'git inside the leftover targets the worktree, not the parent repository');

      holder.kill();
      await sleep(500);
      const second = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit, attempts: 3, initialBackoffMs: 50, log: quiet });
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal(existsSync(wt), false);
      assert.equal(registered(root, wt), false);
    } finally {
      holder.kill();
      await sleep(300);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// 2026-10-06 incident: a live external session was running tests when its
// workspace was force-removed. The old sweep deleted ~3,000 tracked files in
// readdir order, then hit EBUSY on an open file under .orbit/tmp and reported
// the worktree "retained". The staged sweep must refuse with every byte intact.
for (const mode of ['sync', 'async']) {
  test(`a file held open by a running process deletes nothing and is reported honestly (${mode})`, { skip: !isWindows && 'Windows-only lock semantics' }, async () => {
    const root = repo(`sweep-busy-${mode}-`);
    const wt = addWorktree(root, `busy-${mode}`);
    const tracked = [];
    for (const dir of ['.github', 'docs', 'src', 'tests']) {
      mkdirSync(join(wt, dir), { recursive: true });
      for (let index = 0; index < 5; index += 1) {
        const relative = `${dir}/file-${index}.txt`;
        writeFileSync(join(wt, relative), `${relative}\n`);
        tracked.push(relative);
      }
    }
    git(wt, 'add', '.github', 'docs', 'src', 'tests');
    git(wt, 'commit', '-qm', 'session work not yet integrated');
    const lockedFile = join(wt, '.orbit', 'tmp', 'startup-7980-test-held', 'queue.db');
    mkdirSync(dirname(lockedFile), { recursive: true });
    writeFileSync(lockedFile, 'open by a running test\n');
    const ready = join(wt, '.orbit', 'tmp', 'holder-ready');
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$f = [IO.File]::Open('${lockedFile}', 'Open', 'ReadWrite', 'None'); Set-Content -LiteralPath '${ready}' -Value ok; Start-Sleep -Seconds 120`,
    ], { windowsHide: true, stdio: 'ignore' });
    const runGit = mode === 'async' ? asyncRunGit : undefined;
    try {
      for (let waited = 0; !existsSync(ready) && waited < 30_000; waited += 100) await sleep(100);
      assert.equal(existsSync(ready), true, 'holder process opened the file');
      const logged = [];
      const result = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit, attempts: 2, initialBackoffMs: 10, log: line => logged.push(line) });
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.removed, false);
      assert.equal(result.retained, true, 'nothing was deleted, so the worktree is genuinely retained');
      assert.equal(result.contentDeleted, 'none', JSON.stringify(result));
      assert.equal(result.reason, 'content-sweep-refused');
      for (const relative of tracked) {
        assert.equal(readFileSync(join(wt, relative), 'utf8').trim(), relative, `${relative} survived`);
      }
      assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8').trim(), 'alpha');
      assert.equal(git(wt, 'status', '--porcelain', '--untracked-files=no'), '', 'no tracked file was deleted');
      assert.equal(registered(root, wt), true);
      assert.ok(logged.some(line => line.includes('retained') && line.includes('content-sweep-refused')), logged.join('\n'));
    } finally {
      holder.kill();
      await sleep(500);
    }
    try {
      const second = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit, attempts: 5, initialBackoffMs: 200, log: quiet });
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal(existsSync(wt), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a locked worktree is not swept: Git refuses before anything is deleted', async () => {
  const root = repo('sweep-8026-locked-');
  const wt = addWorktree(root, 'locked');
  git(root, 'worktree', 'lock', wt);
  try {
    const result = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), log: quiet });
    assert.equal(result.ok, false);
    assert.equal(readFileSync(join(wt, 'zz-untracked.txt'), 'utf8'), 'scratch\n', 'contents untouched');
    assert.equal(registered(root, wt), true);
  } finally {
    git(root, 'worktree', 'unlock', wt);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a non-forced removal keeps Git\'s cleanliness refusal (no sweep)', async () => {
  const root = repo('sweep-8026-clean-');
  const wt = addWorktree(root, 'dirty');
  try {
    const result = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: false, ownership: ownershipFor(wt), log: quiet });
    assert.equal(result.ok, false);
    assert.equal(readFileSync(join(wt, 'zz-untracked.txt'), 'utf8'), 'scratch\n', 'untracked work untouched');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a dangling nested junction (the observed trigger) is removed cleanly', { skip: !isWindows && 'junctions are Windows-only' }, async () => {
  // Measured 2026-10-05 on git 2.53.0.windows.1: with a dangling junction under
  // .orbit/tmp (left by a test run), plain `git worktree remove --force` fails
  // with "Directory not empty" after deleting .git and the registration.
  const root = repo('sweep-8026-dangling-');
  const wt = addWorktree(root, 'dangling');
  const tmp = join(wt, '.orbit', 'tmp', 'case');
  mkdirSync(join(tmp, 'linked-target'), { recursive: true });
  mkdirSync(join(tmp, 'Proj'), { recursive: true });
  symlinkSync(join(tmp, 'linked-target'), join(tmp, 'Proj', 'existing-link'), 'junction');
  rmSync(join(tmp, 'linked-target'), { recursive: true });
  try {
    const result = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit: asyncRunGit, log: quiet });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(existsSync(wt), false);
    assert.equal(registered(root, wt), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the sweep unlinks a nested junction without following it', { skip: !isWindows && 'junctions are Windows-only' }, async () => {
  const root = repo('sweep-8026-junction-');
  const outside = mkdtempSync(join(TEST_ROOT, 'sweep-8026-outside-'));
  writeFileSync(join(outside, 'keep.txt'), 'precious\n');
  const wt = addWorktree(root, 'junction');
  symlinkSync(outside, join(wt, 'held', 'deep', 'link'), 'junction');
  try {
    const result = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit: asyncRunGit, log: quiet });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(existsSync(wt), false);
    assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'precious\n', 'junction target intact');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// #8038 — the sweep ran a plain rm inside Orbit's Electron process. Reaching
// node_modules/electron/dist/resources/default_app.asar, Electron's fs treats the
// archive as a directory and keeps it open, so the file could not be deleted until
// Orbit restarted, and every retry of q12691 failed with ENOTEMPTY (2026-10-05).
// The dependency directory now goes through removeRunOrPoolTree(Async).
const electronAsar = join(dirname(createRequire(import.meta.url).resolve('electron/package.json')), 'dist', 'resources', 'default_app.asar');
const withNoAsar = run => {
  const previous = process.noAsar;
  process.noAsar = true;
  try { return run(); } finally { process.noAsar = previous; }
};

for (const mode of ['sync', 'async']) {
  test(`#8038 ${mode}: a mirrored node_modules holding Electron's default_app.asar is swept completely`, { skip: !existsSync(electronAsar) && 'Electron is not installed' }, async () => {
    const root = repo(`sweep-8038-${mode}-`);
    const wt = addWorktree(root, `asar-${mode}`);
    const resources = join(wt, 'node_modules', 'electron', 'dist', 'resources');
    mkdirSync(resources, { recursive: true });
    // The shape Orbit's hardlink mirror leaves; an unmarked real node_modules is quarantined.
    writeFileSync(join(wt, 'node_modules', HARDLINK_MIRROR_MARKER), JSON.stringify({ kind: 'hardlink-mirror' }));
    withNoAsar(() => copyFileSync(electronAsar, join(resources, 'default_app.asar')));
    try {
      const result = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit: mode === 'async' ? asyncRunGit : undefined, log: quiet });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(existsSync(wt), false, 'worktree directory remains');
      assert.equal(registered(root, wt), false);
    } finally {
      withNoAsar(() => rmSync(root, { recursive: true, force: true }));
    }
  });

  // #8045 — the same trap outside node_modules: build output such as
  // dist/win-unpacked/resources/app.asar (release worktrees now go through this
  // authority). Every swept entry now takes the asar-safe delete.
  test(`#8045 ${mode}: an archive in build output is swept completely`, { skip: !existsSync(electronAsar) && 'Electron is not installed' }, async () => {
    const root = repo(`sweep-8045-${mode}-`);
    const wt = addWorktree(root, `dist-asar-${mode}`);
    const resources = join(wt, 'dist', 'win-unpacked', 'resources');
    mkdirSync(resources, { recursive: true });
    withNoAsar(() => copyFileSync(electronAsar, join(resources, 'app.asar')));
    try {
      const result = await removeOwnedWorktree({ projectRoot: root, worktreePath: wt, force: true, ownership: ownershipFor(wt), runGit: mode === 'async' ? asyncRunGit : undefined, log: quiet });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(existsSync(wt), false, 'worktree directory remains');
      assert.equal(registered(root, wt), false);
    } finally {
      withNoAsar(() => rmSync(root, { recursive: true, force: true }));
    }
  });
}
