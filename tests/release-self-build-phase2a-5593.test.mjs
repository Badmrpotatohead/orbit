import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { getDatabase } from '../src/db-driver.js';
import {
  ensureSelfBuildSchema,
  SELF_BUILD_COLUMNS,
  SELF_BUILD_PHASE_VALUES,
} from '../src/self-build-schema.js';
import {
  acquireReleaseBuildLock,
  inspectSelfBuildProcess,
  reconcileSelfBuildsOnStartup,
  SELF_BUILD_TIMEOUT_OUTCOME,
  SELF_BUILD_TRANSITIONS,
} from '../src/modules/release-self-build.js';

const repoRoot = resolve('.');
const testRoot = join(repoRoot, '.orbit', 'tmp', `release-self-build-5593-${process.pid}`);
const originalPhases = [
  'requested',
  'locked',
  'pinned',
  'worktree_created',
  'dependencies_ready',
  'building',
  'failed',
  'cancelled',
  'interrupted',
];
const originalColumns = SELF_BUILD_COLUMNS.slice(0, 26);

mkdirSync(testRoot, { recursive: true });

test.after(() => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch {}
});

function openDb(name) {
  const db = getDatabase(join(testRoot, name));
  db.pragma('foreign_keys = ON');
  return db;
}

function createOriginalSchema(db) {
  db.exec(`
    CREATE TABLE self_builds (
      build_id                    TEXT PRIMARY KEY,
      legacy_build_id             INTEGER NOT NULL UNIQUE,
      project                     TEXT NOT NULL,
      phase                       TEXT NOT NULL CHECK (phase IN (
        'requested', 'locked', 'pinned', 'worktree_created',
        'dependencies_ready', 'building', 'failed', 'cancelled', 'interrupted'
      )),
      source_ref                  TEXT NOT NULL,
      pinned_commit               TEXT,
      host_platform               TEXT NOT NULL,
      host_identity               TEXT NOT NULL,
      requested_target            TEXT NOT NULL,
      worktree_path               TEXT,
      process_pid                 INTEGER,
      process_started_at          TEXT,
      process_identity            TEXT,
      process_group_or_job_id     TEXT,
      created_at                  TEXT NOT NULL,
      locked_at                   TEXT,
      pinned_at                   TEXT,
      worktree_created_at         TEXT,
      dependencies_ready_at       TEXT,
      started_at                  TEXT,
      finished_at                 TEXT,
      failed_at                   TEXT,
      cancelled_at                TEXT,
      interrupted_at              TEXT,
      terminal_failure_reason     TEXT,
      dependency_bootstrap_evidence TEXT
    );
    CREATE UNIQUE INDEX idx_self_builds_legacy_build ON self_builds(legacy_build_id);
    CREATE INDEX idx_self_builds_project_created ON self_builds(project, created_at DESC);
    CREATE INDEX idx_self_builds_phase ON self_builds(phase);
    CREATE INDEX idx_self_builds_host_created ON self_builds(host_identity, created_at);
  `);
}

function originalRow(phase, index) {
  return {
    build_id: `original-${phase}`,
    legacy_build_id: 55_930_000 + index,
    project: `orbit-${index}`,
    phase,
    source_ref: `refs/heads/source-${index}`,
    pinned_commit: String(index).padStart(40, 'a').slice(-40),
    host_platform: 'win32',
    host_identity: `host-${index}:win32`,
    requested_target: 'win',
    worktree_path: `C:/release/${phase}`,
    process_pid: 10_000 + index,
    process_started_at: `process-start-${index}`,
    process_identity: `process-identity-${index}`,
    process_group_or_job_id: `job-${index}`,
    created_at: `created-${index}`,
    locked_at: `locked-${index}`,
    pinned_at: `pinned-${index}`,
    worktree_created_at: `worktree-${index}`,
    dependencies_ready_at: `dependencies-${index}`,
    started_at: `started-${index}`,
    finished_at: `finished-${index}`,
    failed_at: `failed-${index}`,
    cancelled_at: `cancelled-${index}`,
    interrupted_at: `interrupted-${index}`,
    terminal_failure_reason: `reason-${index}`,
    dependency_bootstrap_evidence: JSON.stringify({
      index,
      phase,
      exact: `dependency-evidence-${index}`,
    }),
  };
}

