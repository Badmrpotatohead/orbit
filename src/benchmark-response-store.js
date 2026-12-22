// Durable, capped model-response archive for benchmark runs. Separate from
// disposable worktrees so scorer corrections never require provider egress.
import { createHash } from 'node:crypto';

export const BENCHMARK_STORED_RESPONSE_MAX_BYTES = 256 * 1024;
const _ensured = new WeakSet();

function parseJson(value, fallback) { try { return value == null ? fallback : JSON.parse(value); } catch { return fallback; } }
function truncateUtf8(buffer, limit) { let end = Math.min(buffer.length, limit); while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--; return buffer.subarray(0, end); }

export function ensureBenchmarkResponseTables(db) {
  if (_ensured.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS benchmark_run_responses (
    run_id INTEGER PRIMARY KEY REFERENCES benchmark_runs(id), content TEXT NOT NULL,
    byte_length INTEGER NOT NULL, sha256 TEXT NOT NULL, stored_bytes INTEGER NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS benchmark_run_rescores (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, run_id INTEGER NOT NULL REFERENCES benchmark_runs(id),
    scorer_id TEXT NOT NULL, verification_cmd TEXT NOT NULL, result TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX IF NOT EXISTS idx_benchmark_rescores_job ON benchmark_run_rescores(job_id, run_id, id);`);
  _ensured.add(db);
}

export function archiveBenchmarkRunResponse(db, runId, text, { maxBytes = BENCHMARK_STORED_RESPONSE_MAX_BYTES } = {}) {
  ensureBenchmarkResponseTables(db);
  const source = Buffer.from(String(text ?? ''), 'utf8');
  const stored = truncateUtf8(source, maxBytes);
  const record = { byteLength: source.length, sha256: createHash('sha256').update(source).digest('hex'), storedBytes: stored.length, truncated: stored.length !== source.length };
  db.prepare('INSERT OR REPLACE INTO benchmark_run_responses (run_id, content, byte_length, sha256, stored_bytes, truncated) VALUES (?, ?, ?, ?, ?, ?)')
    .run(runId, stored.toString('utf8'), record.byteLength, record.sha256, record.storedBytes, record.truncated ? 1 : 0);
  return record;
}

function rowToResponse(row, includeContent = false) {
  if (!row) return null;
  const reference = { available: true, byteLength: row.byte_length, sha256: row.sha256, storedBytes: row.stored_bytes, truncated: row.truncated === 1, rescorable: row.truncated !== 1 };
  return includeContent ? { ...reference, content: row.content } : reference;
}
export function getBenchmarkRunResponse(db, runId, { includeContent = false } = {}) { ensureBenchmarkResponseTables(db); return rowToResponse(db.prepare('SELECT * FROM benchmark_run_responses WHERE run_id = ?').get(runId), includeContent); }
export function listBenchmarkJobResponses(db, jobId, { includeContent = false } = {}) {
  ensureBenchmarkResponseTables(db);
  return db.prepare('SELECT r.id AS run_id, s.* FROM benchmark_runs r LEFT JOIN benchmark_run_responses s ON s.run_id = r.id WHERE r.job_id = ? ORDER BY r.config_label, r.sample_index').all(jobId)
    .map((row) => ({ runId: row.run_id, response: rowToResponse(row.byte_length == null ? null : row, includeContent) }));
}
export function recordBenchmarkRunRescore(db, { jobId, runId, scorerId, verificationCmd, result }) {
  ensureBenchmarkResponseTables(db);
  return Number(db.prepare('INSERT INTO benchmark_run_rescores (job_id, run_id, scorer_id, verification_cmd, result) VALUES (?, ?, ?, ?, ?)').run(jobId, runId, String(scorerId), String(verificationCmd), JSON.stringify(result)).lastInsertRowid);
}
export function listBenchmarkJobRescores(db, jobId) {
  ensureBenchmarkResponseTables(db);
  return db.prepare('SELECT * FROM benchmark_run_rescores WHERE job_id = ? ORDER BY id').all(jobId).map((row) => ({ id: row.id, jobId: row.job_id, runId: row.run_id, scorerId: row.scorer_id, verificationCmd: row.verification_cmd, result: parseJson(row.result, null), createdAt: row.created_at }));
}

// #8677 — each agentic run's own code change, kept after its disposable
// worktree is deleted. The executor already captures the diff against the
// run's base commit (untracked files and agent commits included, capped at
// diffMaxBytes); this keeps it per run so review never has to reach a worktree.
export const BENCHMARK_STORED_DIFF_MAX_BYTES = 512 * 1024;
const _diffEnsured = new WeakSet();
export function ensureBenchmarkRunDiffTable(db) {
  if (_diffEnsured.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS benchmark_run_diffs (
    run_id INTEGER PRIMARY KEY REFERENCES benchmark_runs(id), content TEXT NOT NULL,
    byte_length INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0,
    base_commit TEXT, sha256 TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  _diffEnsured.add(db);
}

/**
 * Store one run's diff. `capturedBytes` is the full size the executor measured
 * before its own cap; the stored text is capped again here on a UTF-8 boundary.
 */
export function archiveBenchmarkRunDiff(db, runId, diff, { baseCommit = null, capturedBytes = null, capturedTruncated = false,
  maxBytes = BENCHMARK_STORED_DIFF_MAX_BYTES } = {}) {
  ensureBenchmarkRunDiffTable(db);
  const source = Buffer.from(String(diff ?? ''), 'utf8');
  const stored = truncateUtf8(source, maxBytes);
  const byteLength = Math.max(source.length, Number(capturedBytes) || 0);
  const truncated = !!capturedTruncated || stored.length !== source.length || byteLength > stored.length;
  const record = { byteLength, storedBytes: stored.length, truncated, baseCommit: baseCommit || null,
    sha256: createHash('sha256').update(stored).digest('hex') };
  db.prepare('INSERT OR REPLACE INTO benchmark_run_diffs (run_id, content, byte_length, stored_bytes, truncated, base_commit, sha256) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(runId, stored.toString('utf8'), record.byteLength, record.storedBytes, record.truncated ? 1 : 0, record.baseCommit, record.sha256);
  return record;
}

export function getBenchmarkRunDiff(db, runId) {
  ensureBenchmarkRunDiffTable(db);
  const row = db.prepare('SELECT * FROM benchmark_run_diffs WHERE run_id = ?').get(runId);
  if (!row) return null;
  return { runId: row.run_id, content: row.content, byteLength: row.byte_length, storedBytes: row.stored_bytes,
    truncated: row.truncated === 1, baseCommit: row.base_commit, sha256: row.sha256 };
}
