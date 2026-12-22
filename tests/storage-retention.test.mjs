import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import {
  createCachedDatabaseBackupVerifier,
  isDatabaseSidecarName,
  isManagedDatabaseBackupName,
  pruneVerifiedDatabaseBackups,
  pruneVerifiedDatabaseBackupsAsync,
  verifyDatabaseBackup,
  verifyDatabaseBackupInWorker,
} from '../src/database-backup-retention.js';
import { getDatabase } from '../src/db-driver.js';
import { pruneSuccessfulStagedReleaseBuilds } from '../src/modules/artifact-staging.js';
import { pruneHeapSnapshots } from '../src/server-memory-guard.js';
import { prunePromptLogArtifacts } from '../src/prompt-log.js';
import { runStorageHygieneSweep } from '../src/storage-retention.js';

async function withTempRoot(prefix, callback) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Real SQLite fixtures: `schema: true` produces a queue-like database with the
// stable `prompts` table, `schema: false` produces a non-empty database with no
// application tables at all.
async function writeQueueDatabase(path, { rows = 1, schema = true } = {}) {
  const database = getDatabase(path);
  try {
    if (schema) {
      database.exec('CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, content TEXT NOT NULL)');
      const insert = database.prepare('INSERT INTO prompts (content) VALUES (?)');
      for (let index = 0; index < rows; index += 1) insert.run(`row-${index}`);
    } else {
      database.pragma('user_version = 1');
    }
  } finally {
    database.close();
  }
}

async function seedDatabaseValidityFixtures(root) {
  const backupDir = join(root, 'backups');
  await mkdir(backupDir, { recursive: true });
  const fixtures = {
    backupDir,
    verifiedOld: join(backupDir, 'queue.db.backup-20240101T000000-001Z'),
    verifiedLegacy: join(root, 'queue.db.pre-20240401T000000-001Z'),
    schemaLess: join(backupDir, 'queue.db.backup-20240201T000000-001Z'),
    zeroByte: join(backupDir, 'queue.db.backup-20240301T000000-001Z'),
    malformed: join(backupDir, 'queue.db.backup-20240501T000000-001Z'),
    sidecarWal: join(backupDir, 'queue.db.backup-20240601T000000-001Z-wal'),
    sidecarShm: join(root, 'queue.db.pre-legacy-shm'),
  };
  await writeQueueDatabase(fixtures.verifiedOld, { rows: 2 });
  await writeQueueDatabase(fixtures.verifiedLegacy, { rows: 1 });
  await writeQueueDatabase(fixtures.schemaLess, { schema: false });
  await writeFile(fixtures.zeroByte, '');
  await writeFile(fixtures.malformed, 'this is not a sqlite database');
  await writeFile(fixtures.sidecarWal, 'wal sidecar bytes');
  await writeFile(fixtures.sidecarShm, 'shm sidecar bytes');
  await writeFile(join(root, 'queue.db'), 'active database');
  await writeFile(join(root, 'queue.db-wal'), 'active wal');
  await writeFile(join(root, 'queue.db-shm'), 'active shm');
  await writeFile(join(root, 'config.json'), '{}');
  const base = 1_700_000_000_000;
  const mtimes = [
    [fixtures.verifiedOld, 0],
    [fixtures.verifiedLegacy, 1_000],
    [fixtures.schemaLess, 2_000],
    [fixtures.zeroByte, 3_000],
    [fixtures.malformed, 4_000],
    [fixtures.sidecarWal, 5_000],
    [fixtures.sidecarShm, 6_000],
  ];
  await Promise.all(mtimes.map(([path, offset]) => utimes(path, new Date(base + offset), new Date(base + offset))));
  return fixtures;
}

function assertUnverifiedCandidatesRetained(fixtures, root) {
  for (const path of [fixtures.schemaLess, fixtures.zeroByte, fixtures.malformed, fixtures.sidecarWal, fixtures.sidecarShm]) {
    assert.equal(existsSync(path), true, `${basename(path)} is retained`);
  }
  for (const name of ['queue.db', 'queue.db-wal', 'queue.db-shm', 'config.json']) {
    assert.equal(existsSync(join(root, name)), true, `${name} is left untouched`);
  }
}

