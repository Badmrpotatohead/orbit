/**
 * Durable local record of compute jobs (prompt #8622).
 *
 * One SQLite file, separate from Orbit's queue database. A row exists per
 * (job, role): `node` when this machine runs the job, `requester` when this
 * machine submitted it. The definition, its digest and the identity columns
 * are immutable (a trigger refuses any change), and status moves only along
 * the spec's transitions, the same table sivants-api migration
 * 155-compute-jobs.sql enforces for compute_jobs.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getDatabase } from '../db-driver.js';
import { orbitDir } from '../paths.js';

export const JOB_STATES = Object.freeze([
  'submitted', 'uploading', 'awaiting_approval', 'queued', 'starting', 'running', 'packaging', 'completed',
  'cancel_pending', 'cancelled', 'failed', 'denied', 'expired',
]);
export const TERMINAL_STATES = Object.freeze(new Set(['completed', 'cancelled', 'failed', 'denied', 'expired']));

/** Keep identical to compute_jobs_guard() in sivants-api migrations/155-compute-jobs.sql. */
export const TRANSITIONS = Object.freeze({
  submitted: ['uploading', 'failed', 'cancelled', 'expired'],
  uploading: ['awaiting_approval', 'failed', 'cancelled', 'expired'],
  awaiting_approval: ['queued', 'denied', 'failed', 'cancelled', 'expired'],
  queued: ['starting', 'denied', 'failed', 'cancelled', 'expired'],
  starting: ['running', 'failed', 'cancel_pending', 'expired'],
  running: ['packaging', 'failed', 'cancel_pending', 'expired'],
  packaging: ['completed', 'failed', 'cancel_pending'],
  cancel_pending: ['cancelled', 'failed'],
  completed: [],
  cancelled: [],
  failed: [],
  denied: [],
  expired: [],
});

export function isLegalTransition(from, to) {
  return from === to || (TRANSITIONS[from] || []).includes(to);
}

