// #6133 — safe canonical worktree projection and drift visibility.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  clearCanonicalWorktreeDriftsForTests,
  detectCanonicalWorktreeDrift,
  getCanonicalWorktreeDrifts,
} from '../src/canonical-worktree-sync.js';
import { runGitInWorker } from '../src/git-executor.js';
import { defaultRunGitAsync } from '../src/worktree-run-isolation.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');

function gitRepo() {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'canonical-sync-6133-'));
  const git = (args) => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git(['init', '-b', 'master']);
  git(['config', 'user.email', 'orbit-test@sivants.local']);
  git(['config', 'user.name', 'Orbit Test']);
  git(['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'source.txt'), 'before\n');
  git(['add', '--', 'source.txt']);
  git(['commit', '-m', 'base']);
  return { root, git };
}

function createCommit({ root, git, branch, content }) {
  const base = git(['rev-parse', 'master']);
  git(['switch', '-c', branch, base]);
  writeFileSync(join(root, 'source.txt'), content);
  git(['add', '--', 'source.txt']);
  git(['commit', '-m', branch]);
  const tip = git(['rev-parse', 'HEAD']);
  git(['switch', 'master']);
  return { base, tip };
}

test('startup drift detection names the paths and adds browsable reference evidence', async () => {
  const { root, git } = gitRepo();
  const logs = [];
  try {
    const { base, tip } = createCommit({ root, git, branch: 'run-startup', content: 'committed-only\n' });
    git(['update-ref', 'refs/heads/master', tip, base]);

    const drift = await detectCanonicalWorktreeDrift({
      projectRoot: root,
      project: 'fixture',
      log: message => logs.push(message),
    });
    const inventory = buildNeedsYouInventory({ canonicalWorktreeDrifts: getCanonicalWorktreeDrifts() });

    assert.equal(drift.files, 1);
    assert.deepEqual(drift.paths, ['source.txt']);
    assert.ok(logs.includes(`[integration] canonical-worktree-drift files=1 head=${tip}`));
    assert.deepEqual(inventory.needsYou, []);
    assert.equal(inventory.reference.length, 1);
    assert.equal(inventory.reference[0].kind, 'canonical_worktree_drift');
    assert.equal(inventory.reference[0].metadata.files, 1);
    assert.deepEqual(inventory.reference[0].metadata.paths, ['source.txt']);
  } finally {
    clearCanonicalWorktreeDriftsForTests();
    rmSync(root, { recursive: true, force: true });
  }
});
