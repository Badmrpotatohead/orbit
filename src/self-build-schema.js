export const SELF_BUILD_PHASE_VALUES = Object.freeze([
  'requested',
  'locked',
  'pinned',
  'worktree_created',
  'dependencies_ready',
  'building',
  'artifact_staging',
  'verifying',
  'verified',
  'cancelling',
  'failed',
  'cancelled',
  'cancellation_unconfirmed',
  'interrupted',
]);

export const SELF_BUILD_COLUMNS = Object.freeze([
  'build_id',
  'legacy_build_id',
  'project',
  'phase',
  'source_ref',
  'pinned_commit',
  'host_platform',
  'host_identity',
  'requested_target',
  'worktree_path',
  'process_pid',
  'process_started_at',
  'process_identity',
  'process_group_or_job_id',
  'created_at',
  'locked_at',
  'pinned_at',
  'worktree_created_at',
  'dependencies_ready_at',
  'started_at',
  'finished_at',
  'failed_at',
  'cancelled_at',
  'interrupted_at',
  'terminal_failure_reason',
  'dependency_bootstrap_evidence',
  'artifact_root',
  'artifact_manifest_json',
  'verification_report_json',
  'staged_at',
  'verified_at',
  'cancellation_requested_at',
  'cancellation_confirmed_at',
  'staging_attempt_id',
  'staging_lease_host_identity',
  'staging_lease_process_pid',
  'staging_lease_process_started_at',
  'staging_lease_acquired_at',
  'artifact_request_json',
  'artifact_spec_json',
]);

const REQUIRED_ORIGINAL_COLUMNS = Object.freeze(SELF_BUILD_COLUMNS.slice(0, 26));
const ADDITIVE_PHASE_2_COLUMNS = new Set(SELF_BUILD_COLUMNS.slice(26));

const CANONICAL_INDEX_SQL = Object.freeze([
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_self_builds_legacy_build ON self_builds(legacy_build_id)',
  'CREATE INDEX IF NOT EXISTS idx_self_builds_project_created ON self_builds(project, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_self_builds_phase ON self_builds(phase)',
]);

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function selfBuildTableSql(tableName) {
  return `
    CREATE TABLE ${quoteIdentifier(tableName)} (
      build_id                    TEXT PRIMARY KEY,
      legacy_build_id             INTEGER NOT NULL UNIQUE,
      project                     TEXT NOT NULL,
      phase                       TEXT NOT NULL CHECK (phase IN (
        'requested', 'locked', 'pinned', 'worktree_created',
        'dependencies_ready', 'building', 'artifact_staging', 'verifying',
        'verified', 'cancelling', 'failed', 'cancelled',
        'cancellation_unconfirmed', 'interrupted'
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
      dependency_bootstrap_evidence TEXT,
      artifact_root               TEXT,
      artifact_manifest_json      TEXT,
      verification_report_json    TEXT,
      staged_at                   TEXT,
      verified_at                 TEXT,
      cancellation_requested_at   TEXT,
      cancellation_confirmed_at   TEXT,
      staging_attempt_id          TEXT,
      staging_lease_host_identity TEXT,
      staging_lease_process_pid   INTEGER,
      staging_lease_process_started_at TEXT,
      staging_lease_acquired_at   TEXT,
      artifact_request_json       TEXT,
      artifact_spec_json          TEXT
    )
  `;
}

function tableDefinition(db, tableName) {
  return db.prepare(`
    SELECT sql
      FROM sqlite_schema
     WHERE type = 'table' AND name = ?
  `).get(tableName)?.sql || null;
}

function tableColumns(db, tableName) {
  return db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all().map(row => row.name);
}

function createCanonicalIndexes(db) {
  for (const sql of CANONICAL_INDEX_SQL) db.exec(sql);
}

function injectFailure(injectFailureAt, step) {
  if (typeof injectFailureAt === 'function') injectFailureAt(step);
  if (injectFailureAt === step) throw new Error(`Injected self-build migration failure at ${step}.`);
}

function verifyMigrationState(db, oldCount) {
  const newCount = db.prepare('SELECT COUNT(*) AS count FROM self_builds_new').get().count;
  if (newCount !== oldCount) {
    throw new Error(`row-count mismatch (old=${oldCount}, new=${newCount})`);
  }

  for (const column of ['build_id', 'legacy_build_id']) {
    const duplicate = db.prepare(`
      SELECT ${quoteIdentifier(column)} AS value, COUNT(*) AS count
        FROM self_builds_new
       GROUP BY ${quoteIdentifier(column)}
      HAVING COUNT(*) > 1
       LIMIT 1
    `).get();
    if (duplicate) throw new Error(`${column} uniqueness verification failed for ${duplicate.value}`);
  }

  const legalPhases = SELF_BUILD_PHASE_VALUES.map(() => '?').join(', ');
  const illegal = db.prepare(`
    SELECT build_id, phase
      FROM self_builds_new
     WHERE phase NOT IN (${legalPhases})
     LIMIT 1
  `).get(...SELF_BUILD_PHASE_VALUES);
  if (illegal) throw new Error(`illegal phase ${illegal.phase} on build ${illegal.build_id}`);
}

