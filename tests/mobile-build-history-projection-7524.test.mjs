import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..');
const testRoot = join(repoRoot, '.orbit', 'tmp', `mobile-build-projection-7524-${process.pid}`);
const orbitConfigDir = join(testRoot, 'orbit-config');
const artifactPath = join(testRoot, 'HereForIt-release.aab');
mkdirSync(orbitConfigDir, { recursive: true });
writeFileSync(artifactPath, 'fixture artifact', 'utf8');
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;

const { getDatabase } = await import('../src/db-driver.js');
const { mobileBuildsDb, queueDb } = await import('../src/paths.js');
const preMigrationQueue = getDatabase(queueDb);
preMigrationQueue.exec(`
  CREATE TABLE builds (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    version TEXT,
    build_number INTEGER,
    platform TEXT,
    target TEXT,
    kind TEXT,
    node TEXT,
    source_node_id TEXT,
    target_node_id TEXT,
    started_at TEXT,
    finished_at TEXT,
    status TEXT,
    artifact_manifest TEXT,
    verify_result TEXT,
    verify_output TEXT,
    release_notes_path TEXT,
    publish_state TEXT DEFAULT 'none',
    publish_url TEXT,
    upload_intent TEXT,
    upload_outcome TEXT,
    upload_message TEXT,
    log_path TEXT,
    process_pid INTEGER,
    process_started_at TEXT,
    process_identity TEXT,
    host_identity TEXT,
    process_group_or_job_id TEXT,
    typed_result TEXT,
    execution_id TEXT,
    request_key TEXT,
    command_role TEXT,
    source_commit TEXT,
    version_commit TEXT,
    version_record_state TEXT,
    version_record_message TEXT,
    artifacts_pruned INTEGER NOT NULL DEFAULT 0,
    artifacts_pruned_at TEXT,
    signing_outcomes TEXT
  );
  INSERT INTO builds (id, project, platform, target, started_at, status)
  VALUES (9001, 'HereForIt', 'android', 'android-release-aab', '2026-07-20 10:00:00', 'succeeded');
`);
preMigrationQueue.close();
const legacyDb = getDatabase(mobileBuildsDb);
legacyDb.exec(`
  CREATE TABLE mobile_builds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_slug TEXT NOT NULL,
    target TEXT NOT NULL,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    ended_at DATETIME,
    exit_code INTEGER,
    artifact_path TEXT,
    duration_ms INTEGER,
    error_message TEXT,
    version TEXT,
    build_number INTEGER,
    upload_outcome TEXT,
    upload_message TEXT,
    source_commit TEXT,
    protected_branch TEXT
  );
`);
legacyDb.prepare(`
  INSERT INTO mobile_builds (
    id, project_slug, target, started_at, ended_at, exit_code, artifact_path,
    duration_ms, error_message, version, build_number, upload_outcome,
    upload_message, source_commit, protected_branch
  ) VALUES (
    41, 'HereForIt', 'android-release-aab', '2026-07-19 10:00:00',
    '2026-07-19 10:05:00', 0, ?, 300000, NULL, '2.4.1', 87,
    'upload-completed', 'published', 'abc123', 'release/mobile'
  )
`).run(artifactPath);
legacyDb.close();

const queue = await import('../src/queue.js');
const {
  backfillLegacyMobileBuildHistory,
  LEGACY_MOBILE_BUILD_PROVENANCE,
} = await import('../src/legacy-mobile-build-projection.js');
const {
  createMobileBuildHistoryReadModel,
  normalizeDispatchBuild,
  normalizeLegacyMobileBuild,
} = await import('../src/mobile-build-history.js');
await queue.initQueue();

test.after(() => {
  try { queue.getDb().close(); } catch { /* fixture cleanup only */ }
  rmSync(testRoot, { recursive: true, force: true });
});

test('startup schema and backfill preserve complete legacy history with explicit provenance', () => {
  const db = queue.getDb();
  const columns = new Set(db.prepare('PRAGMA table_info(builds)').all().map(row => row.name));
  for (const column of [
    'ended_at', 'exit_code', 'artifact_path', 'duration_ms', 'error_message',
    'protected_branch', 'provenance', 'legacy_build_id',
  ]) assert.equal(columns.has(column), true, `missing projection column ${column}`);
  assert.deepEqual(
    db.prepare('SELECT provenance, legacy_build_id FROM builds WHERE id = 9001').get(),
    { provenance: 'dispatch', legacy_build_id: null },
  );

  const row = db.prepare('SELECT * FROM builds WHERE provenance = ?').get(LEGACY_MOBILE_BUILD_PROVENANCE);
  assert.deepEqual({
    project: row.project,
    target: row.target,
    started_at: row.started_at,
    ended_at: row.ended_at,
    exit_code: row.exit_code,
    artifact_path: row.artifact_path,
    duration_ms: row.duration_ms,
    error_message: row.error_message,
    version: row.version,
    build_number: row.build_number,
    upload_outcome: row.upload_outcome,
    upload_message: row.upload_message,
    source_commit: row.source_commit,
    protected_branch: row.protected_branch,
    provenance: row.provenance,
    legacy_build_id: row.legacy_build_id,
  }, {
    project: 'HereForIt',
    target: 'android-release-aab',
    started_at: '2026-07-19 10:00:00',
    ended_at: '2026-07-19 10:05:00',
    exit_code: 0,
    artifact_path: artifactPath,
    duration_ms: 300000,
    error_message: null,
    version: '2.4.1',
    build_number: 87,
    upload_outcome: 'upload-completed',
    upload_message: 'published',
    source_commit: 'abc123',
    protected_branch: 'release/mobile',
    provenance: LEGACY_MOBILE_BUILD_PROVENANCE,
    legacy_build_id: 41,
  });
});

