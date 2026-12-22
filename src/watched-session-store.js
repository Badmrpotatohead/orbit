// #8613 — Watch mode 1: sessions Orbit did not run.
//
// A watched session is a summary of one Claude Code or Codex session whose
// working folder is a registered project (or a worktree of it), read from the
// harness's own local transcript. It lives in the queue database beside
// git_import_entries and is linked to the project by slug. It is never a
// queue row, never an Orbit prompt completion and never earned work.
//
// Only a summary is stored: the user prompts (each clipped, at most
// WATCHED_SESSION_MAX_PROMPTS of them), the final assistant message (clipped),
// touched file paths (capped), times, harness, model and the session id. Every
// text field arrives already passed through scrubWatchedSessionText
// (src/session-watch.js); this module re-checks that marker and refuses rows
// that did not go through it.

export const WATCHED_SESSION_RECORD_TYPE = 'watched-session';
export const WATCHED_SESSION_HARNESSES = Object.freeze(['claude-code', 'codex']);
export const WATCHED_SESSION_MAX_PROMPTS = 40;
export const WATCHED_SESSION_PROMPT_CHARS = 800;
export const WATCHED_SESSION_SUMMARY_CHARS = 1_500;
export const WATCHED_SESSION_MAX_FILES = 100;
export const WATCHED_SESSION_SCRUB_MARKER = 'secret-scan-v1';

