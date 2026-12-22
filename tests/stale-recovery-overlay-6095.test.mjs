import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { applyRecoveryRef } from '../src/recovery-ref.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

test('stale recovery overlay is parked and cannot re-add a file deleted since its base', (t) => {
  const root = mkdtempSync(join(scratchRoot, 'stale-recovery-6095-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'test@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);

  writeFileSync(join(root, 'overlay.txt'), 'base\n');
  writeFileSync(join(root, 'deleted-since.txt'), 'old committed file\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'commit N-k']);
  const baseCommit = git(root, ['rev-parse', 'HEAD']);

  writeFileSync(join(root, 'overlay.txt'), 'recovered work\n');
  git(root, ['add', 'overlay.txt']);
  const recoveryTree = git(root, ['write-tree']);
  const recoveryCommit = git(root, ['commit-tree', recoveryTree, '-p', baseCommit, '-m', 'recovery overlay']);
  git(root, ['update-ref', 'refs/orbit/recovery/q6095/run-fixture', recoveryCommit]);
  git(root, ['reset', '--hard', baseCommit]);

  rmSync(join(root, 'deleted-since.txt'));
  git(root, ['add', 'deleted-since.txt']);
  git(root, ['commit', '-qm', 'commit N deletes old file']);
  const headCommit = git(root, ['rev-parse', 'HEAD']);
  const notices = [];

  const result = applyRecoveryRef(root, 6095, {
    now: () => new Date('2026-08-07T20:00:00.000Z'),
    notify: notice => notices.push(notice),
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'STALE_OVERLAY_PARKED');
  assert.equal(result.parked, true);
  assert.equal(result.baseCommit, baseCommit);
  assert.equal(result.headCommit, headCommit);
  assert.match(result.refName, /^refs\/salvage\/recovery-q6095-2026-08-07T20-00-00-000Z/);
  assert.equal(git(root, ['rev-parse', result.refName]), recoveryCommit);
  assert.equal(existsSync(join(root, 'deleted-since.txt')), false);
  assert.equal(readFileSync(join(root, 'overlay.txt'), 'utf8'), 'base\n');
  assert.equal(git(root, ['status', '--porcelain']), '');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].refName, result.refName);
});
