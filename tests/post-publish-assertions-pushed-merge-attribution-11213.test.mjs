// Round 7 (2026-08-29, canary-b/canary-c): the false PARTIAL class that only
// appears under `gitPublish: push-upstream`.
//
// 7 of 19 rows graded PARTIAL while their agent reported `STATUS: Shipped`,
// their work reached origin/master, and the canary suites passed. Rounds 5 and
// 6 — identical in every other production-shape dimension — had zero partials.
// The only thing that changed was the publish contract.
//
// Measured on q11213 (canary-c #74, "Add evens stage"):
//   own commit      72f8cd7  src/pipeline.js, tests/pipeline.test.mjs
//   run branch tip  4ccbf45  "Merge remote-tracking branch 'origin/master'
//                             into run/q11213"  <- the Section 1.6 contract
//   integrated      3a4e1b4  Orbit's CHERRY-PICK of 72f8cd7 (pipeline.* only)
//   graded          PARTIAL — "no-self-reversion ... Run-written paths differ
//                             from the integrated result: src/registry.js,
//                             tests/registry.test.mjs"
// src/registry.js was never this run's work. It arrived in the run branch
// through the merge the office model REQUIRES the agent to perform.
//
// Two inputs to the assertion inherit that merge and both are wrong:
//   1. `branchRangePaths` = `git diff baseline..runBranchTip`, which under the
//      office model enumerates every path every teammate touched, and attributes
//      all of them to this run.
//   2. `expectedRunCommit` = `runBranchTip`, so the blob compared against the
//      integrated result is read out of a merge containing teammates' work
//      rather than out of the run's own commit.
// The q11074 ancestry rail cannot rescue either one, because Orbit integrated by
// cherry-pick: the rewritten commit is not a descendant of the merge, so
// `runCommitIsIntegrated` is false and the strict blob comparison stands.
//
// The file already states the correct principle three lines above the defect:
// when `attributionSource === 'recorded'` the recorded SHAs are authoritative
// and "must not be replaced with a branch tip". `commits` honours that;
// `expectedRunCommit` and `branchRangePaths` do not.
//
// RED at HEAD, GREEN once recorded attribution is honoured by all three.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { defaultRunGit } from '../src/worktree-run-isolation.js';
import {
  applySettlementVerdictGates,
  runPostPublishAssertions,
} from '../src/post-publish-assertions.js';

const asyncRunGit = async (...args) => defaultRunGit(...args);

const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
  });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

const check = (result, name) => result.checks.find(item => item.name === name);

const PIPELINE = 'src/pipeline.js';
const REGISTRY = 'src/registry.js';

function writeStages(dir, stages) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, PIPELINE), `export const STAGES = {\n${stages.map(s => `  ${s},`).join('\n')}\n};\n`);
}

function writeValidators(dir, validators) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, REGISTRY), `export const VALIDATORS = {\n${validators.map(v => `  ${v},`).join('\n')}\n};\n`);
}

/**
 * Reproduces the round-7 canary-c shape exactly:
 *   - a teammate lands work on src/registry.js while our agent runs;
 *   - our agent commits src/pipeline.js on run/q11213, then performs the
 *     Section 1.6 merge of the moved canonical branch into its own run branch;
 *   - Orbit integrates our agent's OWN commit onto master by cherry-pick,
 *     which is what `integration_method = cherry_pick` recorded on all four
 *     canary-c partials.
 */