function requiredText(value, field) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${field} is required.`);
  return normalized;
}

function nullableText(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function clipText(value, max) {
  if (value == null) return null;
  const text = String(value);
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/**
 * Install the watched-session record kind and the per-transcript scan cursor.
 * The cursor lets a rescan skip transcripts whose size and mtime are unchanged.
 */
export function ensureWatchedSessionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watched_sessions (
      project TEXT NOT NULL CHECK (length(trim(project)) > 0),
      record_type TEXT NOT NULL DEFAULT 'watched-session'
        CHECK (record_type = 'watched-session'),
      harness TEXT NOT NULL CHECK (harness IN ('claude-code', 'codex')),
      session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
      started_at TEXT,
      ended_at TEXT,
      model TEXT,
      models_json TEXT NOT NULL DEFAULT '[]',
      entrypoint TEXT,
      cwd TEXT,
      title TEXT,
      prompts_json TEXT NOT NULL DEFAULT '[]',
      prompt_count INTEGER NOT NULL DEFAULT 0,
      final_summary TEXT,
      files_json TEXT NOT NULL DEFAULT '[]',
      files_total INTEGER NOT NULL DEFAULT 0,
      secrets_redacted INTEGER NOT NULL DEFAULT 0,
      scrubbed_by TEXT NOT NULL CHECK (scrubbed_by = 'secret-scan-v1'),
      source_file TEXT,
      scan_run_id TEXT,
      recorded_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      queue_row_id INTEGER DEFAULT NULL CHECK (queue_row_id IS NULL),
      earned_by_orbit_prompt INTEGER NOT NULL DEFAULT 0 CHECK (earned_by_orbit_prompt = 0),
      PRIMARY KEY (project, record_type, harness, session_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_watched_sessions_project_time
      ON watched_sessions(project, started_at);
    CREATE TABLE IF NOT EXISTS watched_session_sources (
      source_key TEXT PRIMARY KEY,
      harness TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      project TEXT,
      session_id TEXT,
      scanned_at TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
}

function jsonArray(value, { max = Infinity, itemMax = Infinity } = {}) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => clipText(String(item ?? ''), itemMax))
    .filter((item) => item && item.trim())
    .slice(0, max);
}

/**
 * Insert or refresh one session summary. Persistence only: callers parse and
 * scrub; this refuses a row whose text was not scrubbed and clips every field
 * so a transcript can never be copied in whole.
 */
export function upsertWatchedSession(db, input = {}) {
  ensureWatchedSessionSchema(db);
  if (input.scrubbedBy !== WATCHED_SESSION_SCRUB_MARKER) {
    throw new Error('watched session text must pass the secret scan before it is stored.');
  }
  const project = requiredText(input.project, 'project').toLowerCase();
  const harness = requiredText(input.harness, 'harness');
  if (!WATCHED_SESSION_HARNESSES.includes(harness)) {
    throw new Error(`harness must be one of: ${WATCHED_SESSION_HARNESSES.join(', ')}.`);
  }
  const sessionId = requiredText(input.sessionId, 'sessionId');
  const prompts = jsonArray(input.prompts, { max: WATCHED_SESSION_MAX_PROMPTS, itemMax: WATCHED_SESSION_PROMPT_CHARS });
  const files = [...new Set(jsonArray(input.files, { itemMax: 400 }))].slice(0, WATCHED_SESSION_MAX_FILES);
  const models = [...new Set(jsonArray(input.models, { max: 10, itemMax: 80 }))];
  const now = input.now || new Date().toISOString();
  db.prepare(`
    INSERT INTO watched_sessions (
      project, record_type, harness, session_id, started_at, ended_at, model, models_json,
      entrypoint, cwd, title, prompts_json, prompt_count, final_summary, files_json, files_total,
      secrets_redacted, scrubbed_by, source_file, scan_run_id, recorded_at, updated_at,
      queue_row_id, earned_by_orbit_prompt
    ) VALUES (?, 'watched-session', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
    ON CONFLICT(project, record_type, harness, session_id) DO UPDATE SET
      started_at = excluded.started_at,
      ended_at = excluded.ended_at,
      model = excluded.model,
      models_json = excluded.models_json,
      entrypoint = excluded.entrypoint,
      cwd = excluded.cwd,
      title = excluded.title,
      prompts_json = excluded.prompts_json,
      prompt_count = excluded.prompt_count,
      final_summary = excluded.final_summary,
      files_json = excluded.files_json,
      files_total = excluded.files_total,
      secrets_redacted = excluded.secrets_redacted,
      scrubbed_by = excluded.scrubbed_by,
      source_file = excluded.source_file,
      scan_run_id = excluded.scan_run_id,
      updated_at = excluded.updated_at
  `).run(
    project,
    harness,
    sessionId,
    nullableText(input.startedAt),
    nullableText(input.endedAt),
    clipText(nullableText(input.model), 80),
    JSON.stringify(models),
    clipText(nullableText(input.entrypoint), 60),
    clipText(nullableText(input.cwd), 400),
    clipText(nullableText(input.title), 200),
    JSON.stringify(prompts),
    Math.max(0, Number.parseInt(input.promptCount ?? prompts.length, 10) || 0),
    clipText(nullableText(input.finalSummary), WATCHED_SESSION_SUMMARY_CHARS),
    JSON.stringify(files),
    Math.max(files.length, Number.parseInt(input.filesTotal ?? files.length, 10) || 0),
    Math.max(0, Number.parseInt(input.secretsRedacted ?? 0, 10) || 0),
    WATCHED_SESSION_SCRUB_MARKER,
    clipText(nullableText(input.sourceFile), 400),
    nullableText(input.scanRunId),
    now,
    now,
  );
  return getWatchedSession(db, project, harness, sessionId);
}

export function getWatchedSession(db, project, harness, sessionId) {
  if (!tableExists(db, 'watched_sessions')) return null;
  return db.prepare(`
    SELECT * FROM watched_sessions
     WHERE project = ? AND record_type = 'watched-session' AND harness = ? AND session_id = ?
  `).get(requiredText(project, 'project').toLowerCase(), harness, sessionId) || null;
}

/**
 * Sessions of any project already recorded under this harness and id. A
 * session id is unique per harness, so this answers "already recorded?" even
 * when the project match would now differ.
 */
export function findWatchedSessionsById(db, harness, sessionId) {
  if (!tableExists(db, 'watched_sessions')) return [];
  return db.prepare(`
    SELECT project, harness, session_id FROM watched_sessions
     WHERE record_type = 'watched-session' AND harness = ? AND session_id = ?
  `).all(harness, sessionId);
}

export function getWatchedSessionSource(db, sourceKey) {
  if (!tableExists(db, 'watched_session_sources')) return null;
  return db.prepare('SELECT * FROM watched_session_sources WHERE source_key = ?').get(sourceKey) || null;
}

export function recordWatchedSessionSource(db, { sourceKey, harness, sizeBytes, mtimeMs, outcome, project = null, sessionId = null, now = new Date().toISOString() }) {
  ensureWatchedSessionSchema(db);
  db.prepare(`
    INSERT INTO watched_session_sources (source_key, harness, size_bytes, mtime_ms, outcome, project, session_id, scanned_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      harness = excluded.harness,
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      outcome = excluded.outcome,
      project = excluded.project,
      session_id = excluded.session_id,
      scanned_at = excluded.scanned_at
  `).run(
    requiredText(sourceKey, 'sourceKey'),
    requiredText(harness, 'harness'),
    Math.max(0, Math.trunc(Number(sizeBytes) || 0)),
    Math.max(0, Math.trunc(Number(mtimeMs) || 0)),
    requiredText(outcome, 'outcome'),
    nullableText(project),
    nullableText(sessionId),
    now,
  );
}

/**
 * Read recorded sessions, newest first. `search` is split on whitespace; every
 * word must appear (case-insensitive for ASCII) in the prompts, the final
 * summary, the touched paths, the title, the model or the session id.
 * `terms` (with `minTermHits`) is the findings-search mode instead.
 */
export function listWatchedSessions(db, { project = null, search = '', terms = null, minTermHits = 1, harness = null, limit = 30, offset = 0 } = {}) {
  if (!tableExists(db, 'watched_sessions')) return { rows: [], total: 0 };
  const where = ["record_type = 'watched-session'"];
  const params = [];
  const slug = nullableText(project);
  if (slug) {
    where.push('project = ?');
    params.push(slug.toLowerCase());
  }
  const harnessFilter = nullableText(harness);
  if (harnessFilter) {
    where.push('harness = ?');
    params.push(harnessFilter);
  }
  const searchable = ['prompts_json', 'final_summary', 'files_json', 'title', 'model', 'session_id'];
  const likePattern = (word) => `%${String(word).replace(/[!%_]/g, (ch) => `!${ch}`)}%`;
  const anyField = `(${searchable.map((name) => `${name} LIKE ? ESCAPE '!'`).join(' OR ')})`;
  const words = String(search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
  for (const word of words) {
    where.push(anyField);
    for (let index = 0; index < searchable.length; index += 1) params.push(likePattern(word));
  }
  // Findings-style matching (orbit_findings_search): already-extracted terms,
  // of which at least `minTermHits` must appear; best-matching first.
  const matchTerms = (Array.isArray(terms) ? terms : []).map((term) => String(term || '').trim()).filter(Boolean).slice(0, 8);
  const hitsSql = matchTerms.length ? matchTerms.map(() => `CASE WHEN ${anyField} THEN 1 ELSE 0 END`).join(' + ') : '0';
  const hitParams = [];
  for (const term of matchTerms) for (let index = 0; index < searchable.length; index += 1) hitParams.push(likePattern(term));
  const needHits = matchTerms.length ? Math.max(1, Math.min(Number(minTermHits) || 1, matchTerms.length)) : 0;
  const whereSql = where.join(' AND ');
  const scored = `SELECT *, (${hitsSql}) AS term_hits FROM watched_sessions WHERE ${whereSql}`;
  const eligible = needHits ? 'WHERE term_hits >= ?' : '';
  const scoreParams = [...hitParams, ...params, ...(needHits ? [needHits] : [])];
  const total = Number(db.prepare(`SELECT COUNT(*) AS count FROM (${scored}) ${eligible}`).get(...scoreParams)?.count || 0);
  const boundedLimit = Math.max(1, Math.min(Number.isInteger(Number(limit)) ? Number(limit) : 30, 500));
  const boundedOffset = Math.max(0, Number.isInteger(Number(offset)) ? Number(offset) : 0);
  const rows = db.prepare(`
    SELECT project, harness, session_id, started_at, ended_at, model, models_json, entrypoint, cwd,
           title, prompts_json, prompt_count, final_summary, files_json, files_total,
           secrets_redacted, recorded_at, updated_at, term_hits
      FROM (${scored}) ${eligible}
     ORDER BY term_hits DESC, julianday(COALESCE(started_at, recorded_at)) DESC, session_id ASC
     LIMIT ? OFFSET ?
  `).all(...scoreParams, boundedLimit, boundedOffset);
  return { rows, total };
}

export function countWatchedSessions(db, { project = null } = {}) {
  if (!tableExists(db, 'watched_sessions')) return 0;
  const slug = nullableText(project);
  return Number(db.prepare(`
    SELECT COUNT(*) AS count FROM watched_sessions
     WHERE record_type = 'watched-session' ${slug ? 'AND project = ?' : ''}
  `).get(...(slug ? [slug.toLowerCase()] : []))?.count || 0);
}
