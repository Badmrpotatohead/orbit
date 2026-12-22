import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { git } from './helpers/git.mjs';
import { testFixtureEnvironment } from '../scripts/test-fixture-environment.mjs';

test('fixture Git commits reject inherited run hooks, then work without changing parent guards', t => {
  const scratch = resolve('.orbit/tmp'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'git-env-8202-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hooks = join(root, 'recorder'); mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'seed.txt'), 'fixture'); git(root, ['add', 'seed.txt']);
  const parent = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks };
  const args = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'fixture seed'];
  assert.notEqual(spawnSync('git', args, { cwd: root, env: parent, windowsHide: true }).status, 0);
  const env = testFixtureEnvironment(parent);
  assert.equal(spawnSync('git', args, { cwd: root, env, windowsHide: true }).status, 0);
  assert.equal(parent.GIT_CONFIG_VALUE_0, hooks);
  assert.equal(env.ORBIT_TEST_PRODUCTION_QUEUE_DB, parent.ORBIT_TEST_PRODUCTION_QUEUE_DB);
  assert.equal(env.ORBIT_TEST_PROCESS_GUARD, parent.ORBIT_TEST_PROCESS_GUARD);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
});