function insertOriginalRows(db) {
  const names = originalColumns.join(', ');
  const values = originalColumns.map(column => `@${column}`).join(', ');
  const insert = db.prepare(`INSERT INTO self_builds (${names}) VALUES (${values})`);
  originalPhases.forEach((phase, index) => insert.run(originalRow(phase, index)));
}

function schemaSnapshot(db) {
  return {
    table: db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'self_builds'").get().sql,
    indexes: db.prepare(`
      SELECT name, sql
        FROM sqlite_schema
       WHERE type = 'index' AND tbl_name = 'self_builds' AND sql IS NOT NULL
       ORDER BY name
    `).all(),
    rows: db.prepare(`SELECT ${originalColumns.join(', ')} FROM self_builds ORDER BY legacy_build_id`).all(),
  };
}

test('transactional schema rebuild preserves every original phase, column, index, and constraint', () => {
  const db = openDb('migration-success.db');
  try {
    createOriginalSchema(db);
    insertOriginalRows(db);
    const before = schemaSnapshot(db).rows;

    const result = ensureSelfBuildSchema(db);

    assert.deepEqual(result, { created: false, migrated: true, rowCount: originalPhases.length });
    assert.deepEqual(
      db.prepare(`SELECT ${originalColumns.join(', ')} FROM self_builds ORDER BY legacy_build_id`).all(),
      before,
    );
    const migratedRows = db.prepare('SELECT * FROM self_builds ORDER BY legacy_build_id').all();
    assert.equal(migratedRows.length, originalPhases.length);
    for (const row of migratedRows) {
      assert.equal(originalPhases.includes(row.phase), true);
      assert.deepEqual(
        JSON.parse(row.dependency_bootstrap_evidence),
        JSON.parse(before.find(oldRow => oldRow.build_id === row.build_id).dependency_bootstrap_evidence),
      );
      for (const column of SELF_BUILD_COLUMNS.slice(26)) assert.equal(row[column], null);
    }

    const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'self_builds'").get().sql;
    for (const phase of SELF_BUILD_PHASE_VALUES) assert.match(definition, new RegExp(`'${phase}'`));
    const indexes = db.prepare(`
      SELECT name FROM sqlite_schema
       WHERE type = 'index' AND tbl_name = 'self_builds' AND sql IS NOT NULL
       ORDER BY name
    `).all().map(row => row.name);
    assert.deepEqual(indexes, [
      'idx_self_builds_host_created',
      'idx_self_builds_legacy_build',
      'idx_self_builds_phase',
      'idx_self_builds_project_created',
    ]);
    assert.throws(
      () => db.prepare(`INSERT INTO self_builds (${originalColumns.join(', ')}) VALUES (${originalColumns.map(column => `@${column}`).join(', ')})`)
        .run({ ...originalRow('requested', 20), build_id: before[0].build_id }),
      /UNIQUE constraint failed: self_builds\.build_id/,
    );
    assert.throws(
      () => db.prepare(`INSERT INTO self_builds (${originalColumns.join(', ')}) VALUES (${originalColumns.map(column => `@${column}`).join(', ')})`)
        .run({ ...originalRow('requested', 21), legacy_build_id: before[0].legacy_build_id }),
      /UNIQUE constraint failed: self_builds\.legacy_build_id/,
    );
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
  } finally {
    db.close();
  }
});

test('a failure after the destructive swap rolls back the entire rebuild and leaves the original table untouched', () => {
  const db = openDb('migration-rollback.db');
  try {
    createOriginalSchema(db);
    insertOriginalRows(db);
    const before = schemaSnapshot(db);

    assert.throws(
      () => ensureSelfBuildSchema(db, { injectFailureAt: 'after_swap' }),
      /original table preserved: Injected self-build migration failure/,
    );

    assert.deepEqual(schemaSnapshot(db), before);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name = 'self_builds_new'").get().count,
      0,
    );
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
  } finally {
    db.close();
  }
});