function pushedMergeFixture(name) {
  const dir = mkdtempSync(join(SCRATCH_ROOT, `${name}-`));
  git(dir, ['init', '-q', '-b', 'master']);
  git(dir, ['config', 'user.email', 'orbit-test@example.com']);
  git(dir, ['config', 'user.name', 'Orbit Test']);
  writeStages(dir, ['identity: (rows) => rows']);
  writeValidators(dir, ['isString: (v) => typeof v === "string"']);
  git(dir, ['add', '--', PIPELINE, REGISTRY]);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  const baselineCommit = git(dir, ['rev-parse', 'HEAD']).stdout;

  // Our agent: its own single commit, touching ONLY src/pipeline.js.
  git(dir, ['switch', '-q', '-c', 'run/q11213', baselineCommit]);
  writeStages(dir, ['identity: (rows) => rows', 'evens: (rows) => rows.filter((r) => r % 2 === 0)']);
  git(dir, ['add', '--', PIPELINE]);
  git(dir, ['commit', '-q', '-m', '[Canary C] Prompt #74 — Add evens stage']);
  const runCommit = git(dir, ['rev-parse', 'HEAD']).stdout;

  // A teammate lands src/registry.js on canonical while we were working.
  git(dir, ['switch', '-q', 'master']);
  writeValidators(dir, ['isString: (v) => typeof v === "string"', 'hasLength: (v) => v.length > 0']);
  git(dir, ['add', '--', REGISTRY]);
  git(dir, ['commit', '-q', '-m', '[Canary C] Prompt #72 — Add hasLength validator']);
  const teammateCommit = git(dir, ['rev-parse', 'HEAD']).stdout;

  // The Section 1.6 finalization contract: the agent merges canonical into its
  // OWN run branch before publishing. This is required behaviour, not drift.
  git(dir, ['switch', '-q', 'run/q11213']);
  git(dir, ['merge', '-q', '--no-ff', '-m', "Merge remote-tracking branch 'origin/master' into run/q11213", 'master']);
  const runBranchTip = git(dir, ['rev-parse', 'HEAD']).stdout;

  // Orbit integrates by cherry-pick, rewriting the agent's commit onto master.
  git(dir, ['switch', '-q', 'master']);
  git(dir, ['cherry-pick', runCommit]);
  const integratedCommit = git(dir, ['rev-parse', 'HEAD']).stdout;

  return {
    dir, baselineCommit, runCommit, teammateCommit, runBranchTip, integratedCommit,
    inspect: (overrides = {}) => runPostPublishAssertions({
      projectRoot: dir,
      canonicalRef: 'refs/heads/master',
      expectsCommit: true,
      baselineCommit,
      attributionSource: 'recorded',
      runBranch: 'run/q11213',
      runCommits: [runCommit],
      integratedCommit,
      verificationCommit: runCommit,
      integrationMethod: 'cherry_pick',
      runGit: asyncRunGit,
      ...overrides,
    }),
    close() { rmSync(dir, { recursive: true, force: true }); },
  };
}

test('q11213: a teammate path pulled in by the office-model merge is not this run\'s written path', async () => {
  const f = pushedMergeFixture('q11213-paths');
  try {
    const result = await f.inspect();
    assert.ok(
      result.runWrittenPaths.includes(PIPELINE),
      'the run\'s own path must be attributed to it',
    );
    assert.ok(
      !result.runWrittenPaths.includes(REGISTRY),
      `src/registry.js was a teammate's work merged in by the Section 1.6 contract, not this run's: ${JSON.stringify(result.runWrittenPaths)}`,
    );
  } finally { f.close(); }
});

test('q11213: recorded attribution compares the run\'s OWN commit, not its merge tip', async () => {
  const f = pushedMergeFixture('q11213-identity');
  try {
    const result = await f.inspect();
    const reversion = check(result, 'no-self-reversion');
    assert.equal(
      reversion.expectedRunCommit,
      f.runCommit,
      'the recorded run commit is authoritative under attributionSource=recorded',
    );
    assert.notEqual(
      reversion.expectedRunCommit,
      f.runBranchTip,
      'the merge tip carries teammates\' work and cannot stand for what this run wrote',
    );
  } finally { f.close(); }
});

test('q11213: a cherry-picked, fully landed, green run under push-upstream is NOT partial', async () => {
  const f = pushedMergeFixture('q11213-verdict');
  try {
    const result = await f.inspect();
    const reversion = check(result, 'no-self-reversion');
    assert.equal(
      reversion.status,
      'passed',
      `no-self-reversion failed on landed work: ${reversion.detail || ''}`,
    );
    assert.equal(result.passed, true, JSON.stringify(result.firstFailure, null, 2));

    const gated = applySettlementVerdictGates({
      verdict: 'shipped',
      postPublishAssertions: result,
      agentReportStatus: 'Shipped',
    });
    assert.equal(
      gated.verdict,
      'shipped',
      'the agent reported Shipped and the work is on canonical; demoting it to partial is a lying verdict',
    );
  } finally { f.close(); }
});

test('real work loss under the same push-upstream shape STILL fails honestly', async () => {
  const f = pushedMergeFixture('q11213-real-loss');
  try {
    // Canonical is moved back so src/pipeline.js returns to its pre-run
    // baseline: the agent's stage is genuinely gone.
    git(f.dir, ['switch', '-q', 'master']);
    writeStages(f.dir, ['identity: (rows) => rows']);
    git(f.dir, ['add', '--', PIPELINE]);
    git(f.dir, ['commit', '-q', '-m', 'drop the evens stage']);
    const revertedTip = git(f.dir, ['rev-parse', 'HEAD']).stdout;

    const result = await f.inspect({ integratedCommit: revertedTip });
    const reversion = check(result, 'no-self-reversion');
    assert.equal(reversion.status, 'failed', 'a path returned to its baseline state is real work loss');
    assert.ok(
      reversion.reversions.some(item => item.path === PIPELINE && item.kind === 'integrated-reversion'),
      `the failure must name the run's own reverted path: ${JSON.stringify(reversion.reversions)}`,
    );
  } finally { f.close(); }
});
