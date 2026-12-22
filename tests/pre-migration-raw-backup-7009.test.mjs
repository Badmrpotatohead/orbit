import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getDatabase } from '../src/db-driver.js';
import { verifyDatabaseBackup, verifyDatabaseBackupInWorker } from '../src/database-backup-retention.js';
import { createOrbitDataSnapshot, criticalDataInventory } from '../src/orbit-data-snapshot.js';
import { electronBinary } from './helpers/electron-binary.mjs';

const execFileAsync = promisify(execFile);
const initFixture = fileURLToPath(new URL('./fixtures/pre-migration-init-7901.mjs', import.meta.url));

function fixture() {
  const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-raw-backup-7009-'));
  writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({ projectsRoot: orbitDir, projects: {}, settings: {} }));
  return { orbitDir, path: join(orbitDir, 'queue.db'), cleanup: () => rmSync(orbitDir, { recursive: true, force: true }) };
}

function legacyQueue(path) {
  const database = getDatabase(path, { queueHistory: false });
  database.exec(`PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, requires_review_ack INTEGER);
    CREATE TABLE prompts_archive (id INTEGER PRIMARY KEY);
    INSERT INTO prompts_archive VALUES (2);`);
  database.pragma('wal_checkpoint(TRUNCATE)');
  database.exec('INSERT INTO prompts VALUES (1, 1)');
  return database;
}

async function initialize(orbitDir) {
  const { stdout } = await execFileAsync(electronBinary, [initFixture], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: orbitDir },
    maxBuffer: 12 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('#7009 backup verification accepts intact historical schema while runtime readers reject it', async () => {
  const f = fixture();
  const database = legacyQueue(f.path);
  try {
    assert.throws(() => getDatabase(f.path, { readonly: true, fileMustExist: true }), /prompts_archive is missing columns: requires_review_ack/);
    assert.equal(verifyDatabaseBackup(f.path), true);
    assert.equal(await verifyDatabaseBackupInWorker(f.path), true);
    assert.equal(database.prepare('SELECT requires_review_ack FROM prompts').get().requires_review_ack, 1);
    assert.equal(database.prepare('PRAGMA table_info(prompts_archive)').all().some(c => c.name === 'requires_review_ack'), false);
  } finally { database.close(); f.cleanup(); }
});

for (const kind of ['pre-migration', 'pre-update']) {
  test(`#7009 ${kind} snapshot captures legacy partitions and WAL without migrating its source`, async () => {
    const f = fixture();
    const database = legacyQueue(f.path);
    try {
      const snapshot = await createOrbitDataSnapshot({
        orbitDir: f.orbitDir, kind, fromVersion: 'test',
        inventory: criticalDataInventory(f.orbitDir).filter(e => ['queue.db', 'config.json'].includes(e.relativePath)),
        verifyBackup: verifyDatabaseBackupInWorker,
      });
      assert.equal(snapshot.ok, true, snapshot.failures.join('; '));
      const record = snapshot.files.find(e => e.relativePath === 'queue.db');
      assert.equal(record.verified, true);
      assert.match(record.sha256, /^[a-f0-9]{64}$/);
      const copy = getDatabase(join(snapshot.directory, 'queue.db'), { readonly: true, queueHistory: false });
      try {
        assert.deepEqual(copy.prepare('SELECT * FROM prompts').all(), [{ id: 1, requires_review_ack: 1 }]);
        assert.deepEqual(copy.prepare('SELECT * FROM prompts_archive').all(), [{ id: 2 }]);
        assert.deepEqual(copy.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' ORDER BY name").all(),
          database.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' ORDER BY name").all());
      } finally { copy.close(); }
      assert.equal(database.prepare('PRAGMA table_info(prompts_archive)').all().some(c => c.name === 'requires_review_ack'), false);
    } finally { database.close(); f.cleanup(); }
  });
}

test('#7009 startup snapshots a mismatched archive before the existing migration repairs both stores', async () => {
  const f = fixture();
  try {
    const initial = await initialize(f.orbitDir);
    assert.equal(initial.result, 'resolved', initial.error);
    const database = getDatabase(f.path, { queueHistory: false });
    database.exec(`ALTER TABLE prompts ADD COLUMN requires_review_ack INTEGER;
      CREATE TABLE sentinel (value TEXT);
      INSERT INTO sentinel VALUES ('preserve-before-migration');`);
    database.close();
    const result = await initialize(f.orbitDir);
    assert.equal(result.result, 'resolved', result.error);
    const snapshot = result.snapshots.find(s => s.migration.state === 'migration_succeeded'
      && s.directory !== initial.snapshots[0].directory);
    assert.ok(snapshot);
    const before = getDatabase(join(snapshot.directory, 'queue.db'), { readonly: true, queueHistory: false });
    try {
      assert.equal(before.prepare('PRAGMA table_info(prompts_archive)').all().some(c => c.name === 'requires_review_ack'), false);
      assert.equal(before.prepare('SELECT value FROM sentinel').get().value, 'preserve-before-migration');
    } finally { before.close(); }
    const after = getDatabase(f.path, { readonly: true });
    try {
      assert.equal(after.prepare('PRAGMA table_info(prompts_archive)').all().some(c => c.name === 'requires_review_ack'), true);
      assert.equal(after.prepare('SELECT value FROM sentinel').get().value, 'preserve-before-migration');
    } finally { after.close(); }
    const manifest = JSON.parse(readFileSync(join(snapshot.directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.complete, true);
    assert.equal(manifest.files.find(e => e.relativePath === 'queue.db').verified, true);
    const history = getDatabase(join(f.orbitDir, 'queue-history.db'), { readonly: true, queueHistory: false });
    try {
      assert.equal(history.prepare('PRAGMA table_info(prompts_archive)').all().some(c => c.name === 'requires_review_ack'), true);
    } finally { history.close(); }
  } finally { f.cleanup(); }
});
