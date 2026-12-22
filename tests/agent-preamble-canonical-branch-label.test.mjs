// The office-model contract must name the REAL canonical branch fleet-wide.
//
// `configuredCanonicalBranchForProject` returns the branch only when a project
// carries an explicit `worktree.canonicalBranch` (or a workspace-branch layout
// with `gitPublish.branch`). Most projects carry neither — canary-a/b/c and
// cadenze-api among them — so STEP 3 rendered its fallback label and every
// agent on those projects was told to
//
//   "Merge the current canonical branch (the project's current canonical branch)"
//
// which is the template apologising for not knowing. Observed live on
// canary-c q11073/74/75, 2026-08-28: the agents inferred `master` correctly,
// but the contract is fleet-wide instruction and must not depend on the agent
// guessing right.
//
// Orbit already resolves this exact question for the run itself, via
// `resolveCanonicalRef` — configured branch first, else probe git. Naming that
// same answer in the contract means the branch the agent is told to merge is
// by construction the branch Orbit will grade the result against.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { applyAgentPreamble } from '../src/server.js';

const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function repoOnBranch(name, branch) {
  const dir = mkdtempSync(join(SCRATCH_ROOT, `${name}-`));
  git(dir, ['init', '-q', '-b', branch]);
  git(dir, ['config', 'user.email', 'orbit-test@example.com']);
  git(dir, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(dir, 'README.md'), 'canary\n');
  git(dir, ['add', '--', 'README.md']);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  return dir;
}

const stepThreeLine = (text) => String(text || '').split('\n').find(line => line.startsWith('STEP 3')) || '';

test('a project with no configured canonical branch is told its REAL branch, not the fallback label', () => {
  const dir = repoOnBranch('preamble-canonical-master', 'master');
  try {
    // canary-c's exact shape: isolated worktrees, no remote push policy, and
    // no explicit worktree.canonicalBranch anywhere in its settings.
    const projectConfig = { path: dir, gitPublish: { mode: 'commit-only' } };
    const rendered = applyAgentPreamble(projectConfig, dir, 'do the thing');
    const step3 = stepThreeLine(rendered);

    assert.ok(step3, 'STEP 3 is missing from the preamble entirely');
    assert.ok(
      !step3.includes("the project's current canonical branch"),
      `STEP 3 still renders the fallback label: ${step3.slice(0, 200)}`,
    );
    assert.ok(
      step3.includes('Merge current master'),
      `STEP 3 did not name the real branch: ${step3.slice(0, 200)}`,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a non-default branch name is resolved from git, not assumed', () => {
  const dir = repoOnBranch('preamble-canonical-trunk', 'trunk');
  try {
    const projectConfig = { path: dir, gitPublish: { mode: 'commit-only' } };
    const step3 = stepThreeLine(applyAgentPreamble(projectConfig, dir, 'do the thing'));
    assert.ok(step3.includes('Merge current trunk'), `expected trunk, got: ${step3.slice(0, 200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an explicitly configured canonical branch still wins over the probe', () => {
  const dir = repoOnBranch('preamble-canonical-configured', 'master');
  try {
    const projectConfig = {
      path: dir,
      gitPublish: { mode: 'commit-only' },
      settings: { worktree: { canonicalBranch: 'release' } },
    };
    const step3 = stepThreeLine(applyAgentPreamble(projectConfig, dir, 'do the thing'));
    assert.ok(step3.includes('Merge current release'), `expected release, got: ${step3.slice(0, 200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a path that is not a git repository degrades to the fallback label instead of throwing', () => {
  const dir = mkdtempSync(join(SCRATCH_ROOT, 'preamble-canonical-nonrepo-'));
  try {
    const projectConfig = { path: dir, gitPublish: { mode: 'commit-only' } };
    const rendered = applyAgentPreamble(projectConfig, dir, 'do the thing');
    assert.ok(stepThreeLine(rendered), 'STEP 3 must still render for a non-repository path');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