test('lifecycle graph is complete and timeout is an explicit failed outcome', () => {
  assert.deepEqual(SELF_BUILD_TRANSITIONS, {
    requested: ['locked', 'cancelling', 'cancelled', 'failed'],
    locked: ['pinned', 'cancelling', 'failed', 'interrupted'],
    pinned: ['worktree_created', 'cancelling', 'failed', 'interrupted'],
    worktree_created: ['dependencies_ready', 'cancelling', 'failed', 'interrupted'],
    dependencies_ready: ['building', 'cancelling', 'failed', 'interrupted'],
    building: ['artifact_staging', 'cancelling', 'failed', 'interrupted'],
    artifact_staging: ['verifying', 'cancelling', 'failed', 'interrupted'],
    verifying: ['verified', 'cancelling', 'failed', 'interrupted'],
    cancelling: ['cancelled', 'cancellation_unconfirmed', 'interrupted'],
    verified: [],
    failed: [],
    cancelled: [],
    cancellation_unconfirmed: [],
    interrupted: [],
  });
  assert.deepEqual(SELF_BUILD_TIMEOUT_OUTCOME, {
    phase: 'failed',
    terminalFailureReason: 'timeout',
  });
  assert.deepEqual(
    inspectSelfBuildProcess({ process_pid: 12345 }, { pidAlive: () => false }),
    {
      running: false,
      identityMatches: false,
      processTreeDeathConfirmed: false,
      reason: 'process_not_running',
    },
  );
});

function insertReconciliationRow(db, phase, index, fields = {}) {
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
    build_id: fields.buildId || `reconcile-${phase}`,
    legacy_build_id: 55_931_000 + index,
    phase,
    created_at: String(index).padStart(4, '0'),
    process_pid: fields.processPid ?? 70_000 + index,
    process_started_at: fields.processStartedAt || `start-${index}`,
    process_identity: fields.processIdentity || `identity-${index}`,
    artifact_root: fields.artifactRoot || null,
  });
}

