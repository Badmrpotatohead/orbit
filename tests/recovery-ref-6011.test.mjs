import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyRecoveryRef, inspectRecoveryRef, listRecoveryRefs } from '../src/recovery-ref.js';

function git(root, args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim(); }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-recovery-ref-'));
  git(root, ['init']); git(root, ['config', 'user.email', 'test@orbit.local']); git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'src.js'), 'base\n'); git(root, ['add', '.']); git(root, ['commit', '-m', 'base']);
  return root;
}
function recovery(root, row, files) {
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  git(root, ['add', '.']); const commit = git(root, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'recovery']);
  // Build the ref commit from the staged tree, not the current HEAD tree.
  const tree = git(root, ['write-tree']); const recoveryCommit = git(root, ['commit-tree', tree, '-p', 'HEAD', '-m', 'recovery']);
  git(root, ['update-ref', `refs/orbit/recovery/q${row}/run-fixture`, recoveryCommit]); git(root, ['reset', '--hard', 'HEAD']);
}

test('recovery refs enumerate explicitly and park for an explicit operator cherry-pick', () => {
  const root = fixture(); recovery(root, 44, { 'src.js': 'recovered\n', 'AGENTS.md': 'scaffold\n' });
  assert.deepEqual(listRecoveryRefs(root, 44), ['refs/orbit/recovery/q44/run-fixture']);
  const found = inspectRecoveryRef(root, 44);
  assert.deepEqual(found.paths, ['src.js']); assert.deepEqual(found.diffstat, [{ path: 'src.js', added: 1, deleted: 1 }]);
  const before = git(root, ['rev-parse', 'HEAD']); const result = applyRecoveryRef(root, 44);
  assert.equal(result.ok, false); assert.equal(result.code, 'RECOVERY_REF_PARKED');
  assert.equal(git(root, ['rev-parse', 'HEAD']), before); assert.equal(readFileSync(join(root, 'src.js'), 'utf8').replace(/\r\n/g, '\n'), 'base\n');
  assert.equal(git(root, ['diff', '--cached', '--name-only']), '');
  assert.equal(result.operatorAction.command, `git cherry-pick ${result.refName}`);
  git(root, ['cherry-pick', result.refName]);
  assert.equal(readFileSync(join(root, 'src.js'), 'utf8').replace(/\r\n/g, '\n'), 'recovered\n');
  assert.equal(git(root, ['diff', '--cached', '--name-only']), '');
});

test('scaffolding-only recovery refs are not surfaced', () => {
  const root = fixture(); recovery(root, 45, { 'AGENTS.md': 'scaffold\n', 'ORBIT.md': 'scaffold\n', '.orbit-pool-owner.json': '{}' });
  assert.equal(inspectRecoveryRef(root, 45), null);
});

test('parking leaves a dirty recovery path untouched', () => {
  const root = fixture(); recovery(root, 46, { 'src.js': 'recovered\n' }); writeFileSync(join(root, 'src.js'), 'user work\n');
  const result = applyRecoveryRef(root, 46);
  assert.equal(result.code, 'RECOVERY_REF_PARKED'); assert.equal(result.parked, true); assert.equal(readFileSync(join(root, 'src.js'), 'utf8'), 'user work\n');
  assert.equal(git(root, ['diff', '--cached', '--name-only']), '');
});

test('parking leaves an unrelated dirty worktree path untouched', () => {
  const root = fixture(); recovery(root, 47, { 'src.js': 'recovered\n' }); writeFileSync(join(root, 'unrelated.js'), 'user work\n');
  const result = applyRecoveryRef(root, 47);
  assert.equal(result.code, 'RECOVERY_REF_PARKED'); assert.equal(result.parked, true);
  assert.equal(readFileSync(join(root, 'src.js'), 'utf8').replace(/\r\n/g, '\n'), 'base\n');
  assert.equal(readFileSync(join(root, 'unrelated.js'), 'utf8'), 'user work\n');
});
