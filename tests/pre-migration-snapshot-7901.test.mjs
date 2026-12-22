import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getDatabase } from '../src/db-driver.js';
import { createOrbitDataSnapshot, criticalDataInventory, prunePreMigrationSnapshots,
  restoreOrbitDataFromSnapshot, updateMigrationSnapshotState } from '../src/orbit-data-snapshot.js';
import { electronBinary } from './helpers/electron-binary.mjs';
import { SELF_BUILD_COLUMNS } from '../src/self-build-schema.js';

const execFileAsync = promisify(execFile);
const fixture = new URL('./fixtures/pre-migration-init-7901.mjs', import.meta.url);

function makeOrbitDir({ queue = true, wal = false, config = null } = {}) {
  const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-migration-7901-'));
  const configText = `${JSON.stringify(config || { projectsRoot: orbitDir, projects: {}, settings: {} })}\n`;
  writeFileSync(join(orbitDir, 'config.json'), configText);
  let openDatabase = null;
  if (queue) {
    openDatabase = getDatabase(join(orbitDir, 'queue.db'));
    if (wal) {
      openDatabase.pragma('journal_mode = WAL');
      openDatabase.pragma('wal_autocheckpoint = 0');
    }
    openDatabase.exec('CREATE TABLE sentinel (value TEXT NOT NULL)');
    if (wal) openDatabase.pragma('wal_checkpoint(TRUNCATE)');
    openDatabase.prepare('INSERT INTO sentinel (value) VALUES (?)').run('wal-only');
    if (!wal) { openDatabase.close(); openDatabase = null; }
  }
  return { orbitDir, configText, database: openDatabase,
    cleanup: () => { try { openDatabase?.close(); } catch {} rmSync(orbitDir, { recursive: true, force: true }); } };
}

async function runInit(orbitDir, scenario = 'normal') {
  const execution = await execFileAsync(electronBinary, [fileURLToPath(fixture), scenario], {
    cwd: process.cwd(), windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: orbitDir },
    maxBuffer: 12 * 1024 * 1024,
  });
  return JSON.parse(execution.stdout.trim().split(/\r?\n/).at(-1));
}

function readSentinel(path) {
  const database = getDatabase(path, { readonly: true, fileMustExist: true });
  try { return database.prepare('SELECT value FROM sentinel').get()?.value; }
  finally { database.close(); }
}

test('#7901 backup API captures a committed WAL-only row with its config pair', async () => {
  const fixtureDir = makeOrbitDir({ wal: true });
  try {
    const { orbitDir } = fixtureDir;
    assert.ok(statSync(join(orbitDir, 'queue.db-wal')).size > 0);
    const raw = join(orbitDir, 'raw-main-file.db');
    copyFileSync(join(orbitDir, 'queue.db'), raw);
    assert.equal(readSentinel(raw), undefined, 'the raw main file does not contain the WAL-only commit');
    const result = await runInit(orbitDir);
    assert.equal(result.result, 'resolved', result.error);
    assert.equal(result.snapshots.length, 1);
    const snapshot = result.snapshots[0];
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.migration.state, 'migration_succeeded');
    assert.equal(readSentinel(join(snapshot.directory, 'queue.db')), 'wal-only');
    assert.equal(readFileSync(join(snapshot.directory, 'config.json'), 'utf8'), fixtureDir.configText);
    assert.ok(result.events.indexOf('retention') > result.events.indexOf('analyze-prompts'));
    assert.ok(result.events.indexOf('artifact-recovery') > result.events.indexOf('analyze-prompts'));
  } finally { fixtureDir.cleanup(); }
});

test('#7901 backup, verifier, config, and manifest failures abort before queue mutation', async () => {
  for (const scenario of ['backup-failure', 'verify-failure', 'config-copy-failure', 'manifest-failure']) {
    const fixtureDir = makeOrbitDir();
    try {
      const { orbitDir } = fixtureDir;
      const result = await runInit(orbitDir, scenario);
      assert.equal(result.result, 'rejected', scenario);
      assert.equal(result.dbAvailable, false, scenario);
      assert.equal(result.events.length, 0, scenario);
      assert.equal(readSentinel(join(orbitDir, 'queue.db')), 'wal-only', scenario);
      assert.equal(result.configUnchangedAfterFailure, true, scenario);
      assert.equal(result.retry, 'resolved', scenario);
      assert.equal(result.snapshotsAfterFailure.some((snapshot) => snapshot.complete), false, scenario);
      assert.equal(result.snapshots.some((snapshot) => snapshot.complete), true,
        'a later explicit same-process retry can complete a fresh snapshot');
      assert.ok(result.snapshots.some((snapshot) => !snapshot.complete || !snapshot.migration), scenario);
    } finally { fixtureDir.cleanup(); }
  }
});

