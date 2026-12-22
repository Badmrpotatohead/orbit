// Snapshot transient-git-error classification (2026-07-19).
//
// A momentarily unreadable loose object under concurrent git activity on
// Windows is a visibility RACE, not corruption. Treating the first such failure
// as SNAPSHOT_CORRUPT made Orbit fail-closed on healthy repos and refuse to run
// (HereForIt #1418). The snapshot git helper now retries this narrow class
// before surfacing it. These tests pin what counts as transient vs genuine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isTransientGitError, readRepositorySnapshot, SNAPSHOT_RETRY_BACKOFF_MS, snapshotFailureEvidence, writeSnapshotAtomic } from '../src/repository-snapshot.js';
import { repositoryOverlapReason } from '../src/terminal-reason.js';

test('real transient git glitches are classified transient (retryable)', () => {
  for (const msg of [
    'fatal: unable to read df967b96a579e45a18b8251732d16804b2e56a55',
    'error: object file .git/objects/ab/cd is empty',
    'fatal: loose object abc123 is corrupt',
    'error: cannot read object for abc',
    'fatal: resource temporarily unavailable',
    'TIMEOUT git rev-parse --show-toplevel',
    'git merge-base timed out after 30000ms',
  ]) {
    assert.equal(isTransientGitError({ stderr: msg }), true, `should be transient: ${msg}`);
    assert.equal(isTransientGitError(new Error(msg)), true, `Error form: ${msg}`);
  }
});

test('timeout evidence preserves the failed command and drives an observed-cause headline', () => {
  const error = Object.assign(new Error('git command timed out'), {
    stderr: 'TIMEOUT git rev-parse --show-toplevel',
    snapshotGit: { argv: ['rev-parse', '--show-toplevel'], elapsedMs: 30_000, exitCode: null, timedOut: true, objectReadFailure: false },
  });
  const evidence = snapshotFailureEvidence(error, 'capture-repository-state');
  const reason = repositoryOverlapReason('SNAPSHOT_CORRUPT', { failureEvidence: evidence });
  assert.deepEqual(evidence.argv, ['rev-parse', '--show-toplevel']);
  assert.equal(evidence.elapsedMs, 30_000);
  assert.match(reason.headline, /timed out/i);
  assert.doesNotMatch(reason.headline, /git fsck/i);
  assert.deepEqual(SNAPSHOT_RETRY_BACKOFF_MS, [500, 1_000, 2_000, 4_000]);
});

test('a corrupted snapshot artifact names the artifact and preserves its throw site', () => {
  const snapshotsDir = mkdtempSync(join(tmpdir(), 'orbit-snapshot-corrupt-'));
  const snapshotId = '11111111-1111-4111-8111-111111111111';
  try {
    writeSnapshotAtomic({ schemaVersion: 1, snapshotId }, snapshotsDir);
    writeFileSync(join(snapshotsDir, `${snapshotId}.json`), '{not json');
    assert.throws(() => readRepositorySnapshot(snapshotId, snapshotsDir), error => {
      const evidence = error.snapshotEvidence;
      const reason = repositoryOverlapReason('SNAPSHOT_CORRUPT', { failureEvidence: evidence });
      assert.equal(evidence.throwSite, 'snapshot-json-unreadable');
      assert.match(reason.headline, /snapshot artifact/i);
      assert.doesNotMatch(reason.headline, /git fsck/i);
      return true;
    });
  } finally { rmSync(snapshotsDir, { recursive: true, force: true }); }
});

test('genuine non-transient failures are NOT retried', () => {
  for (const msg of [
    'fatal: not a git repository',
    'error: pathspec did not resolve',
    'fatal: Authentication failed',
    'merge conflict in file.js',
    'fatal: did not match any file(s) known to git',
    '',
  ]) {
    assert.equal(isTransientGitError({ stderr: msg }), false, `should NOT be transient: ${msg}`);
  }
});
