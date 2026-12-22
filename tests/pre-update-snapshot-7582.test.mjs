// #7582 — pre-update snapshots and the rollback data restore.
//
// These tests exist because the rollback path is allowed to replace Orbit's
// data ONLY after proving it snapshotted what it replaced. Everything here is
// about that proof: the SQLite backup API is used (never a raw copy of a live
// database), the snapshot verifies, retention keeps the newest three and
// touches nothing else, and a restore snapshots the current data first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { getDatabase } from '../src/db-driver.js';
import {
  PRE_RESTORE_SNAPSHOT_PREFIX,
  SNAPSHOT_KEEP,
  createOrbitDataSnapshot,
  criticalDataInventory,
  findSnapshotForVersion,
  listOrbitDataSnapshots,
  pruneOrbitDataSnapshots,
  restoreOrbitDataFromSnapshot,
} from '../src/orbit-data-snapshot.js';
import {
  consumePendingDataRestore,
  pendingRestorePath,
  readPendingRestoreRequest,
  writePendingRestoreRequest,
} from '../src/rollback-restore.js';

function makeOrbitDir(tag) {
  const root = mkdtempSync(join(tmpdir(), `orbit-7582-snap-${tag}-`));
  const orbitDir = join(root, '.orbit');
  mkdirSync(orbitDir, { recursive: true });
  return { root, orbitDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function seedCriticalData(orbitDir, { rows = 3, config = { projects: { orbit: { path: 'C:/projects/orbit' } } } } = {}) {
  const database = getDatabase(join(orbitDir, 'queue.db'));
  database.exec('CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, title TEXT)');
  const insert = database.prepare('INSERT INTO prompts (title) VALUES (?)');
  for (let index = 0; index < rows; index += 1) insert.run(`row-${index}`);
  database.close();
  writeFileSync(join(orbitDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  writeFileSync(join(orbitDir, 'lock-secret'), 'lock-secret-value', 'utf8');
  writeFileSync(join(orbitDir, 'vault.json'), JSON.stringify({ v: 1, salt: 's', iv: 'i', tag: 't', data: 'd' }), 'utf8');
}

function countRows(path) {
  const database = getDatabase(path, { readonly: true, fileMustExist: true });
  try {
    return database.prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
  } finally {
    database.close();
  }
}

test('#7582 pre-update snapshot writes databases through the SQLite backup API, not a file copy', async () => {
  const { orbitDir, cleanup } = makeOrbitDir('api');
  try {
    seedCriticalData(orbitDir, { rows: 2 });
    const events = [];
    const realBackup = [];
    const openDatabase = (path, options) => {
      const database = getDatabase(path, options);
      const originalBackup = database.backup.bind(database);
      database.backup = async (destination) => {
        events.push({ from: path, to: destination });
        realBackup.push(destination);
        return originalBackup(destination);
      };
      return database;
    };

    const snapshot = await createOrbitDataSnapshot({
      orbitDir,
      fromVersion: '2.163.45',
      toVersion: '2.163.23',
      reason: 'rollback',
      openDatabase,
      now: () => new Date('2026-09-16T10:00:00.000Z'),
    });

    assert.equal(snapshot.ok, true, 'the snapshot must be complete');
    assert.match(snapshot.directory, /pre-update-2\.163\.45-2026-09-16T10-00-00-000Z$/, 'the directory names both versions and the time');

    const databaseCopy = join(snapshot.directory, 'queue.db');
    assert.equal(existsSync(databaseCopy), true, 'queue.db is in the snapshot');
    assert.equal(realBackup.includes(databaseCopy), true, 'queue.db was written by database.backup(), not copyFile');
    assert.equal(events.length >= 1, true);
    assert.equal(countRows(databaseCopy), 2, 'the snapshot is a readable database with the same rows');

    const queueEntry = snapshot.manifest.files.find((file) => file.relativePath === 'queue.db');
    assert.equal(queueEntry.kind, 'sqlite');
    assert.equal(queueEntry.verified, true, 'each database copy is integrity-checked before the snapshot is called complete');
    assert.equal(snapshot.manifest.files.find((file) => file.relativePath === 'config.json').copied, true);

    const manifest = JSON.parse(readFileSync(join(snapshot.directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.fromVersion, '2.163.45');
    assert.equal(manifest.toVersion, '2.163.23');
    assert.equal(manifest.complete, true);
  } finally {
    cleanup();
  }
});

test('#7582 retention keeps the newest three pre-update snapshots and deletes nothing else', async () => {
  const { orbitDir, cleanup } = makeOrbitDir('retain');
  try {
    seedCriticalData(orbitDir);
    const backupRoot = join(orbitDir, 'backups');
    mkdirSync(backupRoot, { recursive: true });

    // Files and snapshots owned by OTHER mechanisms must survive untouched.
    const foreignBackup = join(backupRoot, 'queue.db.backup-2026-09-11T01-53-42-367Z');
    writeFileSync(foreignBackup, 'managed by database-backup-retention', 'utf8');
    const pluginBackup = join(backupRoot, 'plugins', 'demo', 'data.db');
    mkdirSync(join(backupRoot, 'plugins', 'demo'), { recursive: true });
    writeFileSync(pluginBackup, 'managed by plugin-data-backup', 'utf8');

    const created = [];
    for (let index = 0; index < SNAPSHOT_KEEP + 1; index += 1) {
      const snapshot = await createOrbitDataSnapshot({
        orbitDir,
        fromVersion: `2.16${index}.0`,
        toVersion: '2.170.0',
        reason: 'rollback',
        now: () => new Date(Date.UTC(2026, 8, 10, 0, 0, index * 10)),
      });
      assert.equal(snapshot.ok, true);
      created.push(snapshot.directory);
    }
    const safety = await createOrbitDataSnapshot({
      orbitDir,
      fromVersion: '2.170.0',
      toVersion: '2.170.0',
      reason: 'data-restore',
      kind: 'pre-restore',
      now: () => new Date(Date.UTC(2026, 8, 10, 0, 0, 30)),
    });

    const pruned = pruneOrbitDataSnapshots({ orbitDir, keep: SNAPSHOT_KEEP });
    assert.equal(pruned.deleted, 1, 'exactly the oldest pre-update snapshot is pruned');
    assert.deepEqual(pruned.deletedPaths, [created[0]]);
    assert.equal(existsSync(created[0]), false);
    for (const directory of created.slice(1)) {
      assert.equal(existsSync(directory), true, `${directory} is kept`);
    }
    assert.equal(existsSync(foreignBackup), true, 'the managed queue.db backups are never pruned by this path');
    assert.equal(existsSync(pluginBackup), true, 'plugin data backups are never pruned by this path');
    assert.equal(existsSync(safety.directory), true, 'a pre-restore snapshot is the only copy of replaced data and is never pruned');
    assert.equal(listOrbitDataSnapshots(null, orbitDir).filter((snapshot) => snapshot.kind === 'pre-restore').length, 1);
    assert.equal(readdirSync(join(backupRoot, 'plugins')).length, 1);
  } finally {
    cleanup();
  }
});

test('#7582 an interrupted snapshot is never offered as a restore point', async () => {
  const { orbitDir, cleanup } = makeOrbitDir('incomplete');
  try {
    seedCriticalData(orbitDir);
    const backupRoot = join(orbitDir, 'backups');
    const incomplete = join(backupRoot, 'pre-update-2.170.0-2026-09-16T10-00-00-000Z');
    mkdirSync(incomplete, { recursive: true });
    writeFileSync(join(incomplete, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, kind: 'pre-update', fromVersion: '2.170.0', toVersion: '2.170.0',
      complete: false, failures: ['queue.db could not be snapshotted'], files: [],
    }), 'utf8');

    assert.equal(findSnapshotForVersion({ toVersion: '2.170.0', orbitDir }), null);
    const listed = listOrbitDataSnapshots(null, orbitDir).find((snapshot) => snapshot.name === 'pre-update-2.170.0-2026-09-16T10-00-00-000Z');
    assert.equal(listed.complete, false);

    const restored = await restoreOrbitDataFromSnapshot({ snapshotDirectory: incomplete, orbitDir });
    assert.equal(restored.ok, false);
    assert.equal(restored.reason, 'snapshot-incomplete');
    assert.deepEqual(restored.restored, []);
  } finally {
    cleanup();
  }
});

test('#7582 a data restore snapshots the current data before it replaces anything', async () => {
  const { orbitDir, cleanup } = makeOrbitDir('restore-order');
  try {
    seedCriticalData(orbitDir);
    const source = await createOrbitDataSnapshot({
      orbitDir, fromVersion: '2.163.45', toVersion: '2.170.0', reason: 'update-apply',
      now: () => new Date('2026-09-15T10:00:00.000Z'),
    });
    await writePendingRestoreRequest({
      orbitDir,
      request: { fromVersion: '2.170.0', targetVersion: '2.163.45', snapshotDirectory: source.directory, createdAt: '2026-09-16T09:00:00.000Z' },
    });

    const events = [];
    const result = await consumePendingDataRestore({
      orbitDir,
      runningVersion: '2.163.45',
      createCurrentDataSnapshot: async (options) => {
        events.push('snapshot-current');
        return { ok: true, directory: join(orbitDir, 'backups', `${PRE_RESTORE_SNAPSHOT_PREFIX}2.163.45-test`), failures: [] };
      },
      restore: async ({ snapshotDirectory }) => {
        events.push(`restore:${snapshotDirectory}`);
        return { ok: true, restored: ['queue.db', 'config.json'], skipped: [] };
      },
    });

    assert.deepEqual(events, ['snapshot-current', `restore:${source.directory}`], 'the current data is snapshotted BEFORE the restore writes');
    assert.equal(result.action, 'restored');
    assert.deepEqual(result.restored, ['queue.db', 'config.json']);
    assert.equal(await readPendingRestoreRequest({ orbitDir }), null, 'a satisfied request is consumed');
    const consumed = JSON.parse(readFileSync(join(result.safetySnapshotDirectory, 'restore-request.consumed.json'), 'utf8'));
    assert.equal(consumed.snapshotDirectory, source.directory);
    assert.equal(consumed.outcome, 'restored');
  } finally {
    cleanup();
  }
});

test('#7582 a restore that cannot snapshot the current data restores nothing and keeps the request', async () => {
  const { orbitDir, cleanup } = makeOrbitDir('restore-refuse');
  try {
    seedCriticalData(orbitDir);
    await writePendingRestoreRequest({
      orbitDir,
      request: { fromVersion: '2.170.0', targetVersion: '2.163.45', snapshotDirectory: 'C:/snapshots/pre-update', createdAt: '2026-09-16T09:00:00.000Z' },
    });

    let restored = false;
    const result = await consumePendingDataRestore({
      orbitDir,
      runningVersion: '2.163.45',
      createCurrentDataSnapshot: async () => ({ ok: false, failures: ['disk full'] }),
      restore: async () => { restored = true; return { ok: true, restored: ['queue.db'] }; },
    });

    assert.equal(restored, false, 'nothing is restored without a snapshot of the data being replaced');
    assert.equal(result.action, 'restore-failed');
    assert.equal(result.reason, 'safety-snapshot-failed');
    const retained = await readPendingRestoreRequest({ orbitDir });
    assert.equal(retained.targetVersion, '2.163.45', 'the request survives for the next launch');
  } finally {
    cleanup();
  }
});

test('#7582 a restore is refused for any version the request was not made for', async () => {
  const { orbitDir, cleanup } = makeOrbitDir('restore-mismatch');
  try {
    seedCriticalData(orbitDir);
    await writePendingRestoreRequest({
      orbitDir,
      request: { fromVersion: '2.170.0', targetVersion: '2.163.45', snapshotDirectory: 'C:/snapshots/pre-update', createdAt: '2026-09-16T09:00:00.000Z' },
    });
    let restoreCalls = 0;

    const deferred = await consumePendingDataRestore({
      orbitDir, runningVersion: '2.170.0',
      createCurrentDataSnapshot: async () => ({ ok: true, directory: 'x' }),
      restore: async () => { restoreCalls += 1; return { ok: true, restored: [] }; },
    });
    assert.equal(deferred.action, 'deferred', 'the rollback has not happened yet, so the request waits');
    assert.equal(restoreCalls, 0);

    const blocked = await consumePendingDataRestore({
      orbitDir, runningVersion: '2.180.0',
      createCurrentDataSnapshot: async () => ({ ok: true, directory: 'x' }),
      restore: async () => { restoreCalls += 1; return { ok: true, restored: [] }; },
    });
    assert.equal(blocked.action, 'blocked');
    assert.equal(restoreCalls, 0, 'data is never restored into a version it was not captured for');
    assert.notEqual(await readPendingRestoreRequest({ orbitDir }), null);
    assert.equal(existsSync(pendingRestorePath(orbitDir)), true);
  } finally {
    cleanup();
  }
});

test('#7582 the critical-data inventory never leaves ~/.orbit and marks the config required', () => {
  const base = join('C:/home', '.orbit');
  const inventory = criticalDataInventory(base);
  assert.equal(
    inventory.every((entry) => !relative(base, entry.path).startsWith('..')),
    true,
    'every critical file lives inside ~/.orbit',
  );
  const names = inventory.map((entry) => entry.relativePath);
  for (const expected of ['queue.db', 'config.json', 'vault.json', 'lock-secret', 'mcp-working-sessions.json']) {
    assert.equal(names.includes(expected), true, `${expected} is part of the critical data`);
  }
  assert.equal(inventory.find((entry) => entry.relativePath === 'config.json').required, true);
  assert.equal(inventory.find((entry) => entry.relativePath === 'lock-secret').secret, true);
});
