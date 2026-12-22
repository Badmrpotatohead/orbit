import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { MAX_RETAINED_GIT_OUTPUT_CHARS, defaultRunGit } from '../src/worktree-run-isolation.js';
import { verifyIntegrationCandidate } from '../src/worktree-run-integration.js';

// #6565: the verifier obtained both patches through the shared git helper, which
// clamps every stdout to 64KB and appends a marker carrying the ORIGINAL length.
// Two textually-identical changes therefore hashed differently -- "retained
// 65536 of 68657 characters" versus "of 68664" -- and a correct cherry-pick
// candidate was rejected as not preserving the run patch. The row settled
// Partial with no commit while its work sat on the run branch.
//
// The fixture below builds a patch comfortably over the clamp, with an
// interleaving canonical commit touching the SAME file, which is what makes the
// two patch texts differ in length at all. It uses a scratch repo rather than
// live SHAs so it cannot rot the way the q536/q527 fixture did.

const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function bigBody(tag, lines) {
  return Array.from({ length: lines }, (_, i) => `${tag} line ${i} ${'x'.repeat(60)}`).join('\n') + '\n';
}

// The real #6565 shape, reproduced exactly: the interleaving canonical commit
// touches the SAME file as the run, but in a region far from the run's hunks.
// So the two diffs carry identical hunks -- identical patch-ids -- while their
// total byte length differs, because `--full-index` writes the preimage blob
// hash into each `index` line and those blobs are not the same object.
// patch-id ignores index lines; the 64KB clamp does not, and its marker embeds
// the original length. That is how two identical changes hashed differently.
function fileWith(headerTag, bodyTag, bodyLines) {
  return `${headerTag} header line A\n${headerTag} header line B\n${headerTag} header line C\n`
    + Array.from({ length: 40 }, (_, i) => `stable separator ${i}`).join('\n') + '\n'
    + bigBody(bodyTag, bodyLines);
}