test('#7901 concurrent callers share one promise and cannot use getDb before the snapshot', async () => {
  const fixtureDir = makeOrbitDir();
  try {
    const result = await runInit(fixtureDir.orbitDir, 'concurrent');
    assert.equal(result.result, 'resolved', result.error);
    assert.equal(result.sharedPromise, true);
    assert.equal(result.unavailableWhilePending, true);
    assert.equal(result.sourceUnchangedWhilePending, true);
    assert.equal(result.snapshots.length, 1);
  } finally { fixtureDir.cleanup(); }
});

test('#7901 failed migration blocks restart until explicit paired restore', async () => {
  for (const phase of ['job-lifecycle-schema', 'process-ownership-schema', 'prompts-schema',
    'reference-ledger-and-config', 'prompt-number-backfill', 'prompt-number-migration',
    'prompts-column-added', 'updated-at-trigger-dropped', 'analyze-prompts',
    'self-build-schema', 'audit-seen-baseline']) {
    const fixtureDir = makeOrbitDir();
    try {
      const { orbitDir, configText } = fixtureDir;
      const failed = await runInit(orbitDir, `fail-phase:${phase}`);
      assert.equal(failed.result, 'rejected', phase);
      assert.equal(failed.dbAvailable, false, phase);
      assert.match(failed.retry, /Unresolved queue migration/, phase);
      assert.equal(failed.snapshots.length, 1, phase);
      assert.equal(failed.snapshots[0].migration.state, 'migration_failed', phase);
      assert.equal(failed.snapshots[0].migration.phase, phase);
      assert.deepEqual(failed.events.includes('retention'), false);
      assert.deepEqual(failed.events.includes('artifact-recovery'), false);
      const snapshotDirectory = failed.snapshots[0].directory;
      const restart = await runInit(orbitDir);
      assert.equal(restart.result, 'rejected', phase);
      assert.match(restart.error, /Unresolved queue migration/);
      assert.equal(restart.snapshots.length, 1, 'restart must not snapshot the partial database');
      const restored = await restoreOrbitDataFromSnapshot({ snapshotDirectory, orbitDir });
      assert.equal(restored.ok, true, `${phase}: ${restored.failures?.join('; ')}`);
      assert.equal(readSentinel(join(orbitDir, 'queue.db')), 'wal-only');
      assert.equal(readFileSync(join(orbitDir, 'config.json'), 'utf8'), configText);
      const recovered = await runInit(orbitDir);
      assert.equal(recovered.result, 'resolved', `${phase}: ${recovered.error}`);
    } finally { fixtureDir.cleanup(); }
  }
});

test('#7901 audit and self-build rebuild failures keep the earlier recovery pair', async () => {
  for (const scenario of ['fail-phase:audit-table-renamed', 'self-build-after-swap']) {
    const fixtureDir = makeOrbitDir();
    try {
      const { orbitDir, configText } = fixtureDir;
      const database = getDatabase(join(orbitDir, 'queue.db'));
      if (scenario.includes('audit')) {
        const source = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
        const definition = source.match(/CREATE TABLE IF NOT EXISTS \$\{name\} \(([\s\S]*?)\n    \)/)?.[1];
        assert.ok(definition);
        database.exec(`CREATE TABLE audits (${definition.replace('audit_number           TEXT,', 'audit_number           TEXT NOT NULL,')})`);
      } else {
        database.exec(`CREATE TABLE self_builds (${SELF_BUILD_COLUMNS.slice(0, 26)
          .map((column) => `"${column}" TEXT`).join(', ')})`);
      }
      database.close();
      const failed = await runInit(orbitDir, scenario);
      assert.equal(failed.result, 'rejected', scenario);
      assert.equal(failed.dbAvailable, false);
      assert.equal(failed.snapshots.length, 1);
      assert.equal(failed.snapshots[0].migration.state, 'migration_failed');
      assert.match(failed.snapshots[0].migration.phase, /audit-table-renamed|self-build-schema/);
      const restored = await restoreOrbitDataFromSnapshot({ snapshotDirectory: failed.snapshots[0].directory, orbitDir });
      assert.equal(restored.ok, true, restored.failures?.join('; '));
      assert.equal(readSentinel(join(orbitDir, 'queue.db')), 'wal-only');
      assert.equal(readFileSync(join(orbitDir, 'config.json'), 'utf8'), configText);
    } finally { fixtureDir.cleanup(); }
  }
});