test('startup reconciliation applies phase-specific outcomes, reports live matches, and never deletes artifacts', () => {
  const db = openDb('reconciliation.db');
  try {
    ensureSelfBuildSchema(db);
    const phases = [
      'requested',
      'locked',
      'pinned',
      'worktree_created',
      'dependencies_ready',
      'building',
      'artifact_staging',
      'verifying',
      'cancelling',
    ];
    phases.forEach((phase, index) => {
      const artifactRoot = ['artifact_staging', 'verifying'].includes(phase)
        ? join(testRoot, `reconcile-${phase}`, 'artifacts')
        : null;
      if (artifactRoot) {
        mkdirSync(artifactRoot, { recursive: true });
        writeFileSync(join(artifactRoot, 'preserve-me.txt'), phase, 'utf8');
      }
      insertReconciliationRow(db, phase, index, { artifactRoot });
    });
    insertReconciliationRow(db, 'cancelling', 20, { buildId: 'reconcile-cancelling-dead' });
    insertReconciliationRow(db, 'verified', 21, { buildId: 'reconcile-verified' });

    const processRules = {
      building: { running: true, identityMatches: false, processTreeDeathConfirmed: false, reason: 'process_identity_mismatch' },
      verifying: { running: true, identityMatches: true, processTreeDeathConfirmed: false, reason: 'process_identity_match' },
      cancelling: { running: true, identityMatches: false, processTreeDeathConfirmed: false, reason: 'process_identity_mismatch' },
      'reconcile-cancelling-dead': { running: false, identityMatches: false, processTreeDeathConfirmed: true, reason: 'process_tree_death_confirmed' },
    };
    const records = reconcileSelfBuildsOnStartup({
      db,
      inspectProcess: row => processRules[row.build_id] || processRules[row.phase] || {
        running: false,
        identityMatches: false,
        processTreeDeathConfirmed: false,
        reason: 'process_not_running',
      },
    });
    const recordById = new Map(records.map(record => [record.buildId, record]));

    for (const phase of ['requested', 'locked', 'pinned', 'worktree_created', 'dependencies_ready']) {
      const row = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(`reconcile-${phase}`);
      assert.equal(row.phase, 'interrupted');
      assert.match(row.terminal_failure_reason, new RegExp(`startup_reconciliation:${phase}:pre_process_phase_interrupted`));
      assert.equal(recordById.get(row.build_id).rule, 'pre_process_phase_interrupted');
    }

    const building = db.prepare("SELECT * FROM self_builds WHERE build_id = 'reconcile-building'").get();
    assert.equal(building.phase, 'building');
    assert.equal(building.terminal_failure_reason, null);
    assert.equal(recordById.get(building.build_id).rule, 'process_possibly_live:process_identity_mismatch');

    const staging = db.prepare("SELECT * FROM self_builds WHERE build_id = 'reconcile-artifact_staging'").get();
    assert.equal(staging.phase, 'artifact_staging');
    assert.equal(staging.terminal_failure_reason, null);
    assert.equal(recordById.get(staging.build_id).rule, 'filesystem_recovery_scheduled');

    const verifying = db.prepare("SELECT * FROM self_builds WHERE build_id = 'reconcile-verifying'").get();
    assert.equal(verifying.phase, 'verifying');
    assert.equal(recordById.get(verifying.build_id).rule, 'process_identity_match_reported_no_reattachment');
    assert.equal(recordById.get(verifying.build_id).changed, false);
    assert.equal(recordById.get(verifying.build_id).artifactEvidence.looksCompleteForBuild, true);

    const cancelling = db.prepare("SELECT * FROM self_builds WHERE build_id = 'reconcile-cancelling'").get();
    assert.equal(cancelling.phase, 'cancelling');
    assert.equal(cancelling.terminal_failure_reason, null);
    assert.equal(recordById.get(cancelling.build_id).rule, 'cancelling_process_possibly_live:process_identity_mismatch');

    const cancelled = db.prepare("SELECT * FROM self_builds WHERE build_id = 'reconcile-cancelling-dead'").get();
    assert.equal(cancelled.phase, 'cancelled');
    assert.ok(cancelled.cancellation_confirmed_at);
    assert.match(cancelled.terminal_failure_reason, /cancelling_process_confirmed_dead/);

    assert.equal(db.prepare("SELECT phase FROM self_builds WHERE build_id = 'reconcile-verified'").get().phase, 'verified');
    for (const phase of ['artifact_staging', 'verifying']) {
      const artifactRoot = join(testRoot, `reconcile-${phase}`, 'artifacts');
      assert.equal(existsSync(join(artifactRoot, 'preserve-me.txt')), true);
    }
    assert.equal(records.length, phases.length + 1);
  } finally {
    db.close();
  }
});

test('startup reconciliation preserves a live build and worktree when Windows identity is unavailable', () => {
  const db = openDb('reconciliation-live-unknown.db');
  const worktreePath = join(testRoot, 'live-unknown', 'worktree');
  try {
    ensureSelfBuildSchema(db);
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, 'still-building.txt'), 'do not remove', 'utf8');
    insertReconciliationRow(db, 'building', 29, { buildId: 'live-unknown' });
    db.prepare('UPDATE self_builds SET worktree_path = ? WHERE build_id = ?').run(worktreePath, 'live-unknown');
    const cleanupCalls = [];

    const records = reconcileSelfBuildsOnStartup({
      db,
      inspectProcess: () => ({
        running: true,
        identityMatches: false,
        processTreeDeathConfirmed: false,
        reason: 'process_identity_unknown',
      }),
      cleanupWorktree: owned => {
        cleanupCalls.push(owned);
        return { ok: true, cleaned: true };
      },
    });

    const row = db.prepare("SELECT * FROM self_builds WHERE build_id = 'live-unknown'").get();
    assert.equal(row.phase, 'building');
    assert.equal(row.terminal_failure_reason, null);
    assert.equal(existsSync(join(worktreePath, 'still-building.txt')), true);
    assert.deepEqual(cleanupCalls, []);
    assert.equal(records[0].rule, 'process_possibly_live:process_identity_unknown');
  } finally {
    db.close();
  }
});

test('a live PID without a Windows start marker is explicitly identity-unknown', () => {
  const evidence = inspectSelfBuildProcess({
    process_pid: 12345,
    process_started_at: 'recorded-start',
    process_identity: 'test-host:win32:12345:recorded-start',
    host_identity: 'test-host:win32',
  }, {
    pidAlive: () => true,
    processStartMarker: () => null,
  });
  assert.equal(evidence.running, true);
  assert.equal(evidence.identityMatches, false);
  assert.equal(evidence.reason, 'process_identity_unknown');
});

