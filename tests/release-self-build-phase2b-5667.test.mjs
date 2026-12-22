import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import test from 'node:test';

import { ensureSelfBuildSchema } from '../src/self-build-schema.js';
import { createSelfBuildRequest, updateSelfBuildArtifactSpec } from '../src/modules/release-self-build.js';
import {
  acquireStagingLease,
  inspectStagingDurability,
  normalizeArtifactSpec,
  recoverStagingBuild,
  stageSelfBuildArtifacts,
  STAGING_INSPECTION_REASONS,
} from '../src/modules/artifact-staging.js';

const repoRoot = resolve(import.meta.dirname, '..');
const testRootBase = join(repoRoot, '.tmp', 'phase2b-5667');
const pinnedCommit = 'a'.repeat(40);

function dbAdapter() {
  const db = new DatabaseSync(':memory:');
  db.transaction = fn => () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  ensureSelfBuildSchema(db);
  return db;
}

async function fixture(t, { artifacts = null } = {}) {
  await mkdir(testRootBase, { recursive: true });
  const root = join(testRootBase, randomUUID());
  const worktree = join(root, 'worktree');
  const releaseBuildsRoot = join(root, 'release-builds');
  await mkdir(join(worktree, 'dist'), { recursive: true });
  await writeFile(join(worktree, 'dist', 'orbit.exe'), 'installer-payload', 'utf8');
  await writeFile(join(worktree, 'dist', 'latest.yml'), 'version: 1\n', 'utf8');
  await mkdir(releaseBuildsRoot, { recursive: true });
  const db = dbAdapter();
  const artifactSpec = normalizeArtifactSpec({
    artifacts: artifacts || [
      { source_relative_path: 'dist/*.exe', destination_relative_path: 'release/orbit.exe', role: 'installer', required: true },
      { source_relative_path: 'dist/latest.yml', destination_relative_path: 'release/latest.yml', role: 'update_metadata', required: true },
    ],
  });
  const buildId = randomUUID();
  createSelfBuildRequest({
    db,
    legacyBuildId: 1,
    project: 'orbit',
    target: 'win',
    buildId,
    pinnedCommit,
    artifactSpec,
    hostPlatform: process.platform,
    hostIdentity: `test-host:${process.platform}`,
  });
  db.prepare(`
    UPDATE self_builds
       SET phase = 'artifact_staging', worktree_path = @worktree
     WHERE build_id = @build_id
  `).run({ build_id: buildId, worktree });
  const getRow = () => db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(buildId);
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { db, root, worktree, releaseBuildsRoot, buildId, artifactSpec, getRow };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

test('artifact request is a frozen immutable contract and staging never re-reads the live spec', async t => {
  const context = await fixture(t);
  const original = context.getRow();
  const request = JSON.parse(original.artifact_request_json);
  const liveSpec = JSON.parse(original.artifact_spec_json);
  assert.deepEqual(request.artifact_spec, liveSpec);
  assert.equal(request.pinned_commit, pinnedCommit);
  assert.equal(request.requested_target, 'win');
  assert.match(request.spec_hash, /^[0-9a-f]{64}$/);

  const driftedLiveSpec = normalizeArtifactSpec({ artifacts: ['dist/does-not-exist.zip'] });
  updateSelfBuildArtifactSpec({ db: context.db, buildId: context.buildId, artifactSpec: driftedLiveSpec });
  assert.equal(JSON.parse(context.getRow().artifact_request_json).spec_hash, request.spec_hash);
  const result = await stageSelfBuildArtifacts({
    db: context.db,
    buildRow: context.getRow(),
    releaseBuildsRoot: context.releaseBuildsRoot,
    processStartedAt: 'test-process-start',
  });
  assert.equal(result.outcome, 'staged');
  assert.deepEqual(result.manifest.entries.map(entry => entry.source_relative_path), ['dist/orbit.exe', 'dist/latest.yml'].sort());
  assert.equal(context.getRow().phase, 'verifying');
});

test('plain lease acquisition is a one-row CAS and exactly one concurrent contender wins', async t => {
  const context = await fixture(t);
  const first = acquireStagingLease({
    db: context.db,
    buildId: context.buildId,
    attemptId: 'attempt-one',
    hostIdentity: 'host-one',
    processPid: 101,
    processStartedAt: 'start-one',
  });
  const second = acquireStagingLease({
    db: context.db,
    buildId: context.buildId,
    attemptId: 'attempt-two',
    hostIdentity: 'host-two',
    processPid: 202,
    processStartedAt: 'start-two',
  });
  assert.equal(first.acquired, true);
  assert.equal(first.changes, 1);
  assert.equal(second.acquired, false);
  assert.equal(second.changes, 0);
  assert.equal(context.getRow().staging_attempt_id, 'attempt-one');
});

test('successful staging writes deterministic two-marker shapes and records parent fsync failure honestly', async t => {
  const context = await fixture(t);
  const result = await stageSelfBuildArtifacts({
    db: context.db,
    buildRow: context.getRow(),
    releaseBuildsRoot: context.releaseBuildsRoot,
    processStartedAt: 'test-process-start',
    injectFailureAt: 'parent_fsync_failed',
  });
  assert.equal(result.outcome, 'staged');
  const finalRoot = join(context.releaseBuildsRoot, context.buildId);
  const manifest = await readJson(join(finalRoot, 'manifest.json'));
  const ready = await readJson(join(finalRoot, 'TEMP_READY.json'));
  const complete = await readJson(join(finalRoot, 'STAGING_COMPLETE.json'));
  assert.deepEqual(Object.keys(manifest), ['entries', 'schema_version', 'spec_hash']);
  assert.deepEqual(Object.keys(manifest.entries[0]), [
    'required', 'role', 'sha256', 'sha512', 'size', 'source_relative_path', 'staged_relative_path',
  ]);
  assert.equal(ready.ready, true);
  assert.equal(ready.manifest_sha256, complete.manifest_sha256);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.durability.atomic_rename, true);
  assert.equal(complete.durability.parent_dir_fsynced, 'failed');
  assert.match(complete.durability.limitations.join(' '), /parent directory fsync failed/i);
});

