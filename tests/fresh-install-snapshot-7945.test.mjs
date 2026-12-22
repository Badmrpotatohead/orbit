import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { probeBetterSqlite3Binding } from '../src/db-driver.js';
import { getDatabase } from '../src/db-driver.js';
import { isEmptySqliteBaseline, verifyDatabaseBackup } from '../src/database-backup-retention.js';
import { createOrbitDataSnapshot, criticalDataInventory, restoreOrbitDataFromSnapshot } from '../src/orbit-data-snapshot.js';
import { electronBinary } from './helpers/electron-binary.mjs';

const execFileAsync = promisify(execFile);
const fixture = new URL('./fixtures/pre-migration-init-7901.mjs', import.meta.url);

function makeOrbitDir() {
  const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-fresh-7945-'));
  const configText = `${JSON.stringify({ projectsRoot: orbitDir, projects: {}, settings: {} })}\n`;
  writeFileSync(join(orbitDir, 'config.json'), configText);
  return {
    orbitDir,
    configText,
    cleanup: () => rmSync(orbitDir, { recursive: true, force: true }),
  };
}

function writeSchemaLess(path) {
  const database = getDatabase(path, { queueHistory: false });
  try { database.pragma('user_version = 1'); }
  finally { database.close(); }
}

function writeRealQueue(path) {
  const database = getDatabase(path, { queueHistory: false });
  try {
    database.exec('CREATE TABLE sentinel (value TEXT NOT NULL)');
    database.prepare('INSERT INTO sentinel (value) VALUES (?)').run('wal-only');
  } finally { database.close(); }
}

async function runInit(orbitDir) {
  const execution = await execFileAsync(electronBinary, [fileURLToPath(fixture)], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: orbitDir },
    maxBuffer: 12 * 1024 * 1024,
  });
  return JSON.parse(execution.stdout.trim().split(/\r?\n/).at(-1));
}

function manifestOf(result) {
  const directory = result.snapshots[0].directory;
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const file = (name) => manifest.files.find((entry) => entry.relativePath === name);
  return { directory, manifest, queue: file('queue.db'), history: file('queue-history.db'), config: file('config.json') };
}

test('#7945 a fresh directory and a zero-byte queue complete initializeQueue', async () => {
  const absent = makeOrbitDir();
  try {
    const result = await runInit(absent.orbitDir);
    assert.equal(result.result, 'resolved', result.error);
    const recorded = manifestOf(result);
    assert.equal(recorded.manifest.complete, true);
    assert.equal(recorded.manifest.migration.state, 'migration_succeeded');
    assert.equal(recorded.queue.missing, true);
    assert.equal(recorded.queue.emptyBaseline, undefined);
    assert.equal(recorded.config.copied, true);
    assert.equal(existsSync(join(recorded.directory, 'queue.db')), false);
    assert.equal(existsSync(join(absent.orbitDir, 'queue.db')), true);
  } finally { absent.cleanup(); }

  const empty = makeOrbitDir();
  try {
    writeFileSync(join(empty.orbitDir, 'queue.db'), '');
    writeFileSync(join(empty.orbitDir, 'queue-history.db'), '');
    assert.equal(statSync(join(empty.orbitDir, 'queue.db')).size, 0);
    const result = await runInit(empty.orbitDir);
    assert.equal(result.result, 'resolved', result.error);
    const recorded = manifestOf(result);
    assert.equal(recorded.manifest.complete, true);
    assert.equal(recorded.queue.missing, true);
    assert.equal(recorded.queue.emptyBaseline, true);
    assert.equal(recorded.history.missing, true);
    assert.equal(recorded.history.emptyBaseline, true);
    assert.equal(recorded.config.copied, true);
    assert.equal(existsSync(join(recorded.directory, 'queue.db')), false);
    assert.equal(existsSync(join(recorded.directory, 'queue-history.db')), false);
    const restored = await restoreOrbitDataFromSnapshot({
      snapshotDirectory: recorded.directory,
      orbitDir: empty.orbitDir,
    });
    assert.equal(restored.ok, true, restored.failures?.join('; '));
    assert.equal(existsSync(join(empty.orbitDir, 'queue.db')), false);
    assert.equal(existsSync(join(empty.orbitDir, 'queue-history.db')), false);
    assert.equal(readFileSync(join(empty.orbitDir, 'config.json'), 'utf8'), empty.configText);
  } finally { empty.cleanup(); }
});

