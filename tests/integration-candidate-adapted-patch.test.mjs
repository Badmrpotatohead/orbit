// q10804 (2026-08-20 batch): a run forked, canonical moved before integration,
// and the cherry-pick machinery produced an ADAPTED commit — mechanically
// correct, semantically identical to the run commit, but textually different
// because surrounding context lines moved with the canonical advance.
// verifyIntegrationCandidate compared stable patch-ids, saw them differ, and
// refused its own correct candidate. The row stranded with a real commit.
//
// The corrected rule: stable patch-id stays the cheap primary proof. On a
// mismatch, the verifier falls back to SEMANTIC equivalence — reverse-applying
// the ORIGINAL run patch onto the candidate's tree must reproduce the locked
// canonical tip exactly, outside the ignored paths. Mechanical adaptation
// passes; any change in what the patch DOES still refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { verifyIntegrationCandidate } from '../src/worktree-run-integration.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

const BASE_LINES = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).concat(['']);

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

/**
 * One repo exercising the adapted-cherry-pick shape.
 *
 * The run edits line 4; the canonical advance edits line 2. The two hunks sit
 * inside each other's context window, so the adapted diff is textually
 * different from the original while changing exactly the same thing.
 */
function buildScenario(t, { drift = false, corruptResolution = false, touchIgnored = false } = {}) {
  const repo = mkdtempSync(join(scratchRoot, `adapted-q10804-`));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'test@orbit.local']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'file.txt'), BASE_LINES.join('\n'));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['switch', '-qc', 'run/q10804']);
  const runLines = [...BASE_LINES];
  runLines[3] = 'line 4 (changed by the run)';
  writeFileSync(join(repo, 'file.txt'), runLines.join('\n'));
  if (touchIgnored) writeFileSync(join(repo, 'COMPLETION_LOG.md'), '# Completion Log\nappended by the run\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', '[Orbit] Prompt #10804 — run work']);
  const runHead = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['switch', '-q', 'master']);
  if (drift) {
    const drifted = [...BASE_LINES];
    drifted[1] = 'line 2 (canonical moved)';
    writeFileSync(join(repo, 'file.txt'), drifted.join('\n'));
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'advance canonical near the run context']);
  }
  const canonicalTip = git(repo, ['rev-parse', 'HEAD']);

  if (corruptResolution) {
    // Not the run's change: same location, different meaning. This is what a
    // genuinely wrong candidate looks like, and it must refuse in both worlds.
    const resolved = [...BASE_LINES];
    resolved[1] = drift ? 'line 2 (canonical moved)' : 'line 2';
    resolved[3] = 'line 4 (resolved differently than the run intended)';
    writeFileSync(join(repo, 'file.txt'), resolved.join('\n'));
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', '[Orbit] Prompt #10804 — run work']);
  } else {
    git(repo, ['cherry-pick', runHead]);
  }
  const mergeCommit = git(repo, ['rev-parse', 'HEAD']);

  return { repo, baselineCommit, runHead, canonicalTip, mergeCommit };
}

async function verify(scenario, overrides = {}) {
  return await verifyIntegrationCandidate({
    projectRoot: scenario.repo,
    integrationWorktree: scenario.repo,
    baselineCommit: scenario.baselineCommit,
    runHead: scenario.runHead,
    mergeCommit: scenario.mergeCommit,
    canonicalTip: scenario.canonicalTip,
    integrationMethod: 'cherry_pick',
    ...overrides,
  });
}

test('(guard) a straight pick with no canonical drift verifies as today', async (t) => {
  const s = buildScenario(t, { drift: false });
  const v = await verify(s);
  assert.deepEqual(v.problems, [], JSON.stringify(v.problems));
});

test('(guard) a candidate that resolves the change DIFFERENTLY is still refused', async (t) => {
  const s = buildScenario(t, { drift: true, corruptResolution: true });
  const v = await verify(s);
  assert.equal(v.ok, false, 'a semantically different candidate must never pass');
  assert.ok(v.problems.some(p => /preserve the attributed run patch/.test(p)), JSON.stringify(v.problems));
});

test('an adapted pick after canonical drift is accepted (q10804)', async (t) => {
  const s = buildScenario(t, { drift: true });
  const v = await verify(s);
  assert.deepEqual(v.problems, [], `the adapted pick carries exactly the run change; got ${JSON.stringify(v.problems)}`);
});

test('adaptation plus a carried ignored-path change is accepted', async (t) => {
  const s = buildScenario(t, { drift: true, touchIgnored: true });
  const v = await verify(s, { ignoredPaths: ['COMPLETION_LOG.md'] });
  assert.deepEqual(v.problems, [], JSON.stringify(v.problems));
});
