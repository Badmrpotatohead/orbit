import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { MAX_RETAINED_GIT_OUTPUT_CHARS, defaultRunGit } from '../src/worktree-run-isolation.js';
import { applySettlementVerdictGates, runPostPublishAssertions } from '../src/post-publish-assertions.js';

// Second instance of the #6565 class. `stablePatchId` read `git show --binary`
// through the clamped helper and hashed the result, so above 64KB it hashed a
// truncation marker. That function powers `stablePatchTwin`, which the
// reachability delivery check depends on -- so the fix shipped earlier the same
// day (accept integration's recorded commit when it is a proven patch twin)
// would have silently stopped working for any commit with a patch over 64KB,
// and a fully delivered cherry-pick would have been gated to partial again.

const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

function git(cwd, args) {
  // Disposable fixture repositories must not inherit Orbit's prompt-number
  // commit hook from the parent worktree.
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function body(tag, lines) {
  return Array.from({ length: lines }, (_, i) => `${tag} line ${i} ${'y'.repeat(60)}`).join('\n') + '\n';
}

function fixture() {
  const repo = mkdtempSync(join(SCRATCH_ROOT, 'stable-patch-id-'));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.com']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'app.js'), body('base', 40));
  writeFileSync(join(repo, 'other.txt'), 'base\n');
  git(repo, ['add', '--', 'app.js', 'other.txt']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']);

  // A run whose patch is comfortably over the clamp.
  git(repo, ['switch', '-q', '-c', 'run/q6565b']);
  writeFileSync(join(repo, 'app.js'), body('run', 1400));
  git(repo, ['add', '--', 'app.js']);
  git(repo, ['commit', '-q', '-m', '[Orbit] Prompt #6565b - large change']);
  const runCommit = git(repo, ['rev-parse', 'HEAD']);

  // Canonical moves, then the run is cherry-picked onto it: a genuine twin with
  // a different commit identity, which is exactly the delivery shape.
  git(repo, ['switch', '-q', 'master']);
  writeFileSync(join(repo, 'other.txt'), 'moved by another prompt\n');
  git(repo, ['add', '--', 'other.txt']);
  git(repo, ['commit', '-q', '-m', 'interleaving canonical work']);
  git(repo, ['cherry-pick', runCommit]);
  const integratedCommit = git(repo, ['rev-parse', 'HEAD']);

  return { repo, baselineCommit, runCommit, integratedCommit, close() { rmSync(repo, { recursive: true, force: true }); } };
}

test('the fixture patch really does exceed the clamp, or this suite proves nothing', () => {
  const f = fixture();
  try {
    const patch = defaultRunGit(f.repo, ['show', '--format=', '--binary', f.runCommit], {
      trimOutput: false, retainFullOutput: true,
    });
    assert.ok(patch.stdout.length > MAX_RETAINED_GIT_OUTPUT_CHARS,
      `expected an over-clamp patch, saw ${patch.stdout.length} characters`);
    const clamped = defaultRunGit(f.repo, ['show', '--format=', '--binary', f.runCommit], { trimOutput: false });
    assert.equal(clamped.stdoutTruncated, true);
  } finally { f.close(); }
});

// HONEST COVERAGE NOTE: this case was measured GREEN at the pre-fix revision.
// In this fixture both patches are the same size, so the clamp truncates both
// to an identical marker and the ids collide -- the twin is recognised by
// accident, on evidence that was never read. The false NEGATIVE needs the two
// patches to differ in length, which is what happened live in #6565 and what
// integration-verify-large-patch-6565 covers for the verifier path. So this is
// a non-regression instrument, not proof. The case below IS red at the pre-fix
// revision and is what genuinely pins this change.
test('an over-clamp cherry-pick is still recognised as a patch twin and settles shipped', async () => {
  const f = fixture();
  try {
    const result = await runPostPublishAssertions({
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      runBranch: 'run/q6565b',
      runCommits: [f.runCommit],
      attributionSource: 'recorded',
      verificationCommit: f.runCommit,      // the re-anchor has NOT landed yet
      integratedCommit: f.integratedCommit,
      integrationMethod: 'cherry_pick',
      baselineCommit: f.baselineCommit,
      expectsCommit: true,
    });

    const reachability = result.checks.find(check => check.name === 'reachability');
    assert.equal(reachability.deliveryIdentity, 'integrated-patch-twin',
      'the twin must be recognised even though the patch exceeds the clamp');
    assert.equal(result.passed, true, result.firstFailure?.detail);
    assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result }).verdict, 'shipped');
  } finally { f.close(); }
});

test('a truncated patch read yields no patch identity rather than a confident wrong one', async () => {
  const f = fixture();
  try {
    // Force the pre-fix read shape. A wrong-but-confident id is the dangerous
    // outcome; null makes callers fall through to their stricter comparisons.
    const clampingGit = (cwd, args, options = {}) =>
      defaultRunGit(cwd, args, { ...options, retainFullOutput: false });

    const result = await runPostPublishAssertions({
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      runBranch: 'run/q6565b',
      runCommits: [f.runCommit],
      attributionSource: 'recorded',
      verificationCommit: f.runCommit,
      integratedCommit: f.integratedCommit,
      integrationMethod: 'cherry_pick',
      baselineCommit: f.baselineCommit,
      expectsCommit: true,
      runGit: clampingGit,
    });

    const reachability = result.checks.find(check => check.name === 'reachability');
    assert.notEqual(reachability.deliveryIdentity, 'integrated-patch-twin',
      'without the full patch there is no proof of twinship, so it must not be claimed');
  } finally { f.close(); }
});