test('#7901 first boot records an absent database and creates schema after the snapshot', async () => {
  const fixtureDir = makeOrbitDir({ queue: false });
  try {
    const result = await runInit(fixtureDir.orbitDir);
    assert.equal(result.result, 'resolved', result.error);
    assert.equal(result.snapshots.length, 1);
    const manifest = JSON.parse(readFileSync(join(result.snapshots[0].directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.files.find((file) => file.relativePath === 'queue.db').missing, true);
    assert.equal(manifest.files.find((file) => file.relativePath === 'config.json').copied, true);
    assert.equal(existsSync(join(result.snapshots[0].directory, 'queue.db')), false);
    assert.equal(existsSync(join(fixtureDir.orbitDir, 'queue.db')), true);
  } finally { fixtureDir.cleanup(); }
});

test('#7901 retention waits for verification and preserves incomplete and failed evidence', async () => {
  const fixtureDir = makeOrbitDir();
  try {
    const { orbitDir } = fixtureDir;
    const inventory = criticalDataInventory(orbitDir)
      .filter((entry) => ['queue.db', 'config.json'].includes(entry.relativePath));
    const successful = [];
    for (let index = 0; index < 4; index += 1) {
      const snapshot = await createOrbitDataSnapshot({ orbitDir, inventory, kind: 'pre-migration',
        fromVersion: 'test', label: `success-${index}`,
        now: () => new Date(Date.UTC(2026, 8, 1, 0, 0, index)),
        migration: { state: 'snapshot_complete' } });
      assert.equal(snapshot.ok, true);
      await updateMigrationSnapshotState(snapshot.directory, 'migration_succeeded');
      successful.push(snapshot.directory);
    }
    const failed = await createOrbitDataSnapshot({ orbitDir, inventory, kind: 'pre-migration',
      fromVersion: 'test', label: 'failed', migration: { state: 'snapshot_complete' } });
    await updateMigrationSnapshotState(failed.directory, 'migration_failed');
    const incomplete = await createOrbitDataSnapshot({ orbitDir, inventory, kind: 'pre-migration',
      fromVersion: 'test', label: 'unverified', verifyBackup: async () => false });
    assert.equal(incomplete.ok, false);

    let release;
    let entered;
    const verificationEntered = new Promise((resolve) => { entered = resolve; });
    const verification = new Promise((resolve) => { release = resolve; });
    const pending = prunePreMigrationSnapshots({ orbitDir,
      verifyBackup: async () => { entered(); return verification; } });
    await verificationEntered;
    assert.equal(existsSync(successful[0]), true, 'no deletion precedes verification');
    await new Promise((resolve) => setImmediate(resolve));
    release(true);
    const retained = await pending;
    assert.deepEqual(retained.deletedPaths, [successful[0]]);
    assert.equal(existsSync(failed.directory), true);
    assert.equal(existsSync(incomplete.directory), true);
    const rejected = await prunePreMigrationSnapshots({ orbitDir, keep: 1,
      verifyBackup: async () => { throw new Error('injected verifier rejection'); } });
    assert.equal(rejected.deleted, 0);
    assert.equal(existsSync(successful[1]), true);
  } finally { fixtureDir.cleanup(); }
});

test('#7901 delayed verification gates migration and retention errors preserve success', async () => {
  const fixtureDir = makeOrbitDir();
  try {
    const verified = await runInit(fixtureDir.orbitDir, 'delayed-verification');
    assert.equal(verified.result, 'resolved', verified.error);
    assert.equal(verified.unavailableWhilePending, true);
    const oldVersion = getDatabase(join(fixtureDir.orbitDir, 'queue.db'), { queueHistory: false });
    oldVersion.pragma('user_version = 0');
    oldVersion.close();
    const retained = await runInit(fixtureDir.orbitDir, 'retention-error');
    assert.equal(retained.result, 'resolved', retained.error);
    assert.equal(retained.dbAvailable, true);
    assert.equal(retained.snapshots.at(-1)?.migration?.state, 'migration_succeeded');
  } finally { fixtureDir.cleanup(); }
});

test('#7901 restore refuses corrupted output and removes stale destination sidecars after replacement', async () => {
  const fixtureDir = makeOrbitDir({ wal: true });
  try {
    const { orbitDir, configText } = fixtureDir;
    const inventory = criticalDataInventory(orbitDir)
      .filter((entry) => ['queue.db', 'config.json'].includes(entry.relativePath));
    const snapshot = await createOrbitDataSnapshot({ orbitDir, inventory, kind: 'pre-migration',
      fromVersion: 'test', migration: { state: 'snapshot_complete' } });
    assert.equal(snapshot.ok, true);
    fixtureDir.database.close();
    fixtureDir.database = null;
    const live = getDatabase(join(orbitDir, 'queue.db'));
    live.prepare('INSERT INTO sentinel (value) VALUES (?)').run('post-snapshot');
    live.close();
    writeFileSync(join(orbitDir, 'config.json'), '{"changed":true}\n');
    const configCopy = join(snapshot.directory, 'config.json');
    writeFileSync(configCopy, 'corrupt');
    const refused = await restoreOrbitDataFromSnapshot({ snapshotDirectory: snapshot.directory, orbitDir });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'snapshot-unverified');
    assert.equal(readFileSync(join(orbitDir, 'config.json'), 'utf8'), '{"changed":true}\n');
    writeFileSync(configCopy, configText);
    writeFileSync(join(orbitDir, 'queue.db-wal'), 'stale WAL');
    writeFileSync(join(orbitDir, 'queue.db-shm'), 'stale SHM');
    const restored = await restoreOrbitDataFromSnapshot({ snapshotDirectory: snapshot.directory, orbitDir });
    assert.equal(restored.ok, true, restored.failures?.join('; '));
    assert.equal(existsSync(join(orbitDir, 'queue.db-wal')), false);
    assert.equal(existsSync(join(orbitDir, 'queue.db-shm')), false);
    assert.equal(readSentinel(join(orbitDir, 'queue.db')), 'wal-only');
    assert.equal(readFileSync(join(orbitDir, 'config.json'), 'utf8'), configText);
  } finally { fixtureDir.cleanup(); }
});

test('#7901 config-ledger write failure remains idempotent and the first pair restores', async () => {
  const config = { projects: {}, settings: { referenceDelta: { outcomeLedger: {
    orbit: { 'prompt:42': { outcome: 'processed', policyVersion: 1, terminal: true, promptNumber: '42' } },
  } } } };
  const fixtureDir = makeOrbitDir({ config });
  try {
    const { orbitDir, configText } = fixtureDir;
    const first = await runInit(orbitDir, 'config-ledger-failure');
    assert.equal(first.result, 'resolved', first.error);
    assert.ok(JSON.parse(readFileSync(join(orbitDir, 'config.json'), 'utf8')).settings.referenceDelta.outcomeLedger);
    const second = await runInit(orbitDir);
    assert.equal(second.result, 'resolved', second.error);
    const database = getDatabase(join(orbitDir, 'queue.db'), { readonly: true, fileMustExist: true });
    try { assert.equal(database.prepare('SELECT COUNT(*) AS n FROM reference_delta_outcomes').get().n, 1); }
    finally { database.close(); }
    assert.equal(JSON.parse(readFileSync(join(orbitDir, 'config.json'), 'utf8')).settings.referenceDelta.outcomeLedger, undefined);
    const restored = await restoreOrbitDataFromSnapshot({ snapshotDirectory: first.snapshots[0].directory, orbitDir });
    assert.equal(restored.ok, true, restored.failures?.join('; '));
    assert.equal(readFileSync(join(orbitDir, 'config.json'), 'utf8'), configText);
    assert.equal(readSentinel(join(orbitDir, 'queue.db')), 'wal-only');
  } finally { fixtureDir.cleanup(); }

  const cleanupFailure = makeOrbitDir({ config });
  try {
    const { orbitDir, configText } = cleanupFailure;
    const failed = await runInit(orbitDir, 'fail-phase:reference-ledger-and-config');
    assert.equal(failed.result, 'rejected');
    assert.equal(JSON.parse(readFileSync(join(orbitDir, 'config.json'), 'utf8')).settings.referenceDelta.outcomeLedger, undefined);
    const restored = await restoreOrbitDataFromSnapshot({ snapshotDirectory: failed.snapshots[0].directory, orbitDir });
    assert.equal(restored.ok, true, restored.failures?.join('; '));
    assert.equal(readFileSync(join(orbitDir, 'config.json'), 'utf8'), configText);
    assert.equal(readSentinel(join(orbitDir, 'queue.db')), 'wal-only');
  } finally { cleanupFailure.cleanup(); }
});

test('#7901 staged self-build recovery waits for successful migration', async () => {
  const fixtureDir = makeOrbitDir();
  try {
    const { orbitDir } = fixtureDir;
    const initial = await runInit(orbitDir);
    assert.equal(initial.result, 'resolved', initial.error);
    const database = getDatabase(join(orbitDir, 'queue.db'));
    database.prepare(`INSERT INTO self_builds
      (build_id, legacy_build_id, project, phase, source_ref, host_platform, host_identity, requested_target, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('staged-fixture', 7901, 'orbit', 'artifact_staging', 'HEAD', process.platform, 'fixture', 'local', '2026-09-01T00:00:00.000Z');
    database.pragma('user_version = 0'); // Exercise a real upgrade, not a current-state launch.
    database.close();
    const releaseRoot = join(orbitDir, 'release-builds-test');
    const failed = await runInit(orbitDir, 'fail-phase:analyze-prompts');
    assert.equal(failed.result, 'rejected');
    assert.equal(failed.events.includes('artifact-recovery'), false);
    assert.equal(existsSync(releaseRoot), false, 'failure cannot inspect or rename staged artifacts');
    const snapshot = failed.snapshots.find((item) => item.migration.state === 'migration_failed');
    const restored = await restoreOrbitDataFromSnapshot({ snapshotDirectory: snapshot.directory, orbitDir });
    assert.equal(restored.ok, true, restored.failures?.join('; '));
    const recovered = await runInit(orbitDir, 'artifact-real');
    assert.equal(recovered.result, 'resolved', recovered.error);
    assert.equal(recovered.events.includes('artifact-recovery'), true);
    assert.equal(existsSync(releaseRoot), true, 'real recovery begins after successful migration');
    const current = getDatabase(join(orbitDir, 'queue.db'), { readonly: true, fileMustExist: true });
    try { assert.equal(current.prepare('SELECT phase FROM self_builds WHERE build_id = ?').get('staged-fixture').phase, 'artifact_staging'); }
    finally { current.close(); }
  } finally { fixtureDir.cleanup(); }
});

test('#7901 static caller audit requires await or returned initQueue promise', async () => {
  const { readdirSync } = await import('node:fs');
  const { join: pathJoin } = await import('node:path');
  const ts = (await import('typescript')).default;
  const failures = [];
  function scan(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = pathJoin(directory, entry.name);
      if (entry.isDirectory()) { scan(path); continue; }
      if (!/\.(?:m?js)$/.test(entry.name)) continue;
      const source = readFileSync(path, 'utf8');
      if (!source.includes('initQueue(')) continue;
      for (const [index, line] of source.split(/\r?\n/).entries()) {
        const captured = line.match(/\bconst\s+(\w+)\s*=\s*(?:\w+\.)?initQueue\(\);/);
        const subsequentlyAwaited = captured
          && (new RegExp(`\\bawait ${captured[1]}\\b`).test(source)
            || (/await Promise\.all\(\[first, second\]\)/.test(source)
              && ['first', 'second'].includes(captured[1])));
        if (/\binitQueue\(\);/.test(line) && !/^\s*\/\//.test(line)
          && !subsequentlyAwaited
          && !/\bawait\s+(?:\w+\.)?initQueue\(\);|\breturn\s+(?:\w+\.)?initQueue\(\);/.test(line)) {
          failures.push(`${path}:${index + 1}:embedded`);
        }
      }
      const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      function visit(node, ancestors = []) {
        if (ts.isCallExpression(node) && /^(?:\w+\.)?initQueue$/.test(node.expression.getText(ast))) {
          const parent = ancestors.at(-1);
          const capturedForAwait = ts.isVariableDeclaration(parent)
            && (new RegExp(`\\bawait ${parent.name.getText(ast)}\\b`).test(source)
              || (/await Promise\.all\(\[first, second\]\)/.test(source)
                && ['first', 'second'].includes(parent.name.getText(ast))));
          if (!ts.isAwaitExpression(parent) && !ts.isReturnStatement(parent)
            && !(ts.isArrowFunction(parent) && parent.body === node) && !capturedForAwait) {
            failures.push(`${path}:${ast.getLineAndCharacterOfPosition(node.pos).line + 1}`);
          }
        }
        ts.forEachChild(node, (child) => visit(child, [...ancestors, node]));
      }
      visit(ast);
    }
  }
  for (const folder of ['src', 'scripts', 'tests', 'test', 'electron']) scan(folder);
  assert.deepEqual(failures, []);
});