function verifyDatabaseIntegrity(db) {
  const foreignKeyErrors = db.prepare('PRAGMA foreign_key_check').all();
  if (foreignKeyErrors.length > 0) {
    throw new Error(`foreign_key_check failed with ${foreignKeyErrors.length} violation(s)`);
  }
  const integrityRows = db.prepare('PRAGMA integrity_check').all();
  const failures = integrityRows
    .map(row => String(Object.values(row)[0] || ''))
    .filter(value => value.toLowerCase() !== 'ok');
  if (failures.length > 0) throw new Error(`integrity_check failed: ${failures.join('; ')}`);
}

export function selfBuildSchemaNeedsMigration(db) {
  const definition = tableDefinition(db, 'self_builds');
  if (!definition) return false;
  const columns = new Set(tableColumns(db, 'self_builds'));
  return SELF_BUILD_COLUMNS.some(column => !columns.has(column))
    || SELF_BUILD_PHASE_VALUES.some(phase => !definition.includes(`'${phase}'`));
}

export function ensureSelfBuildSchema(db, { injectFailureAt = null } = {}) {
  if (!db) throw new Error('A database is required to ensure the self-build schema.');

  if (!tableDefinition(db, 'self_builds')) {
    db.exec(selfBuildTableSql('self_builds'));
    createCanonicalIndexes(db);
    return { created: true, migrated: false, rowCount: 0 };
  }

  if (!selfBuildSchemaNeedsMigration(db)) {
    createCanonicalIndexes(db);
    return {
      created: false,
      migrated: false,
      rowCount: db.prepare('SELECT COUNT(*) AS count FROM self_builds').get().count,
    };
  }

  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(selfBuildTableSql('self_builds_new'));
    injectFailure(injectFailureAt, 'after_create');

    const oldColumns = new Set(tableColumns(db, 'self_builds'));
    const missingRequired = REQUIRED_ORIGINAL_COLUMNS.filter(column => !oldColumns.has(column));
    if (missingRequired.length > 0) {
      throw new Error(`original self_builds table is missing required column(s): ${missingRequired.join(', ')}`);
    }

    const existingIndexes = db.prepare(`
      SELECT name, sql
        FROM sqlite_schema
       WHERE type = 'index'
         AND tbl_name = 'self_builds'
         AND sql IS NOT NULL
       ORDER BY name
    `).all();
    const oldCount = db.prepare('SELECT COUNT(*) AS count FROM self_builds').get().count;
    const targetColumns = SELF_BUILD_COLUMNS.map(quoteIdentifier).join(', ');
    const sourceColumns = SELF_BUILD_COLUMNS.map(column => {
      if (oldColumns.has(column)) return quoteIdentifier(column);
      if (ADDITIVE_PHASE_2_COLUMNS.has(column)) return `NULL AS ${quoteIdentifier(column)}`;
      return quoteIdentifier(column);
    }).join(', ');
    db.exec(`
      INSERT INTO self_builds_new (${targetColumns})
      SELECT ${sourceColumns}
        FROM self_builds
    `);
    injectFailure(injectFailureAt, 'after_copy');

    verifyMigrationState(db, oldCount);
    injectFailure(injectFailureAt, 'after_copy_verification');

    for (const index of existingIndexes) db.exec(`DROP INDEX ${quoteIdentifier(index.name)}`);
    db.exec('DROP TABLE self_builds');
    db.exec('ALTER TABLE self_builds_new RENAME TO self_builds');
    injectFailure(injectFailureAt, 'after_swap');

    for (const index of existingIndexes) db.exec(index.sql);
    createCanonicalIndexes(db);
    injectFailure(injectFailureAt, 'after_indexes');

    verifyDatabaseIntegrity(db);
    injectFailure(injectFailureAt, 'after_integrity_checks');
    db.exec('COMMIT');
    return { created: false, migrated: true, rowCount: oldCount };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* retain the migration error */ }
    throw new Error(`Self-build schema migration failed; original table preserved: ${error?.message || error}`);
  }
}