test('backfill is idempotent and projected reader output matches the old reader field for field', () => {
  const db = queue.getDb();
  const projectionBefore = db.prepare('SELECT * FROM builds WHERE provenance = ?').all(LEGACY_MOBILE_BUILD_PROVENANCE);
  const firstProjectionId = projectionBefore[0].id;

  const second = backfillLegacyMobileBuildHistory(db);
  assert.equal(second.sourceRows, 1);
  assert.equal(second.inserted, 0);
  const projectionAfter = db.prepare('SELECT * FROM builds WHERE provenance = ?').all(LEGACY_MOBILE_BUILD_PROVENANCE);
  assert.equal(projectionAfter.length, 1);
  assert.equal(projectionAfter[0].id, firstProjectionId);

  const sourceDb = getDatabase(mobileBuildsDb, { readonly: true, fileMustExist: true });
  const legacyRow = sourceDb.prepare('SELECT * FROM mobile_builds WHERE id = 41').get();
  sourceDb.close();
  const oldReaderOutput = normalizeLegacyMobileBuild({ ...legacyRow, artifactExists: true });
  const projectedReaderOutput = normalizeDispatchBuild(projectionAfter[0], { artifactExists: () => true });
  assert.deepEqual(projectedReaderOutput, oldReaderOutput);
});

test('unified history prefers the durable projection without duplicating the legacy source row', async () => {
  const db = queue.getDb();
  const projection = db.prepare('SELECT * FROM builds WHERE provenance = ?').get(LEGACY_MOBILE_BUILD_PROVENANCE);
  const sourceDb = getDatabase(mobileBuildsDb, { readonly: true, fileMustExist: true });
  const legacyRow = sourceDb.prepare('SELECT * FROM mobile_builds WHERE id = 41').get();
  sourceDb.close();
  const readHistory = createMobileBuildHistoryReadModel({
    readLegacyBuilds: () => [{ ...legacyRow, artifactExists: true }],
    readLegacyActiveBuild: () => null,
    readDispatchBuilds: () => [projection],
    artifactExists: () => true,
  });

  const result = await readHistory('HereForIt');
  assert.equal(result.builds.length, 1);
  assert.deepEqual(result.builds[0], normalizeLegacyMobileBuild({ ...legacyRow, artifactExists: true }));
});

test('unified history retains the live legacy overlay while a projected build is still running', async () => {
  const projection = queue.getDb().prepare('SELECT * FROM builds WHERE provenance = ?').get(LEGACY_MOBILE_BUILD_PROVENANCE);
  const readHistory = createMobileBuildHistoryReadModel({
    readLegacyBuilds: () => [{ id: 41, project_slug: 'HereForIt', target: 'android-release-aab' }],
    readLegacyActiveBuild: () => ({
      target: 'android-release-aab',
      getState: () => ({ buildId: 41, status: 'running', startedAt: '2026-07-19T10:00:00.000Z' }),
    }),
    readDispatchBuilds: () => [projection],
    artifactExists: () => true,
  });

  const result = await readHistory('HereForIt');
  assert.equal(result.builds.length, 1);
  assert.equal(result.builds[0].status, 'running');
  assert.equal(result.builds[0].live.running, true);
  assert.equal(result.builds[0]._pbKey, 'local:mobile:41');
});

test('desktop Builds loader uses the Dispatch projection and legacy GET routes stay registered', () => {
  const mobileProjects = readFileSync(join(repoRoot, 'src', 'modules', 'mobile-projects.js'), 'utf8');
  const loadStart = mobileProjects.indexOf('function _loadBuilds');
  const loadEnd = mobileProjects.indexOf('function _buildLogViewHtml', loadStart);
  const loader = mobileProjects.slice(loadStart, loadEnd);
  assert.match(loader, /\/release\/builds\/.*\/history/);
  assert.doesNotMatch(loader, /\/api\/builds\//);

  const server = readFileSync(join(repoRoot, 'src', 'server.js'), 'utf8');
  assert.ok(server.includes("app.get('/api/builds/:projectSlug/history'"), 'legacy history GET route must remain live');
  for (const route of [
    '/api/builds/stream/:id',
    '/api/builds/status/:id',
  ]) {
    const routeIndex = server.indexOf(`app.get(\n    '${route}'`);
    assert.ok(routeIndex >= 0, `legacy GET tombstone must remain registered: ${route}`);
    const registration = server.slice(routeIndex, routeIndex + 400);
    assert.ok(registration.includes(`legacyMobileBuildRouteTelemetry('${route}')`));
    assert.ok(registration.includes(`rejectLegacyMobileReleaseStart('${route}')`));
  }
  assert.doesNotMatch(server, /_attachRemoteBuildListeners/);
});