function fakeReleaseDb(rows) {
  return {
    prepare(sql) {
      if (sql.includes('SELECT build_id')) {
        return {
          all: () => rows.filter((row) => row.phase === 'verified'
            && row.artifact_root != null && row.staged_at != null),
        };
      }
      return { get: (buildId) => rows.find((row) => row.build_id === buildId) };
    },
  };
}

async function writeStagedRelease(root, row, marker = { status: 'complete' }) {
  await mkdir(row.artifact_root, { recursive: true });
  await writeFile(join(row.artifact_root, 'STAGING_COMPLETE.json'), JSON.stringify({
    ...marker,
    build_id: row.build_id,
  }));
}

test('release retention keeps the two newest explicitly completed staging rows', async () => {
  await withTempRoot('orbit-release-retention-', async (root) => {
    const releaseRoot = join(root, 'release-builds');
    const rows = [
      { build_id: 'old', phase: 'verified', artifact_root: join(releaseRoot, 'old'), staged_at: '2024-01-01T00:00:00.000Z' },
      { build_id: 'middle', phase: 'verified', artifact_root: join(releaseRoot, 'middle'), staged_at: '2024-02-01T00:00:00.000Z' },
      { build_id: 'newest', phase: 'verified', artifact_root: join(releaseRoot, 'newest'), staged_at: '2024-03-01T00:00:00.000Z' },
      { build_id: 'in-progress', phase: 'verifying', artifact_root: join(releaseRoot, 'in-progress'), staged_at: '2024-04-01T00:00:00.000Z' },
      { build_id: 'failed', phase: 'failed', artifact_root: join(releaseRoot, 'failed'), staged_at: '2024-04-01T00:00:00.000Z' },
      { build_id: 'incomplete', phase: 'verified', artifact_root: join(releaseRoot, 'incomplete'), staged_at: '2024-05-01T00:00:00.000Z' },
      { build_id: 'outside', phase: 'verified', artifact_root: join(root, 'outside'), staged_at: '2024-06-01T00:00:00.000Z' },
    ];
    await Promise.all(rows.filter((row) => row.build_id !== 'incomplete').map((row) => writeStagedRelease(root, row)));
    await writeStagedRelease(root, rows.find((row) => row.build_id === 'incomplete'), { status: 'incomplete' });

    const result = await pruneSuccessfulStagedReleaseBuilds({
      db: fakeReleaseDb(rows),
      releaseBuildsRoot: releaseRoot,
    });

    assert.deepEqual(result.deletedBuildIds, ['old']);
    assert.equal(existsSync(join(releaseRoot, 'old')), false);
    assert.equal(existsSync(join(releaseRoot, 'middle')), true);
    assert.equal(existsSync(join(releaseRoot, 'newest')), true);
    assert.equal(existsSync(join(releaseRoot, 'in-progress')), true);
    assert.equal(existsSync(join(releaseRoot, 'failed')), true);
    assert.equal(existsSync(join(releaseRoot, 'incomplete')), true);
    assert.equal(existsSync(join(root, 'outside')), true);
  });
});

test('heap retention deletes only the oldest snapshots and leaves configuration files alone', async () => {
  await withTempRoot('orbit-heap-retention-', async (root) => {
    const oldPath = join(root, 'old.heapsnapshot');
    const middlePath = join(root, 'middle.heapsnapshot');
    const newestPath = join(root, 'newest.heapsnapshot');
    await Promise.all([
      writeFile(oldPath, 'old'),
      writeFile(middlePath, 'middle'),
      writeFile(newestPath, 'newest'),
      writeFile(join(root, 'config.json'), '{}'),
    ]);
    const base = 1_700_000_000_000;
    await utimes(oldPath, new Date(base), new Date(base));
    await utimes(middlePath, new Date(base + 1_000), new Date(base + 1_000));
    await utimes(newestPath, new Date(base + 2_000), new Date(base + 2_000));

    const result = await pruneHeapSnapshots(root);

    assert.equal(result.deleted, 1);
    assert.equal(existsSync(oldPath), false);
    assert.equal(existsSync(middlePath), true);
    assert.equal(existsSync(newestPath), true);
    assert.equal(existsSync(join(root, 'config.json')), true);
  });
});