export function defaultJobStorePath() {
  return join(orbitDir, 'compute', 'jobs.sqlite');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS node_project_keys (root TEXT PRIMARY KEY, private_key TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS node_project_approvals (
  id TEXT PRIMARY KEY, requester TEXT NOT NULL, target TEXT NOT NULL, share TEXT NOT NULL,
  project_key TEXT NOT NULL, revision TEXT NOT NULL, label TEXT NOT NULL,
  UNIQUE(requester,target,share,project_key,revision)
);
CREATE TABLE IF NOT EXISTS compute_jobs (
  job_id             TEXT NOT NULL CHECK (length(job_id) BETWEEN 6 AND 64),
  role               TEXT NOT NULL CHECK (role IN ('node', 'requester')),
  requester_node_id  TEXT NOT NULL,
  target_node_id     TEXT NOT NULL,
  idempotency_key    TEXT NULL,
  definition         TEXT NOT NULL,
  definition_digest  TEXT NOT NULL CHECK (length(definition_digest) = 64),
  status             TEXT NOT NULL,
  error_code         TEXT NULL,
  error_message      TEXT NULL,
  approved_digest    TEXT NULL,
  approved_at        INTEGER NULL,
  gpu_index          INTEGER NULL,
  lease_expires_at   INTEGER NULL,
  upload_deadline_at INTEGER NULL,
  job_dir            TEXT NULL,
  artifacts_dir      TEXT NULL,
  artifact_manifest  TEXT NULL,
  gpu_seconds        REAL NOT NULL DEFAULT 0,
  progress           TEXT NULL,
  log_tail           TEXT NULL,
  fetched            TEXT NULL,
  submitted_at       INTEGER NOT NULL,
  started_at         INTEGER NULL,
  finished_at        INTEGER NULL,
  retain_until       INTEGER NULL,
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (job_id, role)
);
CREATE INDEX IF NOT EXISTS idx_compute_jobs_status ON compute_jobs (role, status, submitted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_jobs_idempotency ON compute_jobs (role, target_node_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS compute_jobs_immutable BEFORE UPDATE ON compute_jobs
WHEN NEW.job_id IS NOT OLD.job_id OR NEW.role IS NOT OLD.role
  OR NEW.requester_node_id IS NOT OLD.requester_node_id OR NEW.target_node_id IS NOT OLD.target_node_id
  OR NEW.definition IS NOT OLD.definition OR NEW.definition_digest IS NOT OLD.definition_digest
  OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.submitted_at IS NOT OLD.submitted_at
BEGIN
  SELECT RAISE(ABORT, 'compute job definition and identity are immutable');
END;
`;

const MUTABLE = new Set([
  'error_code', 'error_message', 'approved_digest', 'approved_at', 'gpu_index', 'lease_expires_at', 'upload_deadline_at',
  'job_dir', 'artifacts_dir', 'artifact_manifest', 'gpu_seconds', 'progress', 'log_tail', 'fetched', 'started_at',
  'finished_at', 'retain_until',
]);
const JSON_COLUMNS = new Set(['definition', 'artifact_manifest', 'progress', 'fetched']);

export class JobStateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JobStateError';
    this.code = 'illegal_transition';
  }
}

function decode(row) {
  if (!row) return null;
  const out = { ...row };
  for (const column of JSON_COLUMNS) {
    if (out[column] == null) continue;
    try { out[column] = JSON.parse(out[column]); } catch { out[column] = null; }
  }
  return out;
}

function encode(column, value) {
  if (value === undefined) return null;
  return JSON_COLUMNS.has(column) && value !== null ? JSON.stringify(value) : value;
}

export function openComputeJobStore({ path = defaultJobStorePath(), now = () => Date.now() } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = getDatabase(path, { queueHistory: false });
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);

  // #8623 — jobs from someone you share with carry the share they came under.
  // Insert-only: not in MUTABLE, so no update can move a job to another share.
  const columns = new Set(db.prepare('PRAGMA table_info(compute_jobs)').all().map(column => column.name));
  for (const [name, type] of [['grant_id', 'TEXT'], ['grant_revision', 'INTEGER'], ['requester_label', 'TEXT']]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE compute_jobs ADD COLUMN ${name} ${type} NULL`);
  }

  const getStmt = db.prepare('SELECT * FROM compute_jobs WHERE job_id = ? AND role = ?');
  const byKeyStmt = db.prepare('SELECT * FROM compute_jobs WHERE role = ? AND target_node_id = ? AND idempotency_key = ?');
  const insertStmt = db.prepare(`INSERT INTO compute_jobs (job_id, role, requester_node_id, target_node_id, idempotency_key,
    definition, definition_digest, status, upload_deadline_at, job_dir, submitted_at, updated_at,
    grant_id, grant_revision, requester_label)
    VALUES (@job_id, @role, @requester_node_id, @target_node_id, @idempotency_key, @definition, @definition_digest, @status,
      @upload_deadline_at, @job_dir, @submitted_at, @updated_at, @grant_id, @grant_revision, @requester_label)`);

  function get(jobId, role) {
    return decode(getStmt.get(String(jobId || ''), role));
  }

  function update(jobId, role, fields = {}, { from = null, to = null } = {}) {
    return db.transaction(() => {
      const row = getStmt.get(String(jobId || ''), role);
      if (!row) throw new JobStateError(`unknown ${role} job ${jobId}`);
      if (from && !(Array.isArray(from) ? from : [from]).includes(row.status)) {
        throw new JobStateError(`job ${jobId} is ${row.status}, not ${Array.isArray(from) ? from.join('/') : from}`);
      }
      const sets = [];
      const values = { job_id: row.job_id, role };
      if (to && to !== row.status) {
        if (!isLegalTransition(row.status, to)) throw new JobStateError(`illegal compute job transition ${row.status} -> ${to}`);
        sets.push('status = @status');
        values.status = to;
      }
      for (const [column, value] of Object.entries(fields)) {
        if (!MUTABLE.has(column)) throw new JobStateError(`column ${column} cannot be changed`);
        sets.push(`${column} = @${column}`);
        values[column] = encode(column, value);
      }
      sets.push('updated_at = @updated_at');
      values.updated_at = now();
      db.prepare(`UPDATE compute_jobs SET ${sets.join(', ')} WHERE job_id = @job_id AND role = @role`).run(values);
      return decode(getStmt.get(row.job_id, role));
    })();
  }

  return {
    db,
    projectSigningKey(root) {
      const select = db.prepare('SELECT private_key FROM node_project_keys WHERE root = ?');
      const existing = select.get(root);
      if (existing) return existing.private_key;
      const { privateKey } = generateKeyPairSync('ed25519');
      db.prepare('INSERT OR IGNORE INTO node_project_keys VALUES (?,?)')
        .run(root, privateKey.export({ format: 'pem', type: 'pkcs8' }));
      return select.get(root).private_key;
    },
    trustsProject(job) {
      const { projectKey, revision } = job.definition.params;
      return Boolean(db.prepare('SELECT 1 FROM node_project_approvals WHERE requester=? AND target=? AND share=? AND project_key=? AND revision=?')
        .get(job.requester_node_id, job.target_node_id, job.grant_id || '', projectKey, job.grant_id ? revision : '*'));
    },
    rememberProject(job) {
      const { label, projectKey, revision } = job.definition.params;
      db.prepare('INSERT OR IGNORE INTO node_project_approvals VALUES (?,?,?,?,?,?,?)')
        .run(randomUUID(), job.requester_node_id, job.target_node_id, job.grant_id || '', projectKey, job.grant_id ? revision : '*', label);
    },
    approvedProjects(target) {
      return db.prepare('SELECT id,label,requester,revision FROM node_project_approvals WHERE target=? ORDER BY label').all(target);
    },
    forgetProject(id) { return db.prepare('DELETE FROM node_project_approvals WHERE id=?').run(id).changes > 0; },
    get,
    getByIdempotencyKey(role, targetNodeId, key) {
      return decode(byKeyStmt.get(role, targetNodeId, key));
    },
    insert(row) {
      const t = now();
      insertStmt.run({
        job_id: row.job_id,
        role: row.role,
        requester_node_id: row.requester_node_id,
        target_node_id: row.target_node_id,
        idempotency_key: row.idempotency_key ?? null,
        definition: JSON.stringify(row.definition),
        definition_digest: row.definition_digest,
        status: row.status,
        upload_deadline_at: row.upload_deadline_at ?? null,
        job_dir: row.job_dir ?? null,
        submitted_at: row.submitted_at ?? t,
        updated_at: t,
        grant_id: row.grant_id ?? null,
        grant_revision: row.grant_revision ?? null,
        requester_label: row.requester_label ?? null,
      });
      return get(row.job_id, row.role);
    },
    /** Change fields and optionally the status (legal transitions only). */
    update,
    transition(jobId, role, to, fields = {}, { from = null } = {}) {
      return update(jobId, role, fields, { from, to });
    },
    list({ role, statuses = null, limit = 200 } = {}) {
      const rows = statuses
        ? db.prepare(`SELECT * FROM compute_jobs WHERE role = ? AND status IN (${statuses.map(() => '?').join(',')})
            ORDER BY submitted_at ASC, job_id ASC LIMIT ?`).all(role, ...statuses, limit)
        : db.prepare('SELECT * FROM compute_jobs WHERE role = ? ORDER BY submitted_at DESC LIMIT ?').all(role, limit);
      return rows.map(decode);
    },
    close() { db.close(); },
  };
}
