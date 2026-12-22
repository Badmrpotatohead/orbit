// Board #48 / Prompt #6583: a cherry-pick candidate may legitimately omit a
// run-path whose exact after-state is already present on the locked canonical
// tip. This is not broad patch forgiveness. A path is removable from the
// residual run patch only when (1) runHead and canonicalTip are identical at
// that path and (2) the candidate leaves the canonical path untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { verifyIntegrationCandidate } from '../src/worktree-run-integration.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ORBIT_TEST_DISABLE_GIT_HOOKS: '1',
      MEMTRACE_PRECOMMIT: 'off',
    },
  }).trim();
}

function writeState(repo, { already, feature }) {
  writeFileSync(join(repo, 'already-present.txt'), `${already}\n`);
  writeFileSync(join(repo, 'feature.txt'), `${feature}\n`);
}

function buildScenario(t, {
  canonicalAlready = 'restored',
  canonicalFeature = 'base',
  candidateAlready = canonicalAlready,
  candidateFeature = 'run change',
} = {}) {
  const repo = mkdtempSync(join(scratchRoot, 'canonical-overlap-6583-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'test@orbit.local']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'core.autocrlf', 'false']);

  writeState(repo, { already: 'restored', feature: 'base' });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['switch', '-qc', 'run/q6583']);
  writeState(repo, { already: 'stale slot contamination', feature: 'base' });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'contaminate the run parent']);
  writeState(repo, { already: 'restored', feature: 'run change' });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', '[Orbit] Prompt #6583 — restore and implement']);
  const runHead = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['switch', '-q', 'master']);
  writeState(repo, { already: canonicalAlready, feature: canonicalFeature });
  writeFileSync(join(repo, 'canonical-only.txt'), 'canonical advanced\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'advance canonical']);
  const canonicalTip = git(repo, ['rev-parse', 'HEAD']);

  writeState(repo, { already: candidateAlready, feature: candidateFeature });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '--allow-empty', '-qm', '[Orbit] Prompt #6583 — adapted candidate']);
  const mergeCommit = git(repo, ['rev-parse', 'HEAD']);

  return { repo, baselineCommit, runHead, canonicalTip, mergeCommit };
}

async function verify(scenario) {
  return await verifyIntegrationCandidate({
    projectRoot: scenario.repo,
    integrationWorktree: scenario.repo,
    baselineCommit: scenario.baselineCommit,
    runHead: scenario.runHead,
    mergeCommit: scenario.mergeCommit,
    canonicalTip: scenario.canonicalTip,
    integrationMethod: 'cherry_pick',
  });
}

test('accepts the residual run patch when canonical already has one exact after-state', async (t) => {
  const result = await verify(buildScenario(t));
  assert.deepEqual(result.problems, [], JSON.stringify(result.problems));
  assert.deepEqual(result.canonicalSatisfiedPaths, ['already-present.txt']);
});

test('refuses omission when canonical does not have the run after-state', async (t) => {
  const result = await verify(buildScenario(t, {
    canonicalAlready: 'different canonical content',
    candidateAlready: 'different canonical content',
  }));
  assert.equal(result.ok, false);
  assert.match(result.problems.join('; '), /does not preserve the attributed run patch/);
});

test('refuses a candidate that regresses a canonical-satisfied path', async (t) => {
  const result = await verify(buildScenario(t, { candidateAlready: 'candidate regression' }));
  assert.equal(result.ok, false);
  assert.match(result.problems.join('; '), /does not preserve the attributed run patch/);
});

test('refuses an empty candidate while a residual run change remains', async (t) => {
  const result = await verify(buildScenario(t, { candidateFeature: 'base' }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.canonicalSatisfiedPaths, ['already-present.txt']);
  assert.match(result.problems.join('; '), /does not preserve the attributed run patch/);
});

test('accepts an empty residual when every run after-state is already canonical', async (t) => {
  const result = await verify(buildScenario(t, {
    canonicalFeature: 'run change',
    candidateFeature: 'run change',
  }));
  assert.deepEqual(result.problems, [], JSON.stringify(result.problems));
  assert.deepEqual(result.canonicalSatisfiedPaths, ['already-present.txt', 'feature.txt']);
});
