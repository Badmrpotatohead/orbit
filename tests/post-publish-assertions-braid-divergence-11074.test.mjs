// q11074 (canary-c #31, 2026-08-28): the braid false PARTIAL.
//
// Three agents ran concurrently against the same new file under the Section 1.6
// contract. All three committed, merged each other's work, resolved the
// conflicts by hand, and landed: every work commit is an ancestor of master and
// all fourteen tests passed. Orbit graded #31 PARTIAL on
// `NEEDS_RECOVERY: run/q11074 failed no-self-reversion against refs/heads/master`.
//
// The no-self-reversion check compares, for every path the run wrote, the blob
// in the run's own commit against the blob in the integrated commit and fails
// on any difference. That assertion is only true when nobody else touches those
// paths. Under the office model concurrent agents editing the same region is
// the POINT, so the integrated blob legitimately carries a teammate's work too
// — and the check reads a successful three-way collaboration as the machinery
// having thrown the agent's work away.
//
// The real property is that the work was not LOST. Git already answers that:
// the run commit is an ancestor of the integrated commit, so its contribution
// is in the history, and what the merge resolved on top is the agents' business
// under the "preserve every contributor's work" rail. A path whose integrated
// blob has been returned to its pre-run BASELINE state is still a genuine
// reversion and still fails, ancestry or not.
//
// RED at HEAD, GREEN after the divergence/reversion split.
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

const BOARD = 'src/board.js';

function writeBoard(dir, scorers) {
  const body = scorers.map(([name, impl]) => `  ${name}: ${impl},`).join('\n');
  // `git switch` back to the baseline removes src/ entirely, since the
  // baseline commit predates the file.
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, BOARD), `export const SCORERS = {\n${body}\n};\n`);
}

/**
 * Reproduces the canary-c braid: a remoteless repo, three run branches all
 * creating the same file, landed one after another with real merge
 * resolutions, exactly as the three agents did.
 */
function braidFixture(name) {
  const dir = mkdtempSync(join(SCRATCH_ROOT, `${name}-`));
  git(dir, ['init', '-q', '-b', 'master']);
  git(dir, ['config', 'user.email', 'orbit-test@example.com']);
  git(dir, ['config', 'user.name', 'Orbit Test']);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), 'canary\n');
  git(dir, ['add', '--', 'README.md']);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  const baselineCommit = git(dir, ['rev-parse', 'HEAD']).stdout;

  const ALPHA = ['alpha', '(values) => values.length'];
  const BETA = ['beta', '(values) => values.reduce((a, b) => a + b, 0)'];
  const GAMMA = ['gamma', '(values) => Math.max(...values)'];

  // Agent B (#31) — commits beta on its own branch and never merges: it was
  // first to land, so master had not moved under it yet.
  git(dir, ['switch', '-q', '-c', 'run/q11074', baselineCommit]);
  writeBoard(dir, [BETA]);
  git(dir, ['add', '--', BOARD]);
  git(dir, ['commit', '-q', '-m', '[Canary C] Prompt #31 — Add beta scorer to team board']);
  const betaCommit = git(dir, ['rev-parse', 'HEAD']).stdout;
  git(dir, ['switch', '-q', 'master']);
  git(dir, ['merge', '-q', '--ff-only', betaCommit]);

  // Agent A (#30) — commits alpha, then merges master and preserves beta.
  git(dir, ['switch', '-q', '-c', 'run/q11073', baselineCommit]);
  writeBoard(dir, [ALPHA]);
  git(dir, ['add', '--', BOARD]);
  git(dir, ['commit', '-q', '-m', '[Canary C] Prompt #30 — Add alpha scorer to team board']);
  const alphaCommit = git(dir, ['rev-parse', 'HEAD']).stdout;
  git(dir, ['merge', '-q', '--no-commit', '--no-ff', 'master'], { allowFailure: true });
  writeBoard(dir, [ALPHA, BETA]);
  git(dir, ['add', '--', BOARD]);
  git(dir, ['commit', '-q', '-m', "Merge branch 'master' into run/q11073"]);
  const alphaMerge = git(dir, ['rev-parse', 'HEAD']).stdout;
  git(dir, ['switch', '-q', 'master']);
  git(dir, ['merge', '-q', '--ff-only', alphaMerge]);

  // Agent C (#32) — commits gamma, then merges master and preserves both.
  git(dir, ['switch', '-q', '-c', 'run/q11075', baselineCommit]);
  writeBoard(dir, [GAMMA]);
  git(dir, ['add', '--', BOARD]);
  git(dir, ['commit', '-q', '-m', '[Canary C] Prompt #32 — Add gamma scorer']);
  const gammaCommit = git(dir, ['rev-parse', 'HEAD']).stdout;
  git(dir, ['merge', '-q', '--no-commit', '--no-ff', 'master'], { allowFailure: true });
  writeBoard(dir, [ALPHA, BETA, GAMMA]);
  git(dir, ['add', '--', BOARD]);
  git(dir, ['commit', '-q', '-m', "Merge branch 'master' into run/q11075"]);
  const gammaMerge = git(dir, ['rev-parse', 'HEAD']).stdout;
  git(dir, ['switch', '-q', 'master']);
  git(dir, ['merge', '-q', '--ff-only', gammaMerge]);
  const masterTip = git(dir, ['rev-parse', 'HEAD']).stdout;

  return {
    dir, baselineCommit, betaCommit, alphaCommit, gammaCommit, masterTip,
    inspect: (overrides = {}) => runPostPublishAssertions({
      projectRoot: dir,
      canonicalRef: 'refs/heads/master',
      expectsCommit: true,
      baselineCommit,
      runGit: asyncRunGit,
      ...overrides,
    }),
    close() { rmSync(dir, { recursive: true, force: true }); },
  };
}

