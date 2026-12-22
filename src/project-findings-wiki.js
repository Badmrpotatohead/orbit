import { ensureProjectFindingsSchema, FINDING_STATUSES, isSelfFindingCitation, onProjectFindingsWrite } from './project-findings.js';

const KNOWN_RUNNERS = new Set(['claude', 'codex', 'opencode', 'codewhale', 'antigravity', 'api-executor', 'author-session', 'auto-capture']);
const LEGACY_RUNNER = 'legacy (before runner tagging)';
const _toolCallSchemaDatabases = new WeakSet();

// The project Wiki page needs a per-run activity trail (mode, shown ids,
// tokens, search terms) that survives independent of the prompts.metadata
// blob, so the paginated Activity query never has to scan prompts.metadata in
// bulk. One additive table, keyed by (project_id, run_id), keeps this a single
// indexed write per dispatch and a single indexed, LIMITed read per page.
export function ensureProjectFindingsWikiSchema(db, { projects = null } = {}) {
  ensureProjectFindingsSchema(db, { projects });
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_findings_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT,
      project TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      mode TEXT NOT NULL,
      shown_ids TEXT NOT NULL DEFAULT '[]',
      token_count INTEGER NOT NULL DEFAULT 0,
      canonical_commit TEXT,
      blob_hashes TEXT,
      degraded INTEGER NOT NULL DEFAULT 0,
      degraded_reason TEXT,
      search_terms TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(project_id, run_id)
    );
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(project_findings_runs)').all().map(column => column.name));
  if (!columns.has('project_id')) db.exec('ALTER TABLE project_findings_runs ADD COLUMN project_id TEXT');
  if (!columns.has('blob_hashes')) db.exec('ALTER TABLE project_findings_runs ADD COLUMN blob_hashes TEXT');
  if (!columns.has('degraded_reason')) db.exec('ALTER TABLE project_findings_runs ADD COLUMN degraded_reason TEXT');
  if (projects && typeof projects === 'object') {
    for (const [slug, project] of Object.entries(projects)) {
      const projectId = typeof project?.id === 'string' && project.id.trim() ? project.id.trim() : null;
      if (projectId) db.prepare('UPDATE project_findings_runs SET project_id = ? WHERE project = ? AND project_id IS NULL').run(projectId, slug);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_project_findings_runs_project_id ON project_findings_runs(project_id, run_id DESC)');
  ensureProjectFindingsToolCallsSchema(db, { projects });
  // Older capture paths stored a process id in origin_runner. Repair rows for
  // which the originating prompt carries an authoritative runner tag.
  if (columnsFor(db, 'prompts').has('metadata')) {
    const candidates = db.prepare(`SELECT f.id, f.origin_runner, p.metadata FROM project_findings f
      JOIN prompts p ON p.id = f.origin_run
      WHERE f.origin_runner IS NULL OR f.origin_runner NOT IN ('claude', 'codex', 'opencode', 'codewhale', 'antigravity', 'api-executor', 'author-session', 'auto-capture')`).all();
    const update = db.prepare('UPDATE project_findings SET origin_runner = ? WHERE id = ?');
    for (const row of candidates) {
      const runner = runnerFromPromptMetadata(row.metadata);
      if (runner !== LEGACY_RUNNER) update.run(runner, row.id);
    }
  }
}

export function ensureProjectFindingsToolCallsSchema(db, { projects = null } = {}) {
  if (_toolCallSchemaDatabases.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_findings_tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT,
      project TEXT,
      run_id INTEGER,
      runner TEXT,
      tool TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'duplicate_of', 'wrong_project', 'invalid', 'error')),
      result_count INTEGER,
      finding_ids TEXT NOT NULL DEFAULT '[]',
      query_preview TEXT,
      rejection_reason TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_project_findings_tool_calls_project_time
      ON project_findings_tool_calls(project_id, created_at DESC);
  `);
  const callColumns = columnsFor(db, 'project_findings_tool_calls');
  if (!callColumns.has('rejection_reason')) db.exec('ALTER TABLE project_findings_tool_calls ADD COLUMN rejection_reason TEXT');
  for (const [name, type] of [['session_id', 'TEXT'], ['session_harness', 'TEXT'], ['session_size', 'INTEGER'], ['capture_status', 'TEXT'], ['cost_usd', 'REAL'], ['user_charge_usd', 'REAL'], ['input_tokens', 'INTEGER'], ['output_tokens', 'INTEGER']]) {
    if (!callColumns.has(name)) db.exec(`ALTER TABLE project_findings_tool_calls ADD COLUMN ${name} ${type}`);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_findings_auto_capture_run
    ON project_findings_tool_calls(run_id)
    WHERE runner = 'auto-capture' AND tool = 'wiki_auto_capture';`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_findings_auto_capture_backfill_run
    ON project_findings_tool_calls(run_id)
    WHERE runner = 'auto-capture' AND tool = 'wiki_auto_capture_backfill' AND run_id IS NOT NULL;`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_findings_auto_capture_session
    ON project_findings_tool_calls(session_harness, session_id, session_size)
    WHERE runner = 'auto-capture' AND tool = 'wiki_auto_capture_session';`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_findings_seen_again (
    finding_id TEXT NOT NULL REFERENCES project_findings(id), project TEXT NOT NULL,
    project_id TEXT, run_id INTEGER NOT NULL, actor TEXT NOT NULL DEFAULT 'auto-capture',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (finding_id, project, run_id)
  );`);
  if (projects && typeof projects === 'object') {
    for (const [slug, project] of Object.entries(projects)) {
      const projectId = typeof project?.id === 'string' && project.id.trim() ? project.id.trim() : null;
      if (projectId) db.prepare('UPDATE project_findings_tool_calls SET project_id = ? WHERE project = ? AND project_id IS NULL').run(projectId, slug);
    }
  }
  _toolCallSchemaDatabases.add(db);
}

// Instrumentation is deliberately best effort: tool results must not depend on
// the usage table or scanner being healthy.
export function recordProjectFindingsToolCall(db, {
  project, projectId = null, runId = null, runner = null, tool, outcome,
  resultCount = null, findingIds = [], query = null, rejectionReason = null, scanForSecrets = () => ({ found: true }),
} = {}) {
  queueMicrotask(() => {
    try {
      ensureProjectFindingsToolCallsSchema(db);
      const preview = typeof query === 'string' ? query.slice(0, 200) : null;
      let safePreview = null;
      try {
        if (preview && !scanForSecrets(preview)?.found) safePreview = preview;
      } catch { /* Keep the usage row; omit a query whose scan failed. */ }
      db.prepare(`INSERT INTO project_findings_tool_calls
        (project_id, project, run_id, runner, tool, outcome, result_count, finding_ids, query_preview, rejection_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(projectId, project || null, Number.isSafeInteger(Number(runId)) && Number(runId) > 0 ? Number(runId) : null,
          runner || null, tool, outcome, Number.isFinite(resultCount) ? resultCount : null,
          JSON.stringify([...new Set((Array.isArray(findingIds) ? findingIds : []).map(String).filter(Boolean))]), safePreview,
          outcome === 'ok' ? null : (typeof rejectionReason === 'string' ? rejectionReason.slice(0, 500) : 'Findings tool call failed.'));
      invalidateProjectFindingsPilotCache(project);
    } catch {
      // Drop telemetry failures rather than fail or delay a findings tool call.
    }
  });
}