for (const fault of ['before_artifact_fsync', 'after_manifest_fsync_before_temp_ready']) {
  test(`${fault} leaves an incomplete temp that full recovery quarantines without deleting`, async t => {
    const context = await fixture(t);
    await assert.rejects(
      stageSelfBuildArtifacts({
        db: context.db,
        buildRow: context.getRow(),
        releaseBuildsRoot: context.releaseBuildsRoot,
        processStartedAt: 'dead-owner-start',
        injectFailureAt: fault,
      }),
      /Injected artifact-staging failure/,
    );
    const leased = context.getRow();
    const recovery = await recoverStagingBuild({
      db: context.db,
      buildRow: leased,
      releaseBuildsRoot: context.releaseBuildsRoot,
      leaseOwnerIsGone: () => true,
    });
    assert.equal(recovery.outcome, 'not_complete');
    assert.equal(recovery.ownerGone, true);
    assert.equal(recovery.reclaim.reclaimed, true);
    assert.equal(recovery.classifications.length, 1);
    assert.equal(recovery.classifications[0].classification, 'abandoned_incomplete_attempt');
    const quarantine = await readJson(join(recovery.classifications[0].path, 'QUARANTINED.json'));
    assert.equal(quarantine.automatic_deletion_permitted, false);
    assert.equal(quarantine.classification, 'abandoned_incomplete_attempt');
    assert.equal(context.getRow().staging_attempt_id, null);
  });
}

test('temp-ready crash resumes by validating and promoting the existing tree', async t => {
  const context = await fixture(t);
  await assert.rejects(
    stageSelfBuildArtifacts({
      db: context.db,
      buildRow: context.getRow(),
      releaseBuildsRoot: context.releaseBuildsRoot,
      processStartedAt: 'dead-owner-start',
      injectFailureAt: 'after_temp_ready_fsync_before_rename',
    }),
    /Injected artifact-staging failure/,
  );
  const recovery = await recoverStagingBuild({
    db: context.db,
    buildRow: context.getRow(),
    releaseBuildsRoot: context.releaseBuildsRoot,
    leaseOwnerIsGone: () => true,
  });
  assert.equal(recovery.outcome, 'resumed_temp_ready');
  assert.equal(recovery.classifications[0].classification, 'current_attempt');
  assert.equal(context.getRow().phase, 'verifying');
});