test('database retention keeps verified backups, leaves unverified files and active state untouched', async () => {
  await withTempRoot('orbit-db-retention-', async (root) => {
    const backupDir = join(root, 'backups');
    await mkdir(backupDir, { recursive: true });
    const verifiedNames = [
      'queue.db.completion-20240101T000000-001Z.bak',
      'queue.db.completion-20240201T000000-001Z.bak',
      'queue.db.completion-20240301T000000-001Z.bak',
      'queue.db.completion-20240401T000000-001Z.bak',
    ];
    for (const name of verifiedNames) await writeFile(join(backupDir, name), 'verified');
    const legacyVerified = join(root, 'queue.db.pre-legacy.bak');
    const unverified = join(root, 'queue.db.backup-unverified');
    await writeFile(legacyVerified, 'verified');
    await writeFile(unverified, 'corrupt');
    await writeFile(join(root, 'queue.db'), 'active database');
    await writeFile(join(root, 'queue.db-wal'), 'active wal');
    await writeFile(join(root, 'config.json'), '{}');
    await writeFile(join(root, 'vault.json'), '{}');
    const base = 1_700_000_000_000;
    const allVerified = [...verifiedNames.map((name) => join(backupDir, name)), legacyVerified];
    await Promise.all(allVerified.map((path, index) => utimes(path, new Date(base + index * 1_000), new Date(base + index * 1_000))));

    const fakeVerify = (path) => readFileSync(path, 'utf8') === 'verified';
    const result = pruneVerifiedDatabaseBackups(backupDir, {
      legacyDir: root,
      limit: 3,
      verify: fakeVerify,
    });

    assert.equal(result.deleted, 2);
    assert.equal(result.verified, 5);
    assert.equal(result.unverified, 1);
    assert.equal(existsSync(legacyVerified), true);
    assert.equal(existsSync(unverified), true);
    assert.equal(existsSync(join(root, 'queue.db')), true);
    assert.equal(existsSync(join(root, 'queue.db-wal')), true);
    assert.equal(existsSync(join(root, 'config.json')), true);
    assert.equal(existsSync(join(root, 'vault.json')), true);

    const directVerifyTarget = join(root, 'queue.db.backup-direct-verify');
    await writeFile(directVerifyTarget, 'not a real database');
    const fakeOpenDatabase = () => ({
      pragma(name) { return [{ [name]: 'ok' }]; },
      prepare() { return { get: () => ({ name: 'sqlite_master' }) }; },
      close() {},
    });
    assert.equal(verifyDatabaseBackup(directVerifyTarget, { openDatabase: fakeOpenDatabase }), true);
    assert.equal(verifyDatabaseBackup(directVerifyTarget, {
      openDatabase: () => ({
        pragma(name) { return [{ [name]: name === 'quick_check' ? 'not ok' : 'ok' }]; },
        prepare() { return { get: () => ({ name: 'sqlite_master' }) }; },
        close() {},
      }),
    }), false);
    assert.equal(
      verifyDatabaseBackup(join(root, 'queue.db.backup-missing-target'), { openDatabase: fakeOpenDatabase }),
      false,
      'a missing file is rejected before the driver is asked to open it',
    );
  });
});

