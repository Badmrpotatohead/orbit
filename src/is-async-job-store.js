import crypto from 'node:crypto';

const VALID_STATES = new Set(['queued', 'running', 'succeeded', 'failed']);

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function serializedError(error) {
  return {
    message: String(error?.message || error || 'Async job failed.'),
    code: error?.code ? String(error.code) : null,
  };
}

function publicJob(row) {
  if (!row) return null;
  return {
    jobId: row.job_id,
    tool: row.tool_name,
    status: row.status,
    submittedAt: row.submitted_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    idempotencyKey: row.idempotency_key,
    result: parseJson(row.result_json),
    error: parseJson(row.error_json),
  };
}

export class IsAsyncJobStore {
  constructor({
    db,
    executors = {},
    now = () => new Date().toISOString(),
    idFactory = () => crypto.randomUUID(),
    schedule = setImmediate,
    logger = console,
  } = {}) {
    if (!db?.prepare || !db?.exec) throw new TypeError('A SQLite database handle is required.');
    this.db = db;
    this.executors = { ...executors };
    this.now = now;
    this.idFactory = idFactory;
    this.schedule = schedule;
    this.logger = logger;
    this.active = new Set();
    this._initialize();
  }

  _initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS is_async_jobs (
        job_id          TEXT PRIMARY KEY,
        tool_name       TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_json    TEXT NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
        submitted_at    TEXT NOT NULL,
        started_at      TEXT,
        completed_at    TEXT,
        result_json     TEXT,
        error_json      TEXT,
        UNIQUE (tool_name, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_is_async_jobs_tool_submitted
        ON is_async_jobs(tool_name, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_is_async_jobs_status
        ON is_async_jobs(status);
    `);

    const interrupted = JSON.stringify({
      code: 'IS_JOB_INTERRUPTED',
      message: 'Orbit restarted while the provider call was running; the outcome is unknown and the call was not replayed.',
    });
    this.db.prepare(`
      UPDATE is_async_jobs
         SET status = 'failed', completed_at = ?, error_json = ?, result_json = NULL
       WHERE status = 'running'
    `).run(this.now(), interrupted);
  }

  submit({ tool, idempotencyKey, request = {} } = {}) {
    const normalizedTool = String(tool || '').trim();
    const normalizedKey = String(idempotencyKey || '').trim();
    if (!normalizedTool) throw new TypeError('tool is required');
    if (!normalizedKey) throw new TypeError('idempotencyKey is required');
    if (normalizedKey.length > 240) throw new TypeError('idempotencyKey must be at most 240 characters');

    const submit = this.db.transaction(() => {
      const existing = this.db.prepare(`
        SELECT * FROM is_async_jobs WHERE tool_name = ? AND idempotency_key = ?
      `).get(normalizedTool, normalizedKey);
      if (existing) return { job: publicJob(existing), reused: true };

      const jobId = this.idFactory();
      const submittedAt = this.now();
      this.db.prepare(`
        INSERT INTO is_async_jobs
          (job_id, tool_name, idempotency_key, request_json, status, submitted_at)
        VALUES (?, ?, ?, ?, 'queued', ?)
      `).run(jobId, normalizedTool, normalizedKey, JSON.stringify(request ?? {}), submittedAt);
      return { job: this.get(jobId), reused: false };
    });

    const submitted = submit();
    if (!submitted.reused) this._schedule(submitted.job.jobId);
    return submitted;
  }

  _schedule(jobId) {
    this.schedule(() => {
      this._run(jobId).catch(error => {
        this.logger?.error?.(`[is-async-jobs] ${jobId} runner failed: ${error.message}`);
      });
    });
  }

  async _run(jobId) {
    if (this.active.has(jobId)) return;
    const row = this.db.prepare('SELECT * FROM is_async_jobs WHERE job_id = ?').get(jobId);
    if (!row || row.status !== 'queued') return;
    const executor = this.executors[row.tool_name];
    if (typeof executor !== 'function') {
      this.db.prepare(`
        UPDATE is_async_jobs
           SET status = 'failed', completed_at = ?, error_json = ?
         WHERE job_id = ? AND status = 'queued'
      `).run(this.now(), JSON.stringify({
        code: 'IS_JOB_EXECUTOR_MISSING',
        message: `No executor is registered for ${row.tool_name}.`,
      }), jobId);
      return;
    }

    const claimed = this.db.prepare(`
      UPDATE is_async_jobs
         SET status = 'running', started_at = ?
       WHERE job_id = ? AND status = 'queued'
    `).run(this.now(), jobId);
    if (!claimed.changes) return;

    this.active.add(jobId);
    try {
      const result = await executor(parseJson(row.request_json, {}), {
        jobId,
        idempotencyKey: row.idempotency_key,
      });
      this.db.prepare(`
        UPDATE is_async_jobs
           SET status = 'succeeded', completed_at = ?, result_json = ?, error_json = NULL
         WHERE job_id = ? AND status = 'running'
      `).run(this.now(), JSON.stringify(result ?? null), jobId);
    } catch (error) {
      this.db.prepare(`
        UPDATE is_async_jobs
           SET status = 'failed', completed_at = ?, result_json = NULL, error_json = ?
         WHERE job_id = ? AND status = 'running'
      `).run(this.now(), JSON.stringify(serializedError(error)), jobId);
    } finally {
      this.active.delete(jobId);
    }
  }

  resumeQueued() {
    const rows = this.db.prepare(`
      SELECT job_id FROM is_async_jobs WHERE status = 'queued' ORDER BY submitted_at ASC
    `).all();
    for (const row of rows) this._schedule(row.job_id);
  }

  get(jobId) {
    return publicJob(this.db.prepare('SELECT * FROM is_async_jobs WHERE job_id = ?').get(String(jobId || '')));
  }

  list({ tool, limit = 50 } = {}) {
    const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = tool
      ? this.db.prepare(`
          SELECT * FROM is_async_jobs
           WHERE tool_name = ?
           ORDER BY submitted_at DESC, job_id DESC
           LIMIT ?
        `).all(tool, boundedLimit)
      : this.db.prepare(`
          SELECT * FROM is_async_jobs
           ORDER BY submitted_at DESC, job_id DESC
           LIMIT ?
        `).all(boundedLimit);
    return rows.filter(row => VALID_STATES.has(row.status)).map(publicJob);
  }
}