test('multiple stale temp directories are individually classified and quarantined without deletion', async t => {
  const context = await fixture(t);
  await assert.rejects(
    stageSelfBuildArtifacts({
      db: context.db,
      buildRow: context.getRow(),
      releaseBuildsRoot: context.releaseBuildsRoot,
      processStartedAt: 'dead-owner-start',
      injectFailureAt: 'before_artifact_fsync',
    }),
    /Injected artifact-staging failure/,
  );
  const malformedPath = join(context.releaseBuildsRoot, `.staging-${context.buildId}-not-an-owned-attempt`);
  await mkdir(malformedPath, { recursive: true });
  await writeFile(join(malformedPath, 'orphan.bin'), 'orphan', 'utf8');

  const recovery = await recoverStagingBuild({
    db: context.db,
    buildRow: context.getRow(),
    releaseBuildsRoot: context.releaseBuildsRoot,
    leaseOwnerIsGone: () => true,
  });
  assert.equal(recovery.classifications.length, 2);
  assert.deepEqual(
    recovery.classifications.map(item => item.classification).sort(),
    ['abandoned_incomplete_attempt', 'malformed_or_unowned'],
  );
  for (const candidate of recovery.classifications) {
    assert.equal((await readJson(join(candidate.path, 'QUARANTINED.json'))).automatic_deletion_permitted, false);
    const preservedFile = candidate.path === malformedPath ? 'orphan.bin' : 'release/orbit.exe';
    assert.equal((await readFile(join(candidate.path, preservedFile), 'utf8')).length > 0, true);
  }
});

test('rename success followed by DB CAS failure is recovered from the finalized filesystem', async t => {
  const context = await fixture(t);
  await assert.rejects(
    stageSelfBuildArtifacts({
      db: context.db,
      buildRow: context.getRow(),
      releaseBuildsRoot: context.releaseBuildsRoot,
      processStartedAt: 'dead-owner-start',
      injectFailureAt: 'before_db_cas',
    }),
    /Injected artifact-staging failure/,
  );
  assert.equal(context.getRow().phase, 'artifact_staging');
  const recovery = await recoverStagingBuild({
    db: context.db,
    buildRow: context.getRow(),
    releaseBuildsRoot: context.releaseBuildsRoot,
    leaseOwnerIsGone: () => true,
  });
  assert.equal(recovery.outcome, 'recovered_final');
  assert.equal(recovery.inspection.assurance, 'full');
  assert.equal(context.getRow().phase, 'verifying');
});

test('DB finalization CAS never overwrites a row that independently advanced past artifact_staging', async t => {
  const context = await fixture(t);
  await assert.rejects(
    stageSelfBuildArtifacts({
      db: context.db,
      buildRow: context.getRow(),
      releaseBuildsRoot: context.releaseBuildsRoot,
      processStartedAt: 'dead-owner-start',
      injectFailureAt: 'before_db_cas',
    }),
    /Injected artifact-staging failure/,
  );
  const staleStagingRow = context.getRow();
  context.db.prepare("UPDATE self_builds SET phase = 'verifying' WHERE build_id = ?").run(context.buildId);
  const recovery = await recoverStagingBuild({
    db: context.db,
    buildRow: staleStagingRow,
    releaseBuildsRoot: context.releaseBuildsRoot,
    leaseOwnerIsGone: () => true,
  });
  assert.equal(recovery.outcome, 'recovered_final');
  assert.equal(recovery.dbResult.changed, false);
  assert.equal(recovery.dbResult.idempotent, false);
  assert.equal(recovery.dbResult.phase, 'verifying');
  assert.equal(context.getRow().artifact_root, null);
});