test('#7945 a schema-less queue is an empty baseline and a corrupt queue still fails', async () => {
  const schemaLess = makeOrbitDir();
  try {
    const queuePath = join(schemaLess.orbitDir, 'queue.db');
    writeSchemaLess(queuePath);
    assert.equal(statSync(queuePath).size > 0, true);
    assert.equal(verifyDatabaseBackup(queuePath), false);
    assert.equal(isEmptySqliteBaseline(queuePath), true);
    const result = await runInit(schemaLess.orbitDir);
    assert.equal(result.result, 'resolved', result.error);
    const recorded = manifestOf(result);
    assert.equal(recorded.manifest.complete, true);
    assert.equal(recorded.queue.missing, true);
    assert.equal(recorded.queue.emptyBaseline, true);
    assert.equal(existsSync(join(recorded.directory, 'queue.db')), false);
    const live = getDatabase(queuePath, { readonly: true, fileMustExist: true, queueHistory: false });
    try {
      assert.equal(live.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'prompts'").get()?.present, 1);
    } finally { live.close(); }
  } finally { schemaLess.cleanup(); }

  const corrupt = makeOrbitDir();
  try {
    const queuePath = join(corrupt.orbitDir, 'queue.db');
    const bytes = 'this is not a sqlite database';
    writeFileSync(queuePath, bytes);
    assert.equal(isEmptySqliteBaseline(queuePath), false);
    assert.equal(verifyDatabaseBackup(queuePath), false);
    const result = await runInit(corrupt.orbitDir);
    assert.equal(result.result, 'rejected', result.error);
    assert.match(result.error, /Pre-migration snapshot incomplete/);
    assert.equal(result.snapshots.some((snapshot) => snapshot.complete), false);
    assert.equal(readFileSync(queuePath, 'utf8'), bytes);
  } finally { corrupt.cleanup(); }

  const corruptHistory = makeOrbitDir();
  try {
    const queuePath = join(corruptHistory.orbitDir, 'queue.db');
    writeRealQueue(queuePath);
    writeFileSync(join(corruptHistory.orbitDir, 'queue-history.db'), 'corrupt history database');
    const result = await runInit(corruptHistory.orbitDir);
    assert.equal(result.result, 'rejected', result.error);
    assert.match(result.error, /Pre-migration snapshot incomplete/);
    assert.equal(result.snapshots.some((snapshot) => snapshot.complete), false);
    const live = getDatabase(queuePath, { readonly: true, fileMustExist: true, queueHistory: false });
    try { assert.equal(live.prepare('SELECT value FROM sentinel').get()?.value, 'wal-only'); }
    finally { live.close(); }
  } finally { corruptHistory.cleanup(); }
});

test('#7945 an empty-baseline marker restores by removing the stray file', async () => {
  const fixtureDir = makeOrbitDir();
  try {
    writeSchemaLess(join(fixtureDir.orbitDir, 'queue.db'));
    const inventory = criticalDataInventory(fixtureDir.orbitDir)
      .filter((entry) => ['queue.db', 'queue-history.db', 'config.json'].includes(entry.relativePath));
    const snapshot = await createOrbitDataSnapshot({
      orbitDir: fixtureDir.orbitDir,
      inventory,
      kind: 'pre-migration',
      fromVersion: 'test',
      migration: { state: 'snapshot_complete' },
    });
    assert.equal(snapshot.ok, true, snapshot.failures.join('; '));
    const manifestPath = join(snapshot.directory, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const queue = manifest.files.find((file) => file.relativePath === 'queue.db');
    assert.equal(queue.emptyBaseline, true);
    queue.missing = false;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeRealQueue(join(fixtureDir.orbitDir, 'queue.db'));
    const restored = await restoreOrbitDataFromSnapshot({
      snapshotDirectory: snapshot.directory,
      orbitDir: fixtureDir.orbitDir,
    });
    assert.equal(restored.ok, true, restored.failures?.join('; '));
    assert.equal(existsSync(join(fixtureDir.orbitDir, 'queue.db')), false);
  } finally { fixtureDir.cleanup(); }
});

test('#7945 a pre-update snapshot still rejects an empty queue file', async () => {
  const fixtureDir = makeOrbitDir();
  try {
    writeSchemaLess(join(fixtureDir.orbitDir, 'queue.db'));
    const inventory = criticalDataInventory(fixtureDir.orbitDir)
      .filter((entry) => entry.relativePath === 'queue.db' || entry.relativePath === 'config.json');
    const snapshot = await createOrbitDataSnapshot({
      orbitDir: fixtureDir.orbitDir,
      inventory,
      kind: 'pre-update',
      fromVersion: 'test',
    });
    assert.equal(snapshot.ok, false);
    assert.equal(snapshot.manifest.files.find((file) => file.relativePath === 'queue.db').emptyBaseline, undefined);
  } finally { fixtureDir.cleanup(); }
});

test('#7945 the better-sqlite3 preflight probe does not create queue.db', () => {
  const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-probe-7945-'));
  const previous = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = orbitDir;
  const opened = [];
  try {
    probeBetterSqlite3Binding({
      openDatabase(path, options) {
        opened.push(path);
        return getDatabase(path, options);
      },
    });
    assert.deepEqual(opened, [':memory:']);
    probeBetterSqlite3Binding();
    assert.equal(existsSync(join(orbitDir, 'queue.db')), false);
    assert.equal(existsSync(join(orbitDir, 'queue-history.db')), false);
    assert.deepEqual(readdirSync(orbitDir), []);
    const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    const start = server.indexOf('const _probeBetterSqlite3');
    const body = server.slice(start, server.indexOf('return Date.now() - t0;', start));
    assert.match(body, /probeBetterSqlite3Binding\(\)/);
    assert.doesNotMatch(body, /queueDb|paths\.js|getDatabase\(/);
    const driver = readFileSync(new URL('../src/db-driver.js', import.meta.url), 'utf8');
    assert.match(driver, /function probeBetterSqlite3Binding[\s\S]*':memory:'/);
  } finally {
    if (previous === undefined) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = previous;
    rmSync(orbitDir, { recursive: true, force: true });
  }
});
