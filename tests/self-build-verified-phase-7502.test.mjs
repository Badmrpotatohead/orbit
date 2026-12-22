import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { getDatabase } from '../src/db-driver.js';
import { ensureSelfBuildSchema } from '../src/self-build-schema.js';
import {
  markSelfBuildVerified,
  reconcileSelfBuildsOnStartup,
  transitionSelfBuild,
} from '../src/modules/release-self-build.js';

const repoRoot = resolve('.');
const testRoot = join(repoRoot, '.orbit', 'tmp', `self-build-verified-7502-${process.pid}`);

mkdirSync(testRoot, { recursive: true });

test.after(() => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch {}
});

function openDb(name) {
  const db = getDatabase(join(testRoot, name));
  db.pragma('foreign_keys = ON');
  return db;
}

function insertRow(db, { buildId, phase, index = 1, artifactRoot = null, legacyBuildId = null } = {}) {
  db.prepare(`
    INSERT INTO self_builds
      (build_id, legacy_build_id, project, phase, source_ref, host_platform,
       host_identity, requested_target, created_at, process_pid,
       process_started_at, process_identity, artifact_root)
    VALUES
      (@build_id, @legacy_build_id, 'orbit', @phase, 'HEAD', 'win32',
       'test-host:win32', 'win', @created_at, @process_pid,
       @process_started_at, @process_identity, @artifact_root)
  `).run({
    build_id: buildId,
    legacy_build_id: legacyBuildId ?? (75_020_000 + index),
    phase,
    created_at: String(index).padStart(4, '0'),
    process_pid: 80_000 + index,
    process_started_at: `start-${index}`,
    process_identity: `identity-${index}`,
    artifact_root: artifactRoot,
  });
}

function processGone() {
  return {
    running: false,
    identityMatches: false,
    processTreeDeathConfirmed: true,
    reason: 'process_tree_death_confirmed',
  };
}

test('markSelfBuildVerified is the explicit verifying → verified event and refuses staging-complete rows', () => {
  const db = openDb('mark-verified.db');
  try {
    ensureSelfBuildSchema(db);
    insertRow(db, { buildId: 'verify-ok', phase: 'verifying', index: 1 });
    insertRow(db, { buildId: 'still-staging', phase: 'artifact_staging', index: 2 });

    const verified = markSelfBuildVerified({
      db,
      buildId: 'verify-ok',
      report: { verify_result: 'not-run', contract: 'none' },
    });
    assert.equal(verified.phase, 'verified');
    assert.ok(verified.verified_at);
    assert.equal(JSON.parse(verified.verification_report_json).contract, 'none');

    assert.throws(
      () => markSelfBuildVerified({
        db,
        buildId: 'still-staging',
        report: { verify_result: 'not-run', contract: 'none' },
      }),
      /was not in expected phase verifying/,
    );
    assert.throws(
      () => transitionSelfBuild({ db, buildId: 'still-staging', from: 'artifact_staging', to: 'verified' }),
      /Illegal self-build phase transition: artifact_staging -> verified/,
    );
    assert.equal(db.prepare("SELECT phase FROM self_builds WHERE build_id = 'still-staging'").get().phase, 'artifact_staging');
  } finally {
    db.close();
  }
});

test('restart while legitimately verifying does not promote to verified', () => {
  const db = openDb('restart-mid-verify.db');
  try {
    ensureSelfBuildSchema(db);
    insertRow(db, { buildId: 'live-verifying', phase: 'verifying', index: 1 });
    insertRow(db, { buildId: 'dead-verifying', phase: 'verifying', index: 2 });

    const records = reconcileSelfBuildsOnStartup({
      db,
      inspectProcess: row => (row.build_id === 'live-verifying'
        ? { running: true, identityMatches: true, processTreeDeathConfirmed: false, reason: 'process_identity_match' }
        : processGone()),
    });
    const byId = new Map(records.map(record => [record.buildId, record]));

    const live = db.prepare("SELECT * FROM self_builds WHERE build_id = 'live-verifying'").get();
    assert.equal(live.phase, 'verifying');
    assert.equal(live.verified_at, null);
    assert.equal(byId.get('live-verifying').changed, false);

    const dead = db.prepare("SELECT * FROM self_builds WHERE build_id = 'dead-verifying'").get();
    assert.equal(dead.phase, 'interrupted');
    assert.notEqual(dead.phase, 'verified');
    assert.match(dead.terminal_failure_reason, /startup_reconciliation:verifying:/);
  } finally {
    db.close();
  }
});

