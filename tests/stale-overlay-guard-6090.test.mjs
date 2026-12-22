import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { restoreStashTransactionally } from '../src/stash-restore-engine.js';
import { describeParkedOverlay } from '../src/stale-overlay-guard.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  try {
    return { status: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8' }), stderr: '' };
  } catch (error) {
    return { status: error.status ?? 1, stdout: String(error.stdout || ''), stderr: String(error.stderr || error.message || '') };
  }
}

function mustGit(cwd, args) {
  const result = git(cwd, args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t) {
  const repo = mkdtempSync(join(scratchRoot, 'stale-overlay-6090-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mustGit(repo, ['init', '-q']);
  mustGit(repo, ['config', 'user.name', 'Orbit Test']);
  mustGit(repo, ['config', 'user.email', 'orbit@example.test']);
  writeFileSync(join(repo, 'overlay.txt'), 'base\n');
  mustGit(repo, ['add', 'overlay.txt']);
  mustGit(repo, ['commit', '-qm', 'base']);
  return repo;
}

test('stash captured at current HEAD applies with existing behavior', async (t) => {
  const repo = fixture(t);
  writeFileSync(join(repo, 'overlay.txt'), 'fresh overlay\n');
  mustGit(repo, ['stash', 'push', '-m', 'fresh']);

  const result = await restoreStashTransactionally({
    projectPath: repo,
    guardContext: 'test-fresh',
    runGit: (args) => git(repo, args),
  });

  assert.equal(result.success, true);
  assert.equal(result.applied, true);
  assert.equal(readFileSync(join(repo, 'overlay.txt'), 'utf8'), 'fresh overlay\n');
  assert.equal(mustGit(repo, ['stash', 'list']), '');
  assert.equal(mustGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/salvage/']), '');
});

test('stash captured behind HEAD is parked, notified, and never applied', async (t) => {
  const repo = fixture(t);
  writeFileSync(join(repo, 'overlay.txt'), 'stale overlay\n');
  mustGit(repo, ['stash', 'push', '-m', 'stale']);
  const stashSha = mustGit(repo, ['rev-parse', 'stash@{0}']);
  writeFileSync(join(repo, 'new-work.txt'), 'shipped later\n');
  mustGit(repo, ['add', 'new-work.txt']);
  mustGit(repo, ['commit', '-qm', 'advance master']);
  const notices = [];

  const result = await restoreStashTransactionally({
    projectPath: repo,
    guardContext: 'external-session-6073-churn',
    onStalePark: notice => notices.push(notice),
    runGit: (args) => git(repo, args),
  });

  assert.equal(result.success, true);
  assert.equal(result.applied, false);
  assert.equal(result.parked, true);
  assert.equal(result.ahead, 1);
  assert.equal(result.behind, 0);
  assert.match(result.refName, /^refs\/salvage\/external-session-6073-churn-/);
  assert.equal(readFileSync(join(repo, 'overlay.txt'), 'utf8'), 'base\n');
  assert.equal(mustGit(repo, ['rev-parse', result.refName]), stashSha);
  assert.equal(mustGit(repo, ['stash', 'list']), '');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].refName, result.refName);
  assert.equal(notices[0].ahead, 1);
  assert.match(describeParkedOverlay(notices[0]), new RegExp(`${result.refName}.*HEAD is 1 commit\\(s\\) past its base`));
});