test('q11074: a teammate merging the same file is not the machinery reverting your work', async () => {
  const f = braidFixture('q11074-braid');
  try {
    const result = await f.inspect({
      runBranch: 'run/q11074',
      runCommits: [f.betaCommit],
      integratedCommit: f.masterTip,
      verificationCommit: f.betaCommit,
    });

    const reversion = check(result, 'no-self-reversion');
    assert.equal(
      reversion.status,
      'passed',
      `no-self-reversion failed on a successful braid: ${reversion.detail || ''}`,
    );
    assert.equal(result.passed, true, JSON.stringify(result.firstFailure, null, 2));

    const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result });
    assert.equal(gated.verdict, 'shipped', 'a fully landed braid member must not be demoted to partial');
  } finally { f.close(); }
});

test('the last agent in the braid, whose own merge produced the tip, still passes', async () => {
  const f = braidFixture('q11075-braid');
  try {
    const result = await f.inspect({
      runBranch: 'run/q11075',
      runCommits: [f.gammaCommit],
      integratedCommit: f.masterTip,
      verificationCommit: f.gammaCommit,
    });
    assert.equal(check(result, 'no-self-reversion').status, 'passed');
    assert.equal(result.passed, true, JSON.stringify(result.firstFailure, null, 2));
  } finally { f.close(); }
});

test('work actually reverted to its pre-run baseline is STILL an honest failure', async () => {
  const f = braidFixture('q11074-real-reversion');
  try {
    // Someone lands a commit that deletes the board entirely, returning the
    // path to the state it had before any of the three agents ran.
    git(f.dir, ['switch', '-q', 'master']);
    git(f.dir, ['rm', '-q', '--', BOARD]);
    git(f.dir, ['commit', '-q', '-m', 'revert the team board']);
    const revertedTip = git(f.dir, ['rev-parse', 'HEAD']).stdout;

    const result = await f.inspect({
      runBranch: 'run/q11074',
      runCommits: [f.betaCommit],
      integratedCommit: revertedTip,
      verificationCommit: f.betaCommit,
    });

    const reversion = check(result, 'no-self-reversion');
    assert.equal(reversion.status, 'failed', 'a path returned to its baseline state is real work loss');
    assert.ok(
      reversion.reversions.some(item => item.kind === 'integrated-reversion'),
      'the failure must be classified as a reversion',
    );
  } finally { f.close(); }
});

test('a commit that is NOT an ancestor of the integrated result keeps the strict blob comparison', async () => {
  const f = braidFixture('q11074-not-ancestor');
  try {
    // An orphan run commit that never reached master at all: ancestry cannot
    // vouch for it, so divergence must still be reported exactly as before.
    git(f.dir, ['switch', '-q', '-c', 'run/orphan', f.baselineCommit]);
    writeBoard(f.dir, [['delta', '(values) => values.at(-1)']]);
    git(f.dir, ['add', '--', BOARD]);
    git(f.dir, ['commit', '-q', '-m', 'orphan work that never landed']);
    const orphanCommit = git(f.dir, ['rev-parse', 'HEAD']).stdout;
    git(f.dir, ['switch', '-q', 'master']);

    const result = await f.inspect({
      runBranch: 'run/orphan',
      runCommits: [orphanCommit],
      integratedCommit: f.masterTip,
      verificationCommit: orphanCommit,
    });

    const reversion = check(result, 'no-self-reversion');
    assert.equal(reversion.status, 'failed', 'unreachable work must not be excused by the ancestry rule');
  } finally { f.close(); }
});
