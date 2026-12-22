const FIELD_ALIASES = Object.freeze({
  shown: ['briefing_finding_ids', 'briefing_included_finding_ids', 'briefing_included_ids'],
  tokens: ['briefing_token_count', 'briefing_tokens'],
  commit: ['briefing_checked_commit', 'briefing_canonical_commit'],
  degraded: ['briefing_degraded', 'briefing_degraded_flag'],
  mode: ['briefing_mode', 'findings_briefing_mode'],
});

function columnsFor(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
}

function firstColumn(columns, aliases) {
  return aliases.find(column => columns.has(column)) || null;
}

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

function metadataObject(value) {
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function metadataBriefing(metadata) {
  const briefing = metadata.findingsBriefing && typeof metadata.findingsBriefing === 'object'
    ? metadata.findingsBriefing
    : metadata.briefing && typeof metadata.briefing === 'object' ? metadata.briefing : metadata;
  return {
    shown: briefing.finding_ids ?? briefing.included_finding_ids ?? briefing.included_ids ?? briefing.includedIds ?? [],
    tokens: briefing.token_count ?? briefing.tokens ?? briefing.tokenCount ?? null,
    commit: briefing.checked_commit ?? briefing.canonical_commit ?? briefing.canonicalCommitChecked ?? null,
    degraded: briefing.degraded ?? briefing.degraded_flag ?? false,
    mode: briefing.mode ?? briefing.briefing_mode ?? null,
  };
}

/**
 * Return the durable finding exposure/citation facts for one queue row. This
 * intentionally reads only prompts, project_findings, and
 * project_findings_events: transcript content must never be needed to answer
 * which findings a run saw or cited.
 */
export function getRunFindingInstrumentation(db, { project, projectId = null, runId }) {
  const id = Number(runId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const columns = columnsFor(db, 'prompts');
  const shownColumn = firstColumn(columns, FIELD_ALIASES.shown);
  const tokenColumn = firstColumn(columns, FIELD_ALIASES.tokens);
  const commitColumn = firstColumn(columns, FIELD_ALIASES.commit);
  const degradedColumn = firstColumn(columns, FIELD_ALIASES.degraded);
  const modeColumn = firstColumn(columns, FIELD_ALIASES.mode);
  const select = [
    'id',
    'project',
    columns.has('status') ? 'status' : 'NULL AS status',
    columns.has('metadata') ? 'metadata' : 'NULL AS metadata',
    shownColumn ? `${shownColumn} AS shown_raw` : 'NULL AS shown_raw',
    tokenColumn ? `${tokenColumn} AS tokens_raw` : 'NULL AS tokens_raw',
    commitColumn ? `${commitColumn} AS commit_raw` : 'NULL AS commit_raw',
    degradedColumn ? `${degradedColumn} AS degraded_raw` : 'NULL AS degraded_raw',
    modeColumn ? `${modeColumn} AS mode_raw` : 'NULL AS mode_raw',
  ];
  const run = db.prepare(`SELECT ${select.join(', ')} FROM prompts WHERE id = ? AND project = ?`).get(id, project);
  if (!run) return null;

  const briefing = metadataBriefing(metadataObject(run.metadata));
  const shown = parseJsonArray(run.shown_raw ?? briefing.shown);
  const cited = db.prepare(`SELECT DISTINCT e.finding_id FROM project_findings_events e
    JOIN project_findings f ON f.id = e.finding_id
    WHERE ${projectId ? '(e.project_id = ? OR (e.project_id IS NULL AND e.project = ?))' : 'e.project = ?'} AND e.run_id = ? AND e.action = 'cited' AND COALESCE(e.self, 0) = 0
      AND (f.origin_run IS NULL OR f.origin_run != e.run_id)
    ORDER BY e.finding_id`).all(...(projectId ? [projectId, project] : [project]), id).map(row => row.finding_id);
  // Bounded by the project_findings(origin_run) index — this is a per-run
  // lookup, never a scan, so the Wiki line stays a single indexed request.
  const recorded = db.prepare(`SELECT id FROM project_findings
    WHERE ${projectId ? '(project_id = ? OR (project_id IS NULL AND project = ?))' : 'project = ?'} AND origin_run = ? ORDER BY id`).all(...(projectId ? [projectId, project] : [project]), id).map(row => row.id);
  return {
    run_id: id,
    project,
    shown_finding_ids: shown,
    cited_finding_ids: cited,
    recorded_finding_ids: recorded,
    briefing_tokens: run.tokens_raw ?? briefing.tokens ?? null,
    canonical_commit_checked: run.commit_raw ?? briefing.commit ?? null,
    degraded: Boolean(run.degraded_raw ?? briefing.degraded),
    briefing_mode: run.mode_raw ?? briefing.mode ?? null,
    outcome_status: run.status ?? null,
  };
}
