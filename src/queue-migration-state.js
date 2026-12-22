// The existing pre-migration manifest owns recovery. Its successful receipt,
// paired with SQLite's durable user_version in BOTH stores, proves that the
// one-time initialization migrations have run. Unknown state takes the guarded
// migration path; a file/version/config guess must never skip a migration.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getDatabase } from './db-driver.js';
import { legacyReferenceDeltaOutcomeLedgers } from './reference-delta-outcome-store.js';

// Bump for every schema or one-time data migration in initializeQueue or its
// callees. The migration-contract regression test fences unversioned changes.
// 2: #8013 made ensureCompletionRegistrationSchema create the
//    completion_projection_* tables and indexes during initialization.
// 3: #8281 adds plugin external-reference indexes to hot and retained prompts.
export const QUEUE_INITIALIZATION_VERSION = 3;

export function queueSchemaReceipt(database) {
  return database.prepare("SELECT type, name, sql FROM main.sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all().map(({ type, name, sql }) => ({ type, name,
      hash: createHash('sha256').update(sql).digest('hex') }));
}

function includesSchema(actual, required) {
  if (!Array.isArray(required) || !required.length) return false;
  const entries = new Map(actual.map(entry => [`${entry.type}:${entry.name}`, entry.hash]));
  return required.every(entry => entries.get(`${entry.type}:${entry.name}`) === entry.hash);
}

export function probeQueueMigrationState({ orbitDir, snapshots, openDatabase = getDatabase }) {
  // Never fall back to an older success after a newer unknown/deferred attempt.
  // The list is newest-first; the newest migration must certify itself.
  const latest = snapshots.find(item => item.kind === 'pre-migration');
  const receipt = latest?.complete && latest.manifest?.migration?.state === 'migration_succeeded'
    && latest.manifest.migration.initialization?.version === QUEUE_INITIALIZATION_VERSION
    ? latest.manifest.migration.initialization : null;
  const handles = [];
  try {
    let reason = receipt ? null : 'unknown-migration-state';
    for (const file of ['queue.db', 'queue-history.db']) {
      const database = openDatabase(join(orbitDir, file), { readonly: true, fileMustExist: true, queueHistory: false });
      handles.push(database);
      const version = database.pragma('user_version', { simple: true });
      if (version > QUEUE_INITIALIZATION_VERSION) throw new Error(`Queue migration version ${version} is newer than this runtime (${QUEUE_INITIALIZATION_VERSION}); restore with a compatible runtime`);
      if (!receipt || version !== QUEUE_INITIALIZATION_VERSION || !includesSchema(queueSchemaReceipt(database), receipt[file])) {
        reason ||= `${file}:migration-state-changed`;
      }
    }
    const config = JSON.parse(readFileSync(join(orbitDir, 'config.json'), 'utf8'));
    if (Object.values(legacyReferenceDeltaOutcomeLedgers(config)).some(ledger => Object.keys(ledger).length)) {
      reason = 'legacy-config-ledger';
    }
    if (reason) return { required: true, reason };
    return { required: false, reason: 'current' };
  } catch (error) {
    if (/newer than this runtime/.test(error.message)) throw error;
    return { required: true, reason: `unreadable-migration-state:${error.code || error.message}` };
  } finally {
    for (const database of handles) database.close();
  }
}

export function recordQueueMigrationState(database) {
  const history = getDatabase(join(dirname(database.name), 'queue-history.db'), { queueHistory: false, fileMustExist: true });
  try {
    // An interruption between these stamps and the manifest leaves the existing
    // unresolved snapshot guard in force. Never publish a receipt before both.
    history.pragma(`user_version = ${QUEUE_INITIALIZATION_VERSION}`);
    database.pragma(`user_version = ${QUEUE_INITIALIZATION_VERSION}`);
    return { version: QUEUE_INITIALIZATION_VERSION,
      'queue.db': queueSchemaReceipt(database),
      'queue-history.db': queueSchemaReceipt(history) };
  } finally { history.close(); }
}