export const FINDINGS_PILOT_CACHE_TTL_MS = 60_000;
export const FINDINGS_PILOT_GO_NO_GO_THRESHOLDS = Object.freeze({
  citedRatePercent: 40,
  realCitations: 1,
  harmEvents: 0,
  growthPerRun: 1 / 3,
  medianTokens: 1_200,
});

const _pilotCache = new Map(); // project -> { expiresAt, value }

export function invalidateProjectFindingsPilotCache(project) {
  if (project) _pilotCache.delete(project);
  else _pilotCache.clear();
}

// Any write through project-findings.js (add/mark) makes the cached Pilot
// numbers stale immediately, per the performance contract's invalidation rule.
onProjectFindingsWrite((project) => invalidateProjectFindingsPilotCache(project));

function parseJsonArray(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseJsonValue(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function median(numbers) {
  const nums = numbers.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : Math.round(((nums[mid - 1] + nums[mid]) / 2) * 100) / 100;
}

function columnsFor(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
}

function projectScope(project, projectId, alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return projectId
    ? { sql: `(${prefix}project_id = ? OR (${prefix}project_id IS NULL AND ${prefix}project = ?))`, params: [projectId, project] }
    : { sql: `${prefix}project = ?`, params: [project] };
}

function countProjectRunsSince(db, project, startDate) {
  try {
    const cols = columnsFor(db, 'prompts');
    const entryTypeClause = cols.has('entry_type') ? "AND entry_type = 'prompt'" : '';
    return db.prepare(`SELECT COUNT(*) AS n FROM prompts WHERE project = ? AND created_at >= ? ${entryTypeClause}`)
      .get(project, startDate)?.n || 0;
  } catch {
    return 0;
  }
}

function pilotStartDateSetting(projectConfig) {
  const settings = projectConfig?.settings && typeof projectConfig.settings === 'object' && !Array.isArray(projectConfig.settings)
    ? projectConfig.settings
    : {};
  const value = settings['findings.pilotStartDate'] ?? settings.findings?.pilotStartDate;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeRunner(value) {
  const runner = String(value || '').trim().toLowerCase();
  return KNOWN_RUNNERS.has(runner) ? runner : LEGACY_RUNNER;
}

function runnerFromPromptMetadata(value) {
  let metadata = value;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = null; }
  }
  const runner = metadata?.agentPromptComposition?.runner;
  return normalizeRunner(runner);
}

function computeProjectFindingsByRunner(db, { project, projectId = null, startDate } = {}) {
  const byRunner = new Map();
  const ensureRunner = (runner) => {
    const name = normalizeRunner(runner);
    if (!byRunner.has(name)) {
      byRunner.set(name, {
        runner: name,
        runs: 0,
        recordedRunIds: new Set(),
        findings: 0,
        briefedRuns: 0,
        realCitations: 0,
        citedRunIds: new Set(),
      });
    }
    return byRunner.get(name);
  };

  let promptColumns = new Set();
  try { promptColumns = columnsFor(db, 'prompts'); } catch { /* reduced test or legacy schema */ }
  const hasPrompts = promptColumns.size > 0;
  const entryTypeClause = promptColumns.has('entry_type') ? "AND p.entry_type = 'prompt'" : '';
  const metadataColumn = promptColumns.has('metadata') ? 'metadata' : 'NULL AS metadata';
  const promptRows = hasPrompts
    ? db.prepare(`SELECT id, ${metadataColumn} FROM prompts
      WHERE project = ? AND created_at >= ? ${promptColumns.has('entry_type') ? "AND entry_type = 'prompt'" : ''}`).all(project, startDate)
    : [];
  const runnerByRun = new Map();
  for (const row of promptRows) {
    const runner = runnerFromPromptMetadata(row.metadata);
    runnerByRun.set(Number(row.id), runner);
    ensureRunner(runner).runs += 1;
  }

  const findingsScope = projectScope(project, projectId);
  for (const row of db.prepare(`SELECT origin_run, origin_runner FROM project_findings
    WHERE ${findingsScope.sql} AND created_at >= ?`).all(...findingsScope.params, startDate)) {
    const promptRunner = runnerByRun.get(Number(row.origin_run));
    const runner = row.origin_runner === 'auto-capture' ? 'auto-capture'
      : promptRunner && promptRunner !== LEGACY_RUNNER ? promptRunner : normalizeRunner(row.origin_runner);
    const stats = ensureRunner(runner);
    stats.findings += 1;
    if (row.origin_run != null) stats.recordedRunIds.add(Number(row.origin_run));
  }

  const onRunIds = new Set();
  const runsScope = projectScope(project, projectId);
  for (const row of db.prepare(`SELECT run_id FROM project_findings_runs
    WHERE ${runsScope.sql} AND mode = 'on' AND created_at >= ?`).all(...runsScope.params, startDate)) {
    onRunIds.add(Number(row.run_id));
    ensureRunner(runnerByRun.get(Number(row.run_id)) || LEGACY_RUNNER).briefedRuns += 1;
  }

  if (hasPrompts) for (const row of db.prepare(`
    SELECT e.run_id AS run_id, f.origin_run AS origin_run, e.self AS self
    FROM project_findings_events e
    JOIN project_findings f ON f.id = e.finding_id
    JOIN prompts p ON p.id = e.run_id
    WHERE ${projectScope(project, projectId, 'e').sql} AND e.action = 'cited' AND p.created_at >= ? ${entryTypeClause}
  `).all(...projectScope(project, projectId, 'e').params, startDate)) {
    if (Number(row.self) === 1 || row.origin_run == null || row.run_id == null || Number(row.origin_run) === Number(row.run_id)) continue;
    const stats = ensureRunner(runnerByRun.get(Number(row.run_id)) || LEGACY_RUNNER);
    stats.realCitations += 1;
    if (onRunIds.has(Number(row.run_id))) stats.citedRunIds.add(Number(row.run_id));
  }

  return [...byRunner.values()]
    .map(({ recordedRunIds, citedRunIds, ...row }) => ({
      ...row,
      recordedRuns: recordedRunIds.size,
      citeRatePercent: row.briefedRuns ? Math.round(citedRunIds.size / row.briefedRuns * 1000) / 10 : 0,
    }))
    .sort((left, right) => (left.runner === LEGACY_RUNNER) - (right.runner === LEGACY_RUNNER) || left.runner.localeCompare(right.runner));
}

/**
 * Persist one run's briefing facts for the Activity section. Best-effort and
 * additive: a write failure here must never affect dispatch, matching the
 * rest of the findings briefing pipeline's degrade-safe design.
 */
export function recordProjectFindingsRunActivity(db, {
  project, projectId = null, runId, mode, shownIds = [], tokenCount = 0, canonicalCommit = null, blobHashes = null, degraded = false, degradedReason = null, searchTerms = null,
} = {}) {
  const id = Number(runId);
  if (!db || !project || !Number.isSafeInteger(id) || id <= 0) return;
  try {
    ensureProjectFindingsWikiSchema(db, { projects: { [project]: { id: projectId } } });
    const scope = projectScope(project, projectId);
    const existing = db.prepare(`SELECT id FROM project_findings_runs WHERE ${scope.sql} AND run_id = ?`).get(...scope.params, id);
    const values = [String(mode || 'unavailable'), JSON.stringify(shownIds || []), Number(tokenCount) || 0,
      canonicalCommit || null, blobHashes && blobHashes.length ? JSON.stringify(blobHashes) : null,
      degraded ? 1 : 0, degradedReason || null, searchTerms && searchTerms.length ? JSON.stringify(searchTerms) : null];
    if (existing) {
      db.prepare(`UPDATE project_findings_runs SET mode = ?, shown_ids = ?, token_count = ?, canonical_commit = ?, blob_hashes = ?, degraded = ?, degraded_reason = ?, search_terms = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`)
        .run(...values, existing.id);
    } else {
      db.prepare(`INSERT INTO project_findings_runs (project_id, project, run_id, mode, shown_ids, token_count, canonical_commit, blob_hashes, degraded, degraded_reason, search_terms, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`)
        .run(projectId || null, project, id, ...values);
    }
    invalidateProjectFindingsPilotCache(project);
  } catch { /* activity logging is reference material, never a dispatch blocker */ }
}

function decorateActivityRows(db, project, projectId, rows) {
  if (!rows.length) return [];
  const runIds = rows.map((row) => row.run_id);
  const placeholders = runIds.map(() => '?').join(',');
  const citedByRun = new Map();
  for (const row of db.prepare(`SELECT e.run_id, e.finding_id
    FROM project_findings_events e JOIN project_findings f ON f.id = e.finding_id
    WHERE ${projectScope(project, projectId, 'e').sql} AND e.action = 'cited' AND COALESCE(e.self, 0) = 0
      AND (f.origin_run IS NULL OR e.run_id IS NULL OR f.origin_run != e.run_id)
      AND e.run_id IN (${placeholders})`).all(...projectScope(project, projectId, 'e').params, ...runIds)) {
    if (!citedByRun.has(row.run_id)) citedByRun.set(row.run_id, new Set());
    citedByRun.get(row.run_id).add(row.finding_id);
  }
  const recordedByRun = new Map();
  for (const row of db.prepare(`SELECT origin_run, COUNT(*) AS n FROM project_findings
    WHERE ${projectScope(project, projectId).sql} AND origin_run IN (${placeholders}) GROUP BY origin_run`).all(...projectScope(project, projectId).params, ...runIds)) {
    recordedByRun.set(row.origin_run, row.n);
  }
  const mcpStatusByRun = new Map();
  if (db.prepare("PRAGMA table_info(prompts)").all().some(column => column.name === 'metadata')) {
    for (const run of db.prepare(`SELECT id, metadata FROM prompts WHERE project = ? AND id IN (${placeholders})`).all(project, ...runIds)) {
      try { mcpStatusByRun.set(run.id, JSON.parse(run.metadata || '{}').orbitMcp?.status || null); } catch { /* Older metadata may be malformed. */ }
    }
  }
  return rows.map((row) => ({
    run_id: row.run_id,
    mode: row.mode,
    shown_finding_ids: parseJsonArray(row.shown_ids),
    cited_finding_ids: [...(citedByRun.get(row.run_id) || [])].sort(),
    recorded_count: recordedByRun.get(row.run_id) || 0,
    orbit_mcp_status: mcpStatusByRun.get(row.run_id) || null,
    token_count: row.token_count,
    canonical_commit: row.canonical_commit,
    blob_hashes: parseJsonValue(row.blob_hashes, []),
    degraded: Boolean(row.degraded),
    degraded_reason: row.degraded_reason || null,
    search_terms: parseJsonArray(row.search_terms),
    created_at: row.created_at,
  }));
}

/**
 * Paginated Activity rows, newest run first. Bounded by the project_findings
 * UNIQUE(project_id, run_id) index for the page itself, plus one bounded lookup
 * each against project_findings_events(run_id) and project_findings(origin_run)
 * for exactly the run ids on that page — never a table scan.
 */
export function getProjectFindingsActivityPage(db, { project, projectId = null, before = null, limit = 50, runId = null } = {}) {
  ensureProjectFindingsWikiSchema(db, { projects: { [project]: { id: projectId } } });
  const scope = projectScope(project, projectId);
  if (runId != null) {
    const row = db.prepare(`SELECT * FROM project_findings_runs WHERE ${scope.sql} AND run_id = ?`).get(...scope.params, Number(runId));
    return { rows: row ? decorateActivityRows(db, project, projectId, [row]) : [], hasMore: false };
  }
  const cappedLimit = Math.min(Math.max(1, Number(limit) || 50), 50);
  const where = [scope.sql];
  const params = [...scope.params];
  if (before != null && Number.isFinite(Number(before))) {
    where.push('run_id < ?');
    params.push(Number(before));
  }
  const rows = db.prepare(`SELECT * FROM project_findings_runs WHERE ${where.join(' AND ')}
    ORDER BY run_id DESC LIMIT ?`).all(...params, cappedLimit + 1);
  const hasMore = rows.length > cappedLimit;
  return { rows: decorateActivityRows(db, project, projectId, rows.slice(0, cappedLimit)), hasMore };
}

/**
 * Compute the Pilot panel numbers. This is the uncached computation; callers
 * needing the 60s TTL should use getProjectFindingsPilotSummary.
 */
export function computeProjectFindingsPilotSummary(db, { project, projectId = null, projectConfig, now = Date.now() } = {}) {
  ensureProjectFindingsWikiSchema(db, { projects: { [project]: { id: projectId } } });
  const scope = projectScope(project, projectId);
  const sevenDayStart = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const firstRun = db.prepare(`SELECT MIN(created_at) AS ts FROM project_findings_runs WHERE ${scope.sql}`).get(...scope.params)?.ts || null;
  const startDate = pilotStartDateSetting(projectConfig) || firstRun || '1970-01-01T00:00:00.000Z';

  const modeCounts = { on: 0, off: 0, unavailable: 0 };
  const unavailableCounts = new Map();
  let trackedRuns = 0;
  for (const row of db.prepare(`SELECT mode, degraded_reason, COUNT(*) AS n FROM project_findings_runs
    WHERE ${scope.sql} AND created_at >= ? GROUP BY mode, degraded_reason`).all(...scope.params, startDate)) {
    modeCounts[row.mode] = (modeCounts[row.mode] || 0) + row.n;
    if (row.mode === 'unavailable') {
      const reason = String(row.degraded_reason || '').trim() || 'unrecorded';
      unavailableCounts.set(reason, (unavailableCounts.get(reason) || 0) + row.n);
    }
    trackedRuns += row.n;
  }
  const totalRuns = countProjectRunsSince(db, project, startDate);
  const noneCount = Math.max(0, totalRuns - trackedRuns);

  const findingsByStatus = {};
  for (const status of FINDING_STATUSES) findingsByStatus[status] = 0;
  for (const row of db.prepare(`SELECT status, COUNT(*) AS n FROM project_findings WHERE ${scope.sql} GROUP BY status`).all(...scope.params)) {
    findingsByStatus[row.status] = row.n;
  }
  const findingsRecorded = Object.values(findingsByStatus).reduce((a, b) => a + b, 0);
  const findingsRecordedSince = db.prepare(`SELECT COUNT(*) AS n FROM project_findings WHERE ${scope.sql} AND created_at >= ?`)
    .get(...scope.params, startDate)?.n || 0;

  const briefedOnRuns = db.prepare(`SELECT run_id, shown_ids FROM project_findings_runs
    WHERE ${scope.sql} AND mode = 'on' AND created_at >= ?`).all(...scope.params, startDate);
  const briefedWithFindings = briefedOnRuns.filter((row) => parseJsonArray(row.shown_ids).length > 0);
  const briefedRunIds = briefedWithFindings.map((row) => row.run_id);

  let realCitations = 0;
  let selfCitations = 0;
  let runsWithAnyCitation = 0;
  if (briefedRunIds.length) {
    const placeholders = briefedRunIds.map(() => '?').join(',');
    const runsWithCitation = new Set();
    for (const row of db.prepare(`
      SELECT e.run_id AS run_id, f.origin_run AS origin_run, e.self AS self
      FROM project_findings_events e JOIN project_findings f ON f.id = e.finding_id
      WHERE ${projectScope(project, projectId, 'e').sql} AND e.action = 'cited' AND e.run_id IN (${placeholders})
    `).all(...projectScope(project, projectId, 'e').params, ...briefedRunIds)) {
      const self = Number(row.self) === 1 || isSelfFindingCitation(row.origin_run, row.run_id);
      if (self) {
        selfCitations += 1;
      } else {
        runsWithCitation.add(row.run_id);
        realCitations += 1;
      }
    }
    runsWithAnyCitation = runsWithCitation.size;
  }
  const citedRatePercent = briefedWithFindings.length
    ? Math.round((runsWithAnyCitation / briefedWithFindings.length) * 1000) / 10
    : 0;

  // No dedicated "harm" action exists yet; a retirement reason that names harm
  // is the only durable, queryable signal available for this go/no-go row.
  const harmEvents = db.prepare(`SELECT COUNT(*) AS n FROM project_findings_events
    WHERE ${projectScope(project, projectId).sql} AND action = 'retired' AND lower(COALESCE(reason, '')) LIKE '%harm%'`).get(...scope.params)?.n || 0;

  const tokenCounts = db.prepare(`SELECT token_count FROM project_findings_runs
    WHERE ${scope.sql} AND mode = 'on' AND created_at >= ?`).all(...scope.params, startDate).map((row) => row.token_count);
  const medianTokens = median(tokenCounts);
  const growthPerRun = totalRuns > 0 ? findingsRecordedSince / totalRuns : 0;
  const byRunner = computeProjectFindingsByRunner(db, { project, projectId, startDate });

  const shownRuns = db.prepare(`SELECT shown_ids FROM project_findings_runs
    WHERE ${scope.sql} AND mode = 'on' AND created_at >= ?`).all(...scope.params, sevenDayStart)
    .filter(row => parseJsonArray(row.shown_ids).length > 0).length;
  const recentCallRows = db.prepare(`SELECT tool, outcome, result_count, run_id, rejection_reason FROM project_findings_tool_calls
    WHERE ${scope.sql} AND created_at >= ?`).all(...scope.params, sevenDayStart);
  const searchedRuns = new Set(recentCallRows
    .filter(row => row.tool === 'orbit_findings_search' && row.run_id != null)
    .map(row => Number(row.run_id))).size;
  const addsRefusedByReason = { duplicate_of: 0, wrong_project: 0, invalid: 0, error: 0 };
  const rejectionReasonCounts = new Map();
  let zeroResultSearches = 0;
  let acceptedAdds = 0;
  const runsWithEmptySearch = new Set();
  const runsWithAcceptedAdd = new Set();
  for (const row of recentCallRows) {
    if (row.tool === 'orbit_findings_search' && row.outcome === 'ok' && Number(row.result_count) === 0) {
      zeroResultSearches += 1;
      if (row.run_id != null) runsWithEmptySearch.add(Number(row.run_id));
    }
    if (row.tool !== 'orbit_findings_add') continue;
    if (row.outcome === 'ok') {
      acceptedAdds += 1;
      if (row.run_id != null) runsWithAcceptedAdd.add(Number(row.run_id));
    }
    else {
      if (Object.hasOwn(addsRefusedByReason, row.outcome)) addsRefusedByReason[row.outcome] += 1;
      const reason = String(row.rejection_reason || '').trim();
      if (reason) rejectionReasonCounts.set(reason, (rejectionReasonCounts.get(reason) || 0) + 1);
    }
  }
  const recentCitations = db.prepare(`SELECT COUNT(*) AS n FROM project_findings_events
    WHERE ${scope.sql} AND action = 'cited' AND created_at >= ?`).get(...scope.params, sevenDayStart)?.n || 0;
  const recentUsage = {
    windowDays: 7,
    windowStart: sevenDayStart,
    runsShownContent: shownRuns,
    runsSearched: searchedRuns,
    searchesWithZeroResults: zeroResultSearches,
    runsWithEmptySearchAndAcceptedAdd: [...runsWithEmptySearch].filter(runId => runsWithAcceptedAdd.has(runId)).length,
    addsAccepted: acceptedAdds,
    addsRefusedByReason,
    topRejectionReasons: [...rejectionReasonCounts].map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)).slice(0, 5),
    citations: recentCitations,
    autoCapturedByDay: db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS count
      FROM project_findings WHERE ${scope.sql} AND origin_runner = 'auto-capture' AND created_at >= ?
      GROUP BY substr(created_at, 1, 10) ORDER BY day DESC`).all(...scope.params, sevenDayStart),
    seenAgain: db.prepare(`SELECT COUNT(*) AS n FROM project_findings_seen_again
      WHERE ${scope.sql} AND created_at >= ?`).get(...scope.params, sevenDayStart)?.n || 0,
  };

  const t = FINDINGS_PILOT_GO_NO_GO_THRESHOLDS;
  const unavailableByReason = [...unavailableCounts].map(([reason, count]) => ({ reason, count })).sort((a, b) => a.reason.localeCompare(b.reason));
  return {
    startDate,
    modeCounts: { on: modeCounts.on, off: modeCounts.off, unavailable: modeCounts.unavailable, none: noneCount },
    unavailableReasons: unavailableByReason.map(row => row.reason),
    unavailableByReason,
    totalRuns,
    findingsRecorded,
    findingsByStatus,
    briefingsWithAtLeastOneFinding: briefedWithFindings.length,
    citations: { real: realCitations, self: selfCitations },
    recentUsage,
    byRunner,
    goNoGo: {
      citedRate: { current: citedRatePercent, threshold: t.citedRatePercent, unit: 'percent', pass: citedRatePercent >= t.citedRatePercent },
      realCitation: { current: realCitations, threshold: t.realCitations, pass: realCitations >= t.realCitations },
      harmEvents: { current: harmEvents, threshold: t.harmEvents, pass: harmEvents <= t.harmEvents },
      growth: { current: Math.round(growthPerRun * 1000) / 1000, threshold: Math.round(t.growthPerRun * 1000) / 1000, unit: 'findings per run', pass: growthPerRun >= t.growthPerRun },
      medianTokens: { current: medianTokens, threshold: t.medianTokens, pass: medianTokens <= t.medianTokens },
      repeatedInvestigation: { manual: true, label: 'Repeated investigation (manual review)' },
    },
  };
}

export function getProjectFindingsPilotSummary(db, { project, projectId = null, projectConfig, now = Date.now() } = {}) {
  const cacheKey = projectId || project;
  const cached = _pilotCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  const value = computeProjectFindingsPilotSummary(db, { project, projectId, projectConfig, now });
  _pilotCache.set(cacheKey, { expiresAt: now + FINDINGS_PILOT_CACHE_TTL_MS, value });
  return value;
}
