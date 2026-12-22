import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

function assertIsolatedLaunchFastPath(source) {
  const start = source.indexOf('const _dedicatedExecutionRoot =');
  const end = source.indexOf('// #6108 — inject a run-scoped post-commit observer', start);
  assert.ok(start >= 0 && end > start, 'isolated launch preparation block must exist');
  const body = source.slice(start, end);

  assert.match(body, /const _claimedIsolatedExecution = Boolean\([\s\S]*?_isoRegistrationOwnership\?\.baselineCommit[\s\S]*?_isoRegistrationOwnership\?\.runBranch/);
  assert.match(body, /_dedicatedExecutionRoot && !_claimedIsolatedExecution\) \{[\s\S]*?runIsolatedPrePromptSync/);
  assert.match(body, /_dedicatedExecutionRoot && !_claimedIsolatedExecution\) \{[\s\S]*?runGitPreflightDirtyCheck/);
  assert.match(body, /const _gitBefore = _claimedIsolationBaseline\s*\?/);
  assert.match(body, /const _canonicalRefResult = _ownedCanonicalRef\s*\?/);
  assert.match(body, /const _fastIsolatedSnapshotEligible = Boolean\(/);
  assert.match(body, /const _missingProtectedBaseline = !row\.initial_snapshot_id/);
  assert.match(body, /_fastSnapshotEligible = \(isolatedSmokeRunnerEnabled \|\| _fastIsolatedSnapshotEligible\)[\s\S]*?&& !_missingProtectedBaseline/);
  assert.match(body, /const canonicalRoot = realpathSync\(resolve\(repositoryRoot\)\)/);
  assert.match(body, /const gitExcludePath = resolveGitExcludePath\(canonicalRoot\)/);
  assert.match(body, /const commonGitDir = realpathSync\(dirname\(dirname\(gitExcludePath\)\)\)/);
  assert.match(body, /for \(const generatedPath of \['AGENTS\.md', 'ORBIT\.md'\]\)/);
  assert.match(body, /generatedBaseline,/);
  assert.match(body, /ensureSnapshot: _ensureHeadOnlySnapshot/);
  assert.match(body, /createSnapshot: _createHeadOnlyAttemptSnapshot/);
  assert.match(body, /_treeDebtClaimSnapshot = _fastIsolatedSnapshotEligible\s*\?/);
  assert.match(body, /queueSetPromptLineageStart\([\s\S]*?provisioned\.rootSnapshot\.snapshotId/);
  assert.match(body, /queueSetPromptAttemptLaunchSnapshot\([\s\S]*?provisioned\.attemptSnapshot\.snapshotId/);
}

test('claimed isolated worktrees reach the CLI without redundant repository-wide launch scans', () => {
  assertIsolatedLaunchFastPath(spawnSource);
});

test('gate fails if isolated pre-pull is made unconditional again', () => {
  const broken = spawnSource.replace(
    '_dedicatedExecutionRoot && !_claimedIsolatedExecution) {',
    '_dedicatedExecutionRoot) {',
  );
  assert.notEqual(broken, spawnSource, 'negative fixture must alter the production guard');
  assert.throws(() => assertIsolatedLaunchFastPath(broken));
});
