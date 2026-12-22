import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';
import TOML from '@iarna/toml';

import { ensureCodexLaunchTrust, normCodex } from '../src/agent-pretrust.js';

const scratchParent = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, 'codex-launch-trust-'));
const physical = join(scratch, 'physical');
const alias = join(scratch, 'alias');
const homeDir = join(scratch, 'home');
mkdirSync(physical);
mkdirSync(homeDir);
symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');

test.after(() => {
  const parent = realpathSync.native(scratchParent);
  const target = realpathSync.native(scratch);
  assert.ok(target.startsWith(parent + sep), 'fixture cleanup stays inside Orbit scratch');
  rmSync(scratch, { recursive: true, force: true });
});

test('Codex launch pretrusts both the Git root and its isolated worktree through a path alias', async () => {
  const projectRoot = join(alias, 'project');
  const spawnCwd = join(projectRoot, '.worktrees', 'run-q1');
  mkdirSync(spawnCwd, { recursive: true });

  const seeded = await ensureCodexLaunchTrust(projectRoot, spawnCwd, { homeDir });
  const rootKey = normCodex(realpathSync.native(projectRoot));
  const worktreeKey = normCodex(realpathSync.native(spawnCwd));
  assert.notEqual(rootKey, worktreeKey);
  assert.equal(seeded.root.key, rootKey);
  assert.equal(seeded.workspace.key, worktreeKey);

  const config = TOML.parse(readFileSync(join(homeDir, '.codex', 'config.toml'), 'utf8'));
  assert.equal(config.projects[rootKey].trust_level, 'trusted');
  assert.equal(config.projects[worktreeKey].trust_level, 'trusted');
});

test('a canonical checkout launch seeds its root once', async () => {
  const projectRoot = join(alias, 'canonical');
  mkdirSync(projectRoot);
  const seeded = await ensureCodexLaunchTrust(projectRoot, projectRoot, { homeDir });
  assert.equal(seeded.workspace, seeded.root);
});