test('backup verification rejects zero-byte, schema-less, malformed, and sidecar files', async () => {
  await withTempRoot('orbit-db-verify-', async (root) => {
    const fixtures = await seedDatabaseValidityFixtures(root);
    assert.equal((await stat(fixtures.schemaLess)).size > 0, true, 'the schema-less fixture is not zero-byte');
    assert.equal((await stat(fixtures.zeroByte)).size, 0);

    assert.equal(verifyDatabaseBackup(fixtures.verifiedOld), true);
    assert.equal(verifyDatabaseBackup(fixtures.verifiedLegacy), true);
    assert.equal(verifyDatabaseBackup(fixtures.schemaLess), false);
    assert.equal(verifyDatabaseBackup(fixtures.zeroByte), false);
    assert.equal(verifyDatabaseBackup(fixtures.malformed), false);
    assert.equal(verifyDatabaseBackup(fixtures.sidecarWal), false);
    assert.equal(verifyDatabaseBackup(fixtures.sidecarShm), false);
    assert.equal(verifyDatabaseBackup(join(root, 'queue.db-wal')), false);
    assert.equal(verifyDatabaseBackup(join(root, 'queue.db-shm')), false);

    const droppedSchema = join(root, 'queue.db.backup-dropped-schema');
    const dropped = getDatabase(droppedSchema);
    try { dropped.exec('CREATE TABLE scratch (id INTEGER); DROP TABLE scratch'); } finally { dropped.close(); }
    assert.equal((await stat(droppedSchema)).size > 0, true);
    assert.equal(verifyDatabaseBackup(droppedSchema), false, 'a database that once had a schema is not pristine');

    assert.equal(isDatabaseSidecarName('queue.db-wal'), true);
    assert.equal(isDatabaseSidecarName('queue.db.backup-2024-wal'), true);
    assert.equal(isDatabaseSidecarName('queue.db.pre-2024-shm'), true);
    assert.equal(isManagedDatabaseBackupName('queue.db.backup-2024-wal'), false);
    assert.equal(isManagedDatabaseBackupName('queue.db.pre-2024-shm'), false);
    assert.equal(isManagedDatabaseBackupName(basename(fixtures.verifiedOld)), true);

    assert.equal(await verifyDatabaseBackupInWorker(fixtures.verifiedOld, { timeoutMs: 60_000 }), true);
    assert.equal(await verifyDatabaseBackupInWorker(fixtures.zeroByte, { timeoutMs: 60_000 }), false);
    assert.equal(await verifyDatabaseBackupInWorker(fixtures.schemaLess, { timeoutMs: 60_000 }), false);
    assert.equal(await verifyDatabaseBackupInWorker(fixtures.sidecarWal, { timeoutMs: 60_000 }), false);
  });
});

test('a pristine pre-schema database is not a restorable migration snapshot', async () => {
  await withTempRoot('orbit-db-first-boot-', async (root) => {
    const pristine = join(root, 'queue.db.backup-20240101T000000-001Z');
    const database = getDatabase(pristine);
    try { database.pragma('journal_mode = WAL'); } finally { database.close(); }
    assert.equal((await stat(pristine)).size > 0, true, 'the first-boot copy is a non-empty one-page WAL database');
    assert.equal(
      verifyDatabaseBackup(pristine),
      false,
      'first boot records an absent queue database; a schema-less copy must not count as a recovery point',
    );
  });
});

test('sync database retention deletes only verified schema-bearing backups beyond retention', async () => {
  await withTempRoot('orbit-db-prune-sync-', async (root) => {
    const fixtures = await seedDatabaseValidityFixtures(root);
    const result = pruneVerifiedDatabaseBackups(fixtures.backupDir, { legacyDir: root, limit: 1 });

    assert.equal(result.scanned, 5, 'sidecars are never candidates');
    assert.equal(result.verified, 2);
    assert.equal(result.unverified, 3);
    assert.equal(result.deleted, 1);
    assert.deepEqual(result.deletedPaths, [fixtures.verifiedOld]);
    assert.equal(existsSync(fixtures.verifiedOld), false);
    assert.equal(existsSync(fixtures.verifiedLegacy), true);
    assert.deepEqual(
      result.unverifiedPaths.map((path) => basename(path)).sort(),
      [fixtures.schemaLess, fixtures.zeroByte, fixtures.malformed].map((path) => basename(path)).sort(),
    );
    assertUnverifiedCandidatesRetained(fixtures, root);
  });
});

test('async database retention applies the same verification and retention rules', async () => {
  await withTempRoot('orbit-db-prune-async-', async (root) => {
    const fixtures = await seedDatabaseValidityFixtures(root);
    const verifiedPaths = [];
    const result = await pruneVerifiedDatabaseBackupsAsync(fixtures.backupDir, {
      legacyDir: root,
      limit: 1,
      verify: (path) => { verifiedPaths.push(basename(path)); return verifyDatabaseBackup(path); },
    });

    assert.equal(verifiedPaths.includes(basename(fixtures.zeroByte)), false, 'the zero-byte candidate never reached the verifier');
    assert.equal(verifiedPaths.includes(basename(fixtures.sidecarWal)), false, 'the WAL sidecar never reached the verifier');
    assert.equal(verifiedPaths.includes(basename(fixtures.sidecarShm)), false, 'the SHM sidecar never reached the verifier');
    assert.equal(result.scanned, 5);
    assert.equal(result.verified, 2);
    assert.equal(result.unverified, 3);
    assert.equal(result.deleted, 1);
    assert.deepEqual(result.deletedPaths, [fixtures.verifiedOld]);
    assert.equal(existsSync(fixtures.verifiedOld), false);
    assert.equal(existsSync(fixtures.verifiedLegacy), true);
    assertUnverifiedCandidatesRetained(fixtures, root);
  });
});