test('restart does not infer verified from builds.status=succeeded while still verifying', () => {
  const db = openDb('no-infer-succeeded.db');
  try {
    ensureSelfBuildSchema(db);
    db.exec(`
      CREATE TABLE builds (
        id INTEGER PRIMARY KEY,
        status TEXT,
        finished_at TEXT
      );
    `);
    insertRow(db, { buildId: 'verify-with-succeeded-legacy', phase: 'verifying', index: 3, legacyBuildId: 75_020_003 });
    db.prepare("INSERT INTO builds (id, status, finished_at) VALUES (?, 'succeeded', 'already-done')")
      .run(75_020_003);

    reconcileSelfBuildsOnStartup({ db, inspectProcess: processGone });

    const row = db.prepare("SELECT * FROM self_builds WHERE build_id = 'verify-with-succeeded-legacy'").get();
    assert.equal(row.phase, 'interrupted');
    assert.notEqual(row.phase, 'verified');
    const legacy = db.prepare('SELECT status FROM builds WHERE id = ?').get(75_020_003);
    assert.equal(legacy.status, 'succeeded');
  } finally {
    db.close();
  }
});

test('restart after durable verified success does not mark interrupted', () => {
  const db = openDb('restart-after-verified.db');
  try {
    ensureSelfBuildSchema(db);
    insertRow(db, { buildId: 'already-verified', phase: 'verifying', index: 4 });
    markSelfBuildVerified({
      db,
      buildId: 'already-verified',
      report: { verify_result: 'passed', contract: 'verifyCommand' },
    });

    const records = reconcileSelfBuildsOnStartup({ db, inspectProcess: processGone });
    assert.equal(records.some(record => record.buildId === 'already-verified'), false);

    const row = db.prepare("SELECT * FROM self_builds WHERE build_id = 'already-verified'").get();
    assert.equal(row.phase, 'verified');
    assert.ok(row.verified_at);
    assert.equal(row.interrupted_at, null);
    assert.equal(row.terminal_failure_reason, null);
  } finally {
    db.close();
  }
});

test('isolated lifecycle records verified after staging and with durable success settlement', () => {
  const runner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  const staging = readFileSync(new URL('../src/modules/artifact-staging.js', import.meta.url), 'utf8');
  const lifecycle = runner.match(/async function runSelfBuildLifecycle[\s\S]*?\nfunction startSnapshotReleaseBuild/)?.[0];
  assert.ok(lifecycle, 'runSelfBuildLifecycle source window');

  const stagingCall = lifecycle.indexOf('await stageSelfBuildArtifacts(');
  const markVerified = lifecycle.indexOf('markSelfBuildVerified(');
  const persistTxn = lifecycle.indexOf('persistVerifiedSuccess');
  const statusSucceeded = lifecycle.indexOf("status = 'succeeded'");
  const publish = lifecycle.indexOf('await publishVerifiedDesktopBuild(');
  assert.ok(stagingCall >= 0, 'staging call present');
  assert.ok(markVerified > stagingCall, 'verified event is after staging');
  assert.ok(persistTxn > 0 && persistTxn < statusSucceeded, 'verified is persisted with success settlement');
  assert.ok(statusSucceeded > markVerified, 'status succeeded is after verified event');
  assert.ok(publish > markVerified, 'publication is after verified event');

  const finalize = staging.match(/export function finalizeStagingDatabase[\s\S]*?\nexport /)?.[0]
    || staging.match(/export function finalizeStagingDatabase[\s\S]*$/)?.[0];
  assert.ok(finalize, 'finalizeStagingDatabase source window');
  assert.match(finalize, /phase = 'verifying'/);
  assert.doesNotMatch(finalize, /phase = 'verified'/);
});