test('crash after rename but before completion marker writes a recovered marker with unknown original parent fsync', async t => {
  const context = await fixture(t);
  await assert.rejects(
    stageSelfBuildArtifacts({
      db: context.db,
      buildRow: context.getRow(),
      releaseBuildsRoot: context.releaseBuildsRoot,
      processStartedAt: 'dead-owner-start',
      injectFailureAt: 'after_rename_before_complete_marker',
    }),
    /Injected artifact-staging failure/,
  );
  const recovery = await recoverStagingBuild({
    db: context.db,
    buildRow: context.getRow(),
    releaseBuildsRoot: context.releaseBuildsRoot,
    leaseOwnerIsGone: () => true,
  });
  assert.equal(recovery.outcome, 'recovered_missing_complete_marker');
  const marker = await readJson(join(context.releaseBuildsRoot, context.buildId, 'STAGING_COMPLETE.json'));
  assert.equal(marker.recovered, true);
  assert.equal(marker.durability.parent_dir_fsynced, 'unknown');
  assert.equal(context.getRow().phase, 'verifying');
});

test('quick assurance cannot conceal the full-inspection hash failure contract', async t => {
  const context = await fixture(t);
  await stageSelfBuildArtifacts({
    db: context.db,
    buildRow: context.getRow(),
    releaseBuildsRoot: context.releaseBuildsRoot,
    processStartedAt: 'test-process-start',
  });
  const finalRoot = join(context.releaseBuildsRoot, context.buildId);
  const stagedPath = join(finalRoot, 'release', 'orbit.exe');
  await writeFile(stagedPath, 'tampered-payload!', 'utf8'); // Same byte length as installer-payload.
  const row = context.getRow();
  const quick = await inspectStagingDurability(row, { mode: 'quick', releaseBuildsRoot: context.releaseBuildsRoot });
  const full = await inspectStagingDurability(row, { mode: 'full', releaseBuildsRoot: context.releaseBuildsRoot });
  assert.equal(quick.assurance, 'quick');
  assert.equal(quick.complete, true);
  assert.equal(full.assurance, 'full');
  assert.equal(full.complete, false);
  assert.equal(full.reason, STAGING_INSPECTION_REASONS.SHA256_MISMATCH);
});

test('abort before rename leaves recoverable temp, while abort after rename reports completed_after_abort', async t => {
  const before = await fixture(t);
  const beforeController = new AbortController();
  await assert.rejects(
    stageSelfBuildArtifacts({
      db: before.db,
      buildRow: before.getRow(),
      releaseBuildsRoot: before.releaseBuildsRoot,
      processStartedAt: 'test-process-start',
      signal: beforeController.signal,
      injectFailureAt: step => {
        if (step === 'after_temp_ready_fsync_before_rename') beforeController.abort();
      },
    }),
    error => error?.name === 'AbortError',
  );
  const beforeRecovery = await recoverStagingBuild({
    db: before.db,
    buildRow: before.getRow(),
    releaseBuildsRoot: before.releaseBuildsRoot,
    leaseOwnerIsGone: () => true,
  });
  assert.equal(beforeRecovery.outcome, 'resumed_temp_ready');

  const after = await fixture(t);
  const afterController = new AbortController();
  const result = await stageSelfBuildArtifacts({
    db: after.db,
    buildRow: after.getRow(),
    releaseBuildsRoot: after.releaseBuildsRoot,
    processStartedAt: 'test-process-start',
    signal: afterController.signal,
    injectFailureAt: step => {
      if (step === 'after_rename_before_parent_fsync') afterController.abort();
    },
  });
  assert.equal(result.outcome, 'completed_after_abort');
  assert.equal(after.getRow().phase, 'verifying');
});

test('artifact_root must be the exact build directory beneath release-builds before any row data is trusted', async t => {
  const context = await fixture(t);
  const row = { ...context.getRow(), artifact_root: context.worktree };
  const inspection = await inspectStagingDurability(row, { mode: 'full', releaseBuildsRoot: context.releaseBuildsRoot });
  assert.equal(inspection.complete, false);
  assert.equal(inspection.reason, STAGING_INSPECTION_REASONS.ARTIFACT_ROOT_INVALID);
});