test('sidecars and zero-byte candidates never reach the verifier and are never deleted', async () => {
  await withTempRoot('orbit-db-sidecar-', async (root) => {
    const backupDir = join(root, 'backups');
    await mkdir(backupDir, { recursive: true });
    const paths = {
      sidecarWal: join(backupDir, 'queue.db.backup-20240101T000000-001Z-wal'),
      sidecarShm: join(root, 'queue.db.pre-20240101T000000-001Z-shm'),
      activeWal: join(root, 'queue.db-wal'),
      activeShm: join(root, 'queue.db-shm'),
      zeroByte: join(backupDir, 'queue.db.backup-20240102T000000-001Z'),
    };
    await writeFile(paths.sidecarWal, 'wal sidecar bytes');
    await writeFile(paths.sidecarShm, 'shm sidecar bytes');
    await writeFile(paths.activeWal, 'active wal');
    await writeFile(paths.activeShm, 'active shm');
    await writeFile(paths.zeroByte, '');

    const calls = [];
    const permissiveVerify = (path) => { calls.push(path); return true; };
    const sync = pruneVerifiedDatabaseBackups(backupDir, { legacyDir: root, limit: 1, verify: permissiveVerify });
    const asyncResult = await pruneVerifiedDatabaseBackupsAsync(backupDir, { legacyDir: root, limit: 1, verify: permissiveVerify });

    assert.deepEqual(calls, [], 'no sidecar or zero-byte candidate was verified');
    assert.equal(sync.scanned, 1, 'only the zero-byte file is a candidate');
    assert.equal(sync.unverified, 1);
    assert.equal(sync.deleted, 0);
    assert.equal(asyncResult.scanned, 1);
    assert.equal(asyncResult.unverified, 1);
    assert.equal(asyncResult.deleted, 0);

    const cachedVerify = createCachedDatabaseBackupVerifier({
      cachePath: join(root, 'database-backup-verification.json'),
      verify: permissiveVerify,
    });
    assert.equal(await cachedVerify(paths.zeroByte), false, 'the cached verifier rejects a zero-byte file');
    assert.equal(await cachedVerify(paths.sidecarWal), false, 'the cached verifier rejects a sidecar by name');
    assert.deepEqual(calls, [], 'the cached verifier never handed them to the verifier either');

    for (const [label, path] of Object.entries(paths)) {
      assert.equal(existsSync(path), true, `${label} is retained`);
    }
  });
});

test('prompt artifact retention removes old and over-budget sidecars but protects active prompts', async () => {
  await withTempRoot('orbit-prompt-retention-', async (root) => {
    const promptDir = join(root, 'prompts');
    await mkdir(promptDir, { recursive: true });
    const oldRaw = join(promptDir, '1-project--q101.log.pty.raw');
    const oldClean = join(promptDir, '1-project--q101.clean.log');
    const recentRaw = join(promptDir, '2-project--q102.log.pty.raw');
    const recentClean = join(promptDir, '2-project--q102.clean.log');
    const activeRaw = join(promptDir, '3-project--q103.log.pty.raw');
    await Promise.all([
      writeFile(oldRaw, 'old01'),
      writeFile(oldClean, 'old02'),
      writeFile(recentRaw, 'new01'),
      writeFile(recentClean, 'new02'),
      writeFile(activeRaw, 'live1'),
    ]);
    const now = 1_700_000_000_000;
    const oldTime = new Date(now - 15 * 24 * 60 * 60 * 1000);
    const recentTime = new Date(now - 24 * 60 * 60 * 1000);
    await Promise.all([
      utimes(oldRaw, oldTime, oldTime),
      utimes(oldClean, oldTime, oldTime),
      utimes(recentRaw, recentTime, recentTime),
      utimes(recentClean, recentTime, recentTime),
      utimes(activeRaw, oldTime, oldTime),
    ]);

    const result = await prunePromptLogArtifacts({
      logsRoot: root,
      now,
      maxAgeMs: 14 * 24 * 60 * 60 * 1000,
      maxTotalBytes: 5,
      runningPromptIds: new Set(['103']),
    });

    assert.equal(result.expiredDeleted, 2);
    assert.equal(result.sizeDeleted, 2);
    assert.equal(existsSync(oldRaw), false);
    assert.equal(existsSync(oldClean), false);
    assert.equal(existsSync(recentRaw), false);
    assert.equal(existsSync(recentClean), false);
    assert.equal(existsSync(activeRaw), true);
    assert.equal(result.remainingBytes, 5);
  });
});

