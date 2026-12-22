import { existsSync } from 'node:fs';

import { getDatabase } from './db-driver.js';
import { mobileBuildsDb } from './paths.js';

export const DISPATCH_BUILD_PROVENANCE = 'dispatch';
export const LEGACY_MOBILE_BUILD_PROVENANCE = 'legacy-mobile';

const LEGACY_PROJECTION_FIELDS = Object.freeze([
  'project',
  'target',
  'started_at',
  'ended_at',
  'exit_code',
  'artifact_path',
  'duration_ms',
  'error_message',
  'version',
  'build_number',
  'upload_outcome',
  'upload_message',
  'source_commit',
  'protected_branch',
]);

function projectedStatus(row) {
  return row.exit_code !== null && row.exit_code !== undefined && Number(row.exit_code) === 0
    ? 'succeeded'
    : 'failed';
}

function projectedPlatform(target) {
  return String(target || '').startsWith('ios') ? 'ios' : 'android';
}

function projectedKind(target) {
  if (String(target || '').startsWith('ios')) return 'ipa';
  return target === 'android-release-aab' ? 'aab' : 'apk';
}

function projectionValues(row) {
  const artifactPath = row.artifact_path ?? null;
  return {
    project: row.project_slug,
    version: row.version ?? null,
    build_number: row.build_number ?? null,
    platform: projectedPlatform(row.target),
    target: row.target,
    kind: projectedKind(row.target),
    node: 'local',
    source_node_id: 'local',
    started_at: row.started_at ?? null,
    finished_at: row.ended_at ?? null,
    ended_at: row.ended_at ?? null,
    status: projectedStatus(row),
    exit_code: row.exit_code ?? null,
    artifact_path: artifactPath,
    artifact_manifest: JSON.stringify(artifactPath ? [{ path: artifactPath }] : []),
    duration_ms: row.duration_ms ?? null,
    error_message: row.error_message ?? null,
    verify_result: 'not-run',
    upload_outcome: row.upload_outcome ?? null,
    upload_message: row.upload_message ?? null,
    source_commit: row.source_commit ?? null,
    protected_branch: row.protected_branch ?? null,
    provenance: LEGACY_MOBILE_BUILD_PROVENANCE,
    legacy_build_id: Number(row.id),
  };
}

function validateProjection(dispatchDb, legacyRows) {
  const readProjected = dispatchDb.prepare(`
    SELECT *
      FROM builds
     WHERE provenance = ?
       AND legacy_build_id = ?
  `);

  for (const legacyRow of legacyRows) {
    const expected = projectionValues(legacyRow);
    const actual = readProjected.get(LEGACY_MOBILE_BUILD_PROVENANCE, Number(legacyRow.id));
    if (!actual) throw new Error(`Legacy mobile build projection is missing source row ${legacyRow.id}.`);
    for (const field of LEGACY_PROJECTION_FIELDS) {
      if (actual[field] !== expected[field]) {
        throw new Error(`Legacy mobile build projection mismatch for source row ${legacyRow.id}, field ${field}.`);
      }
    }
    if (actual.provenance !== LEGACY_MOBILE_BUILD_PROVENANCE || actual.legacy_build_id !== Number(legacyRow.id)) {
      throw new Error(`Legacy mobile build projection provenance mismatch for source row ${legacyRow.id}.`);
    }
  }
}

/**
 * Copy the complete legacy mobile_builds history into Dispatch's builds table.
 * The partial unique index on legacy_build_id is the database-level fence;
 * ON CONFLICT updates an in-progress legacy row if a later startup sees it
 * completed, while repeated runs keep the same Dispatch projection identity.
 */
export function backfillLegacyMobileBuildHistory(dispatchDb, {
  legacyDb = null,
  legacyDbPath = mobileBuildsDb,
} = {}) {
  if (!dispatchDb) throw new TypeError('dispatchDb is required');
  if (!legacyDb && !existsSync(legacyDbPath)) {
    return { sourceRows: 0, projectedRows: 0, inserted: 0, updated: 0, skipped: 'legacy database absent' };
  }

  const sourceDb = legacyDb || getDatabase(legacyDbPath, { readonly: true, fileMustExist: true });
  const closeSourceDb = !legacyDb;
  try {
    const hasSourceTable = sourceDb.prepare(`
      SELECT 1 AS present
        FROM sqlite_master
       WHERE type = 'table'
         AND name = 'mobile_builds'
    `).get();
    if (!hasSourceTable) {
      return { sourceRows: 0, projectedRows: 0, inserted: 0, updated: 0, skipped: 'legacy table absent' };
    }

    const legacyRows = sourceDb.prepare('SELECT * FROM mobile_builds ORDER BY id').all();
    const before = Number(dispatchDb.prepare(`
      SELECT COUNT(*) AS count FROM builds WHERE provenance = ?
    `).get(LEGACY_MOBILE_BUILD_PROVENANCE)?.count || 0);
    const upsert = dispatchDb.prepare(`
      INSERT INTO builds (
        project, version, build_number, platform, target, kind, node, source_node_id,
        started_at, finished_at, ended_at, status, exit_code, artifact_path,
        artifact_manifest, duration_ms, error_message, verify_result, upload_outcome,
        upload_message, source_commit, protected_branch, provenance, legacy_build_id
      ) VALUES (
        @project, @version, @build_number, @platform, @target, @kind, @node, @source_node_id,
        @started_at, @finished_at, @ended_at, @status, @exit_code, @artifact_path,
        @artifact_manifest, @duration_ms, @error_message, @verify_result, @upload_outcome,
        @upload_message, @source_commit, @protected_branch, @provenance, @legacy_build_id
      )
      ON CONFLICT DO UPDATE SET
        project = excluded.project,
        version = excluded.version,
        build_number = excluded.build_number,
        platform = excluded.platform,
        target = excluded.target,
        kind = excluded.kind,
        node = excluded.node,
        source_node_id = excluded.source_node_id,
        started_at = excluded.started_at,
        finished_at = excluded.finished_at,
        ended_at = excluded.ended_at,
        status = excluded.status,
        exit_code = excluded.exit_code,
        artifact_path = excluded.artifact_path,
        artifact_manifest = excluded.artifact_manifest,
        duration_ms = excluded.duration_ms,
        error_message = excluded.error_message,
        verify_result = excluded.verify_result,
        upload_outcome = excluded.upload_outcome,
        upload_message = excluded.upload_message,
        source_commit = excluded.source_commit,
        protected_branch = excluded.protected_branch
    `);
    dispatchDb.transaction((rows) => {
      for (const row of rows) upsert.run(projectionValues(row));
    }).immediate(legacyRows);
    validateProjection(dispatchDb, legacyRows);

    const projectedRows = Number(dispatchDb.prepare(`
      SELECT COUNT(*) AS count FROM builds WHERE provenance = ?
    `).get(LEGACY_MOBILE_BUILD_PROVENANCE)?.count || 0);
    const inserted = Math.max(0, projectedRows - before);
    return {
      sourceRows: legacyRows.length,
      projectedRows,
      inserted,
      updated: legacyRows.length - inserted,
      skipped: null,
    };
  } finally {
    if (closeSourceDb) sourceDb.close();
  }
}
