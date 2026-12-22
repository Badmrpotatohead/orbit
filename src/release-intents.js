import { randomUUID } from 'node:crypto';

export const RELEASE_INTENT_LEASE_MS = 2 * 60 * 1000;
export const RELEASE_INTENT_STATES = Object.freeze([
  'pending', 'claimed', 'preparing', 'running', 'artifact_verified', 'succeeded', 'failed', 'cancelled', 'offline', 'unresolved', 'group_failed',
]);
const initializedReleaseIntentDbs = new WeakSet();

function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

function assertTag(tag) {
  const value = String(tag || '').trim();
  if (!/^v\d+\.\d+\.\d+$/.test(value) && !/^snapshot:[a-f0-9]{64}$/.test(value)) throw new Error('Release intent identity must be vX.Y.Z or a private snapshot digest.');
  return value;
}

function assertState(state) {
  const value = String(state || '').trim().toLowerCase();
  if (!RELEASE_INTENT_STATES.includes(value)) throw new Error(`Invalid release intent state: ${value || '[empty]'}.`);
  return value;
}

export function redactReleaseIntentText(value, maxLength = 16_000) {
  return String(value || '')
    .replace(/(bearer|token|api[_-]?key|authorization|password|secret|credential)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://[redacted]@')
    .replace(/\b(?:gh[opsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted-token]')
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-token]')
    .slice(-Math.max(256, Number(maxLength) || 16_000));
}

export function ensureReleaseIntentSchema(db) {
  if (!db) throw new Error('A database is required for release intents.');
  if (initializedReleaseIntentDbs.has(db)) return { ok: true };
  db.exec(`
    CREATE TABLE IF NOT EXISTS release_intents (
      id                 TEXT PRIMARY KEY,
      project            TEXT NOT NULL,
      tag                TEXT NOT NULL,
      target             TEXT NOT NULL,
      platform           TEXT NOT NULL,
      assigned_node_id   TEXT NOT NULL,
      source_node_id     TEXT,
      group_id           TEXT,
      state              TEXT NOT NULL DEFAULT 'pending',
      owner_node_id      TEXT,
      lease_token        TEXT,
      lease_expires_at   TEXT,
      build_id           TEXT,
      error_text         TEXT,
      log_tail           TEXT,
      created_at         TEXT NOT NULL,
      claimed_at         TEXT,
      started_at         TEXT,
      finished_at        TEXT,
      updated_at         TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_release_intents_target
      ON release_intents(project, tag, target);
    CREATE INDEX IF NOT EXISTS idx_release_intents_claim
      ON release_intents(assigned_node_id, state, lease_expires_at, created_at);
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(release_intents)').all().map(row => row.name));
  if (!columns.has('group_id')) db.exec('ALTER TABLE release_intents ADD COLUMN group_id TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_release_intents_group ON release_intents(group_id, target)');
  initializedReleaseIntentDbs.add(db);
  return { ok: true };
}

export function recoverOwnedReleaseIntentsOnStartup(db) {
  ensureReleaseIntentSchema(db);
  const result = db.prepare(`
    UPDATE release_intents
       SET state = 'pending', owner_node_id = NULL, lease_token = NULL,
           lease_expires_at = NULL, claimed_at = NULL, started_at = NULL,
           error_text = NULL, updated_at = ?
     WHERE state IN ('claimed', 'preparing', 'running')
       AND owner_node_id = assigned_node_id
       AND lease_token IS NOT NULL
  `).run(nowIso());
  return { recovered: result.changes };
}

export function createReleaseIntent(db, {
  id = randomUUID(), project, tag, target, platform, assignedNodeId, sourceNodeId = null, groupId = null,
} = {}) {
  ensureReleaseIntentSchema(db);
  const timestamp = nowIso();
  const row = {
    id: String(id || '').trim(),
    project: String(project || '').trim(),
    tag: assertTag(tag),
    target: String(target || '').trim(),
    platform: String(platform || '').trim(),
    assigned_node_id: String(assignedNodeId || '').trim(),
    source_node_id: String(sourceNodeId || '').trim() || null,
    group_id: String(groupId || '').trim() || null,
  };
  if (!row.id || !row.project || !row.target || !row.platform || !row.assigned_node_id) {
    throw new Error('Release intent identity, project, target, platform, and assigned node are required.');
  }
  db.prepare(`
    INSERT INTO release_intents
      (id, project, tag, target, platform, assigned_node_id, source_node_id, group_id, state, created_at, updated_at)
    VALUES
      (@id, @project, @tag, @target, @platform, @assigned_node_id, @source_node_id, @group_id, 'pending', @created_at, @updated_at)
    ON CONFLICT(project, tag, target) DO UPDATE SET
      assigned_node_id = excluded.assigned_node_id,
      source_node_id = excluded.source_node_id,
      group_id = excluded.group_id,
      state = 'pending',
      owner_node_id = NULL,
      lease_token = NULL,
      lease_expires_at = NULL,
      build_id = NULL,
      error_text = NULL,
      log_tail = NULL,
      claimed_at = NULL,
      started_at = NULL,
      finished_at = NULL,
      updated_at = excluded.updated_at
    WHERE release_intents.state IN ('succeeded', 'failed', 'cancelled', 'offline', 'unresolved', 'group_failed')
  `).run({ ...row, created_at: timestamp, updated_at: timestamp });
  return db.prepare('SELECT * FROM release_intents WHERE project = ? AND tag = ? AND target = ?')
    .get(row.project, row.tag, row.target);
}

export function importReleaseIntent(db, intent = {}) {
  return createReleaseIntent(db, {
    id: intent.id,
    project: intent.project,
    tag: intent.tag,
    target: intent.target,
    platform: intent.platform,
    assignedNodeId: intent.assigned_node_id || intent.assignedNodeId,
    sourceNodeId: intent.source_node_id || intent.sourceNodeId,
    groupId: intent.group_id || intent.groupId,
  });
}

export function claimReleaseIntent(db, {
  id, nodeId, leaseMs = RELEASE_INTENT_LEASE_MS, now = Date.now(), leaseToken = randomUUID(),
} = {}) {
  ensureReleaseIntentSchema(db);
  const timestamp = nowIso(now);
  const expiresAt = nowIso(now + Math.max(10_000, Number(leaseMs) || RELEASE_INTENT_LEASE_MS));
  const claim = () => {
    const result = db.prepare(`
      UPDATE release_intents
         SET state = 'claimed', owner_node_id = ?, lease_token = ?, lease_expires_at = ?,
             claimed_at = COALESCE(claimed_at, ?), updated_at = ?
       WHERE id = ?
         AND assigned_node_id = ?
         AND (
           state = 'pending'
           OR (state IN ('claimed', 'preparing') AND lease_expires_at < ?)
         )
    `).run(String(nodeId || '').trim(), leaseToken, expiresAt, timestamp, timestamp, String(id || '').trim(), String(nodeId || '').trim(), timestamp);
    return result.changes === 1
      ? { ok: true, leaseToken, intent: db.prepare('SELECT * FROM release_intents WHERE id = ?').get(String(id || '').trim()) }
      : { ok: false, reason: 'already_claimed', intent: db.prepare('SELECT * FROM release_intents WHERE id = ?').get(String(id || '').trim()) || null };
  };
  return typeof db.transaction === 'function' ? db.transaction(claim)() : claim();
}

export function updateReleaseIntent(db, id, patch = {}, { leaseToken = null } = {}) {
  ensureReleaseIntentSchema(db);
  const assignments = [];
  const params = { id: String(id || '').trim(), updated_at: nowIso() };
  if (patch.state !== undefined) { params.state = assertState(patch.state); assignments.push('state = @state'); }
  for (const [input, column] of [
    ['buildId', 'build_id'], ['ownerNodeId', 'owner_node_id'], ['leaseExpiresAt', 'lease_expires_at'],
    ['errorText', 'error_text'], ['logTail', 'log_tail'],
  ]) {
    if (patch[input] === undefined) continue;
    if (input === 'buildId' && typeof patch[input] === 'number' && !Number.isSafeInteger(patch[input])) {
      throw new Error('A build identity must be an exact opaque string, not an unsafe number.');
    }
    // better-sqlite3 binds JS numbers as REAL. SQLite's REAL -> TEXT
    // conversion keeps only 15 significant digits (including safe JS integers).
    // IDs must be bound as text before they reach this TEXT-affinity column.
    params[column] = ['error_text', 'log_tail'].includes(column) ? redactReleaseIntentText(patch[input])
      : (patch[input] == null ? null : String(patch[input]).trim() || null);
    assignments.push(`${column} = @${column}`);
  }
  if (['preparing', 'running'].includes(params.state)) assignments.push('started_at = COALESCE(started_at, @updated_at)');
  if (['succeeded', 'failed', 'cancelled', 'offline', 'unresolved', 'group_failed'].includes(params.state)) {
    assignments.push('finished_at = COALESCE(finished_at, @updated_at)');
    assignments.push('lease_expires_at = NULL');
  }
  assignments.push('updated_at = @updated_at');
  const leaseClause = leaseToken ? ' AND lease_token = @lease_token' : '';
  if (leaseToken) params.lease_token = String(leaseToken);
  const result = db.prepare(`UPDATE release_intents SET ${assignments.join(', ')} WHERE id = @id${leaseClause}`).run(params);
  return { ok: result.changes === 1, intent: db.prepare('SELECT * FROM release_intents WHERE id = ?').get(params.id) || null };
}

export function getReleaseIntent(db, id) {
  ensureReleaseIntentSchema(db);
  return db.prepare('SELECT * FROM release_intents WHERE id = ?').get(String(id || '').trim()) || null;
}

// Recover a damaged link only from an exact durable command receipt, never by
// expanding an exponent or matching an approximate number. The build table's
// integer primary key and execution receipt remain authoritative. Ambiguous or
// absent receipts leave the old record untouched and history remains readable.
export function recordedReleaseIntentBuildId(db, intent) {
  const candidates = new Set();
  for (const line of String(intent?.log_tail || '').split(/\r?\n/)) {
    if (!line.startsWith('[typed-audit] ')) continue;
    let audit;
    try { audit = JSON.parse(line.slice('[typed-audit] '.length)); } catch { continue; }
    if (audit.project !== intent.project || audit.decision !== 'terminal' || !audit.executionId || !audit.requestKey) continue;
    const rows = db.prepare(`SELECT CAST(id AS TEXT) AS id FROM builds
      WHERE project = ? AND target = ? AND version = ? AND execution_id = ? AND request_key = ?`)
      .all(intent.project, intent.target, String(intent.tag || '').replace(/^v/, ''), audit.executionId, audit.requestKey);
    for (const row of rows) candidates.add(row.id);
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

export function listReleaseIntents(db, { project = null, tag = null, limit = 100 } = {}) {
  ensureReleaseIntentSchema(db);
  const clauses = [];
  const params = [];
  if (project) { clauses.push('project = ?'); params.push(String(project)); }
  if (tag) { clauses.push('tag = ?'); params.push(assertTag(tag)); }
  params.push(Math.max(1, Math.min(Number(limit) || 100, 500)));
  return db.prepare(`SELECT * FROM release_intents${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`).all(...params);
}