test('periodic storage sweep applies all retention caps in one asynchronous pass', async () => {
  await withTempRoot('orbit-storage-sweep-', async (root) => {
    const releaseBuildsRoot = join(root, 'release-builds');
    const snapshotDir = join(root, 'heap-snapshots');
    const promptLogsRoot = join(root, 'logs');
    const backupDir = join(root, 'backups');
    await mkdir(backupDir, { recursive: true });
    const stagedRows = [
      { build_id: 'r1', phase: 'verified', artifact_root: join(releaseBuildsRoot, 'r1'), staged_at: '2024-01-01T00:00:00.000Z' },
      { build_id: 'r2', phase: 'verified', artifact_root: join(releaseBuildsRoot, 'r2'), staged_at: '2024-02-01T00:00:00.000Z' },
      { build_id: 'r3', phase: 'verified', artifact_root: join(releaseBuildsRoot, 'r3'), staged_at: '2024-03-01T00:00:00.000Z' },
    ];
    await Promise.all(stagedRows.map((row) => writeStagedRelease(root, row)));
    await mkdir(snapshotDir, { recursive: true });
    const snapshots = ['s1.heapsnapshot', 's2.heapsnapshot', 's3.heapsnapshot'];
    await Promise.all(snapshots.map((name) => writeFile(join(snapshotDir, name), name)));
    await Promise.all(snapshots.map((name, index) => utimes(join(snapshotDir, name), new Date(1_700_000_000_000 + index * 1_000), new Date(1_700_000_000_000 + index * 1_000))));
    const completionNames = [
      'queue.db.completion-20240101T000000-001Z.bak',
      'queue.db.completion-20240201T000000-001Z.bak',
      'queue.db.completion-20240301T000000-001Z.bak',
      'queue.db.completion-20240401T000000-001Z.bak',
    ];
    await Promise.all(completionNames.map((name, index) => writeFile(join(backupDir, name), `verified-${index}`)));
    await Promise.all(completionNames.map((name, index) => utimes(join(backupDir, name), new Date(1_700_000_000_000 + index * 1_000), new Date(1_700_000_000_000 + index * 1_000))));
    const promptDir = join(promptLogsRoot, 'prompts');
    await mkdir(promptDir, { recursive: true });
    const oldPrompt = join(promptDir, '4-project--q104.log.pty.raw');
    await writeFile(oldPrompt, 'old');
    await utimes(oldPrompt, new Date(1_600_000_000_000), new Date(1_600_000_000_000));

    const result = await runStorageHygieneSweep({
      db: fakeReleaseDb(stagedRows),
      releaseBuildsRoot,
      snapshotDir,
      promptLogsRoot,
      backupDir,
      legacyBackupDir: root,
      verifyDatabaseBackupFile: (path) => readFileSync(path, 'utf8').startsWith('verified'),
      runningPromptIds: new Set(),
      promptNow: 1_700_000_000_000,
      promptMaxAgeMs: 14 * 24 * 60 * 60 * 1000,
    });

    assert.equal(result.releaseBuilds.deleted, 1);
    assert.equal(result.heapSnapshots.deleted, 1);
    assert.equal(result.databaseBackups.deleted, 1);
    assert.equal(result.promptLogArtifacts.deleted, 1);
    assert.equal((await stat(releaseBuildsRoot)).isDirectory(), true);
    assert.equal((await stat(snapshotDir)).isDirectory(), true);
  });
});