test('the server owns boot and periodic self-build reconciliation', () => {
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.equal(queueSource.includes('reconcileSelfBuildsOnStartup'), false,
    'queue initialization must remain usable by launch workers and scripts without reconciliation');
  const queueInitAt = serverSource.indexOf("runAttributedStartupPhase('queue-init', () => initQueue()");
  const orphanReconciliationAt = serverSource.indexOf('await reconcileOrphanedSelfBuilds({');
  const reconciliationAt = serverSource.indexOf('reconcileSelfBuildsOnStartup({', orphanReconciliationAt);
  assert.ok(queueInitAt >= 0, 'server startup initializes the queue');
  assert.ok(orphanReconciliationAt > queueInitAt, 'server startup reaps orphaned self-build processes only after its queue is ready');
  assert.ok(reconciliationAt > queueInitAt, 'server startup reconciles only after its queue is ready');
  assert.match(serverSource.slice(reconciliationAt, reconciliationAt + 900), /\[self-build-reconciliation\] pid=\$\{process\.pid\} role=orbit-server/,
    'each server-owned reconciliation decision must identify its process and role');
  assert.match(serverSource, /const _runWorktreeReapSweep[\s\S]+await reconcileOrphanedSelfBuilds\(\{/,
    'the existing worktree-reaper cadence also reconciles orphaned self-builds');
});

test('initQueue from a non-server context does not reconcile self-build rows', (t) => {
  const configDir = join(testRoot, `queue-init-non-server-${process.pid}`);
  rmSync(configDir, { recursive: true, force: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projects: {}, settings: {} }), 'utf8');
  t.after(() => {
    try { rmSync(configDir, { recursive: true, force: true }); } catch {}
  });

  const urls = {
    db: new URL('../src/db-driver.js', import.meta.url).href,
    paths: new URL('../src/paths.js', import.meta.url).href,
    schema: new URL('../src/self-build-schema.js', import.meta.url).href,
    queue: new URL('../src/queue.js', import.meta.url).href,
  };
  const script = `
    const { getDatabase } = await import(${JSON.stringify(urls.db)});
    const { queueDb } = await import(${JSON.stringify(urls.paths)});
    const { ensureSelfBuildSchema } = await import(${JSON.stringify(urls.schema)});
    const fixtureDb = getDatabase(queueDb);
    ensureSelfBuildSchema(fixtureDb);
    fixtureDb.prepare(\`
      INSERT INTO self_builds
        (build_id, legacy_build_id, project, phase, source_ref, host_platform,
         host_identity, requested_target, created_at, process_pid,
         process_started_at, process_identity, artifact_root)
      VALUES
        ('non-server-init-live-row', 55931230, 'orbit', 'building', 'HEAD', 'win32',
         'test-host:win32', 'win', '0030', 2147483647,
         'start-30', 'identity-30', NULL)
    \`).run();
    fixtureDb.close();
    const queue = await import(${JSON.stringify(urls.queue)});
    await queue.initQueue();
    const row = queue.getDb().prepare("SELECT phase FROM self_builds WHERE build_id = 'non-server-init-live-row'").get();
    console.log(JSON.stringify(row));
    queue.getDb().close();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_CONFIG_DIR: configDir, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(String(result.stdout).trim().split(/\r?\n/).at(-1));
  assert.equal(row.phase, 'building');
});

test('startup reconciliation cleans owned worktrees after interrupted and confirmed-cancelled outcomes', () => {
  const db = openDb('reconciliation-cleanup.db');
  try {
    ensureSelfBuildSchema(db);
    insertReconciliationRow(db, 'locked', 30, { buildId: 'cleanup-interrupted' });
    insertReconciliationRow(db, 'cancelling', 31, { buildId: 'cleanup-cancelled' });
    const interruptedPath = join(testRoot, 'cleanup-interrupted', 'worktree');
    const cancelledPath = join(testRoot, 'cleanup-cancelled', 'worktree');
    db.prepare('UPDATE self_builds SET worktree_path = ? WHERE build_id = ?').run(interruptedPath, 'cleanup-interrupted');
    db.prepare('UPDATE self_builds SET worktree_path = ? WHERE build_id = ?').run(cancelledPath, 'cleanup-cancelled');
    const cleaned = [];

    const records = reconcileSelfBuildsOnStartup({
      db,
      inspectProcess: () => ({
        running: false,
        identityMatches: false,
        processTreeDeathConfirmed: true,
        reason: 'process_tree_death_confirmed',
      }),
      cleanupWorktree: owned => {
        cleaned.push(owned);
        return { ok: true, cleaned: true, error: null };
      },
    });

    assert.deepEqual(cleaned, [
      { worktreePath: interruptedPath, buildRoot: join(testRoot, 'cleanup-interrupted') },
      { worktreePath: cancelledPath, buildRoot: join(testRoot, 'cleanup-cancelled') },
    ]);
    assert.equal(db.prepare("SELECT phase FROM self_builds WHERE build_id = 'cleanup-interrupted'").get().phase, 'interrupted');
    assert.equal(db.prepare("SELECT phase FROM self_builds WHERE build_id = 'cleanup-cancelled'").get().phase, 'cancelled');
    assert.equal(records.every(record => record.cleanup?.ok === true), true);
  } finally {
    db.close();
  }
});

test('startup reconciliation releases stranded locks, closes legacy builds, and sweeps terminal owners', () => {
  const db = openDb('reconciliation-release-lock.db');
  try {
    ensureSelfBuildSchema(db);
    db.exec(`
      CREATE TABLE builds (
        id INTEGER PRIMARY KEY,
        status TEXT,
        finished_at TEXT
      );
      CREATE TABLE release_build_locks (
        lock_key TEXT PRIMARY KEY,
        host_identity TEXT NOT NULL,
        capability TEXT NOT NULL,
        owner_build_id TEXT NOT NULL UNIQUE,
        acquired_at TEXT NOT NULL
      );
    `);
    insertReconciliationRow(db, 'locked', 50, { buildId: 'reconcile-locked-owner' });
    db.prepare("INSERT INTO builds (id, status, finished_at) VALUES (?, 'preparing', NULL)")
      .run(55_931_050);
    db.prepare(`
      INSERT INTO release_build_locks
        (lock_key, host_identity, capability, owner_build_id, acquired_at)
      VALUES (?, 'test-host:win32', 'orbit-release-build', 'reconcile-locked-owner', 'acquired')
    `).run('test-host:win32:orbit-release-build');
    insertReconciliationRow(db, 'failed', 51, { buildId: 'reconcile-terminal-owner' });
    db.prepare(`
      INSERT INTO release_build_locks
        (lock_key, host_identity, capability, owner_build_id, acquired_at)
      VALUES (?, 'terminal-host:win32', 'orbit-release-build', 'reconcile-terminal-owner', 'acquired')
    `).run('terminal-host:win32:orbit-release-build');
    db.prepare(`
      INSERT INTO release_build_locks
        (lock_key, host_identity, capability, owner_build_id, acquired_at)
      VALUES (?, 'missing-host:win32', 'orbit-release-build', 'missing-owner', 'acquired')
    `).run('missing-host:win32:orbit-release-build');

    reconcileSelfBuildsOnStartup({ db });

    const reconciled = db.prepare("SELECT phase FROM self_builds WHERE build_id = 'reconcile-locked-owner'").get();
    assert.equal(reconciled.phase, 'interrupted');
    const legacyBuild = db.prepare('SELECT status, finished_at FROM builds WHERE id = ?').get(55_931_050);
    assert.equal(legacyBuild.status, 'failed');
    assert.ok(legacyBuild.finished_at);
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS count
        FROM release_build_locks
       WHERE owner_build_id IN ('reconcile-locked-owner', 'reconcile-terminal-owner', 'missing-owner')
    `).get().count, 0);

    const lock = acquireReleaseBuildLock({
      db,
      buildId: 'replacement-owner',
      hostIdentity: 'test-host:win32',
    });
    assert.equal(lock.ok, true);
  } finally {
    db.close();
  }
});