function fixture() {
  const repo = mkdtempSync(join(SCRATCH_ROOT, 'verify-large-patch-'));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.com']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'app.js'), fileWith('base', 'base', 40));
  git(repo, ['add', '--', 'app.js']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']);

  // The run rewrites the BODY. Its patch is far larger than the 64KB clamp.
  git(repo, ['switch', '-q', '-c', 'run/q6565']);
  writeFileSync(join(repo, 'app.js'), fileWith('base', 'run', 1400));
  git(repo, ['add', '--', 'app.js']);
  git(repo, ['commit', '-q', '-m', '[Orbit] Prompt #6565 - large change']);
  const runHead = git(repo, ['rev-parse', 'HEAD']);

  // Canonical moves underneath the run, editing the HEADER of the same file.
  git(repo, ['switch', '-q', 'master']);
  writeFileSync(join(repo, 'app.js'), fileWith('canonical', 'base', 40));
  git(repo, ['add', '--', 'app.js']);
  git(repo, ['commit', '-q', '-m', 'interleaving canonical work']);
  const canonicalTip = git(repo, ['rev-parse', 'HEAD']);

  // The adapted candidate: canonical's header plus the run's body. This is
  // exactly what an adapted cherry-pick produces, and it genuinely preserves
  // the run's change.
  writeFileSync(join(repo, 'app.js'), fileWith('canonical', 'run', 1400));
  git(repo, ['add', '--', 'app.js']);
  git(repo, ['commit', '-q', '-m', '[Orbit] Prompt #6565 - large change']);
  const mergeCommit = git(repo, ['rev-parse', 'HEAD']);

  return { repo, baselineCommit, runHead, mergeCommit, canonicalTip, close() { rmSync(repo, { recursive: true, force: true }); } };
}

test('the git helper clamps by default, reports it, and can be told to hand back the bytes', () => {
  const f = fixture();
  try {
    const args = ['diff', '--binary', '--full-index', f.baselineCommit, f.runHead, '--', '.'];
    const clamped = defaultRunGit(f.repo, args, { trimOutput: false });
    const full = defaultRunGit(f.repo, args, { trimOutput: false, retainFullOutput: true });

    assert.ok(full.stdout.length > MAX_RETAINED_GIT_OUTPUT_CHARS,
      'the fixture patch must exceed the clamp or this suite proves nothing');
    assert.equal(clamped.stdoutTruncated, true, 'a clamped read must say so');
    assert.equal(full.stdoutTruncated, false, 'a full read must not claim truncation');
    assert.equal(clamped.stdout.length, MAX_RETAINED_GIT_OUTPUT_CHARS);
    assert.match(clamped.stdout, /\[Orbit git stdout truncated: retained \d+ of \d+ characters\]/,
      'the clamped form embeds the original length, which is why hashing it is unsound');
  } finally { f.close(); }
});

// HONEST COVERAGE NOTE: this case was measured GREEN at the pre-fix revision
// too, so it is a non-regression instrument, NOT proof of the fix. In a scratch
// repo the semantic fallback (reverse-apply the run patch off the candidate and
// require the canonical tip back) rescues the truncated comparison; in the live
// repo it did not. The fix's real proof is a direct reproduction against the
// commits from the incident -- verifyIntegrationCandidate on run 84209b183
// against candidate 6fb8a0682 at tip 009c1faae returned
// ok:false "does not preserve the attributed run patch" before the change and
// ok:true after it, with no other input altered. Cases 1 and 4 below ARE red at
// the pre-fix revision and are what this suite genuinely pins.
test('an adapted candidate carrying an over-clamp patch verifies instead of being falsely rejected', async () => {
  const f = fixture();
  try {
    const result = await verifyIntegrationCandidate({
      projectRoot: f.repo,
      integrationWorktree: f.repo,
      baselineCommit: f.baselineCommit,
      runHead: f.runHead,
      mergeCommit: f.mergeCommit,
      canonicalTip: f.canonicalTip,
      integrationMethod: 'cherry_pick',
      ignoredPaths: [],
    });
    assert.deepEqual(result.problems, [], 'a candidate preserving the run patch must not be rejected');
    assert.equal(result.ok, true);
  } finally { f.close(); }
});

test('a candidate that genuinely drops the run change is still rejected', async () => {
  // The fix must not become "large patches always pass".
  const f = fixture();
  try {
    // Build a candidate on the canonical tip that does NOT carry the run change.
    git(f.repo, ['switch', '-q', '--detach', f.canonicalTip]);
    writeFileSync(join(f.repo, 'unrelated.js'), 'unrelated later edit\n');
    git(f.repo, ['add', '--', 'unrelated.js']);
    git(f.repo, ['commit', '-q', '-m', 'unrelated work']);
    const impostor = git(f.repo, ['rev-parse', 'HEAD']);

    const result = await verifyIntegrationCandidate({
      projectRoot: f.repo,
      integrationWorktree: f.repo,
      baselineCommit: f.baselineCommit,
      runHead: f.runHead,
      mergeCommit: impostor,
      canonicalTip: f.canonicalTip,
      integrationMethod: 'cherry_pick',
      ignoredPaths: [],
    });
    assert.equal(result.ok, false);
    assert.ok(result.problems.some(problem => /does not preserve the attributed run patch/.test(problem)),
      `expected a preservation failure, saw ${JSON.stringify(result.problems)}`);
  } finally { f.close(); }
});

test('a truncated patch read reports inability to verify, never a preservation failure', async () => {
  // If the bytes were never fully read, "does not preserve the run patch" is a
  // claim the evidence cannot support. That conflation is what made #6565 read
  // as a real rejection.
  const f = fixture();
  try {
    const truncatingGit = (cwd, args, options = {}) => {
      const result = defaultRunGit(cwd, args, { ...options, retainFullOutput: false });
      return result;
    };
    const result = await verifyIntegrationCandidate({
      projectRoot: f.repo,
      integrationWorktree: f.repo,
      baselineCommit: f.baselineCommit,
      runHead: f.runHead,
      mergeCommit: f.mergeCommit,
      canonicalTip: f.canonicalTip,
      integrationMethod: 'cherry_pick',
      ignoredPaths: [],
      runGit: truncatingGit,
    });
    assert.equal(result.ok, false);
    assert.ok(result.problems.some(problem => /truncated before comparison/.test(problem)),
      `expected an inability-to-verify problem, saw ${JSON.stringify(result.problems)}`);
    assert.ok(!result.problems.some(problem => /does not preserve the attributed run patch/.test(problem)),
      'a truncated read must not be reported as a preservation failure');
  } finally { f.close(); }
});
