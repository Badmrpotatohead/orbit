function rowId(row) {
  const id = Number(row?.queueRowId ?? row?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function replacementId(row) {
  const id = Number(row?.replaced_by_queue_id ?? row?.replacedByQueueId ?? metadata(row).fallback_to);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const parsedMetadataByRow = new WeakMap();
const dependencySchemaByDb = new WeakMap();

function metadata(row) {
  if (!row || typeof row !== 'object') return {};
  const raw = row.metadata;
  const cached = parsedMetadataByRow.get(row);
  if (cached && cached.raw === raw) return cached.value;
  if (raw && typeof raw === 'object') {
    parsedMetadataByRow.set(row, { raw, value: raw });
    return raw;
  }
  let value;
  try { value = JSON.parse(raw || '{}') || {}; } catch { value = {}; }
  parsedMetadataByRow.set(row, { raw, value });
  return value;
}

function fallbackParent(row) {
  return Number(row?.fallback_from || row?.fallbackFrom || metadata(row).fallback_from) || null;
}

function project(row) { return String(row?.project || '').trim().toLowerCase(); }

function terminalReasonState(row) {
  const value = row?.terminal_reason ?? row?.terminalReason;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return String(value.state || '').trim().toUpperCase() || null;
  }
  try {
    return String(JSON.parse(value || '{}')?.state || '').trim().toUpperCase() || null;
  } catch {
    return null;
  }
}

/**
 * Durable replacement links own outcome identity. Legacy fallback metadata and
 * reverse fallback links are accepted only when they agree with that identity.
 * Callers may pass a partial snapshot: in that
 * case `successorQueueRowId` makes the missing successor explicit instead of
 * falling back to the obsolete predecessor's verdict.
 */
export function resolvePromptOutcomeRow({ row = null, rows = [] } = {}) {
  const rowsById = rows instanceof Map ? rows : new Map();
  if (!(rows instanceof Map)) {
    for (const candidate of [...(Array.isArray(rows) ? rows : []), row]) {
      const id = rowId(candidate);
      if (id != null && !rowsById.has(id)) rowsById.set(id, candidate);
    }
  }
  if (!row && rowsById.size === 0) return { row: null, successorQueueRowId: null, lineage: [] };

  // Retry storms can leave hundreds of rows in one replacement chain. Looking
  // for children by scanning every row at every hop made each projected row
  // traverse the entire snapshot repeatedly (effectively cubic work for a long
  // chain). Build the reverse edge index once for this resolution instead.
  const childrenByParent = new Map();
  for (const candidate of rowsById.values()) {
    const parentId = fallbackParent(candidate);
    if (!Number.isSafeInteger(parentId) || parentId <= 0) continue;
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
    childrenByParent.get(parentId).push(candidate);
  }

  const linkedIds = row ? null : new Set([...rowsById.values()].flatMap(candidate => [
    replacementId(candidate), rowsById.has(fallbackParent(candidate)) ? rowId(candidate) : null,
  ]).filter(Boolean));
  let current = row || [...rowsById.entries()]
    .filter(([id]) => !linkedIds.has(id))
    .sort(([left], [right]) => left - right)[0]?.[1]
    || rowsById.values().next().value;
  const lineage = [];
  const seen = new Set();
  const blocked = error => ({ row: current, successorQueueRowId: null, lineage, error });
  while (current) {
    const id = rowId(current);
    if (id != null && seen.has(id)) return { ...blocked('cyclic-lineage'), cycle: true };
    if (id != null) seen.add(id);
    lineage.push(current);
    if ([current.replaced_by_queue_id, current.replacedByQueueId, metadata(current).fallback_to]
      .some(value => value != null && (!Number.isSafeInteger(Number(value)) || Number(value) <= 0))) {
      return blocked('invalid-lineage-link');
    }
    const durable = Number(current.replaced_by_queue_id || current.replacedByQueueId) || null;
    const legacy = Number(metadata(current).fallback_to) || null;
    const children = id == null ? [] : (childrenByParent.get(id) || []);
    const targets = new Set([durable, legacy, ...children.map(rowId)].filter(Boolean));
    if (targets.size > 1) return blocked('conflicting-lineage');
    const successorQueueRowId = [...targets][0] || null;
    if (successorQueueRowId == null) return { row: current, successorQueueRowId: null, lineage };
    const successor = rowsById.get(successorQueueRowId);
    if (!successor) return { row: current, successorQueueRowId, lineage };
    if (project(current) !== project(successor)) return blocked('cross-project-lineage');
    const parents = [successor.fallback_from, successor.fallbackFrom, metadata(successor).fallback_from,
      successor.retry_of_queue_id, successor.parent_queue_row_id].filter(value => value != null);
    if (parents.some(parent => Number(parent) !== id)) return blocked('conflicting-lineage');
    current = successor;
  }
  return { row: null, successorQueueRowId: null, lineage };
}

/** Load exact numbered roots and their linked attempts, including unnumbered
 * clones and either side of archival. Never select an unrelated suffix/latest row.
 */
export function getDependencyOutcomeRows(db, projectName, promptNumber, { rootRow = null } = {}) {
  let schema = dependencySchemaByDb.get(db);
  if (!schema) {
    const tables = ['prompts', 'prompts_archive'].filter(table =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
    schema = {
      tables,
      columns: new Map(tables.map(table => [table,
        new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name))])),
    };
    dependencySchemaByDb.set(db, schema);
  }
  const { tables, columns } = schema;
  const rows = new Map();
  const add = candidates => {
    for (const candidate of candidates) {
      const prior = rows.get(Number(candidate.id));
      // An archive duplicate must not silently change the outcome identity.
      if (prior && dependencyOutcomeFingerprint([prior]) !== dependencyOutcomeFingerprint([candidate])) {
        throw new Error(`conflicting live/archive outcome q${candidate.id}`);
      }
      if (!prior) rows.set(Number(candidate.id), candidate);
    }
  };
  if (rootRow) add([rootRow]);
  else for (const table of tables) add(db.prepare(`SELECT * FROM ${table}
    WHERE lower(project) = ? AND lower(prompt_number) = ?`).all(
    String(projectName).toLowerCase(), String(promptNumber).replace(/^#/, '').toLowerCase()));
  const roots = [...rows.values()];
  const visited = new Set();
  for (const row of rows.values()) {
    if (visited.has(Number(row.id))) continue;
    visited.add(Number(row.id));
    const ids = [row.replaced_by_queue_id, metadata(row).fallback_to].map(Number).filter(id => id > 0);
    for (const table of tables) {
      for (const id of ids) add(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).all(id));
      const cols = columns.get(table);
      const reverse = [];
      if (cols.has('fallback_from')) reverse.push('fallback_from = ?');
      if (cols.has('metadata')) reverse.push("CAST(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.fallback_from') AS INTEGER) = ?");
      if (reverse.length) add(db.prepare(`SELECT * FROM ${table} WHERE ${reverse.join(' OR ')}`).all(...reverse.map(() => Number(row.id))));
    }
  }
  if (roots.length > 1) {
    const outcomes = roots.map(row => resolvePromptOutcomeRow({ row, rows }));
    if (outcomes.some(outcome => outcome.error || outcome.successorQueueRowId)
        || new Set(outcomes.map(outcome => rowId(outcome.row))).size !== 1) {
      throw new Error('conflicting numbered dependency roots');
    }
  }
  return [...rows.values()];
}

export function dependencyOutcomeFingerprint(rows) {
  const text = value => {
    const normalized = String(value ?? '').trim();
    return normalized || null;
  };
  const lower = value => text(value)?.toLowerCase() ?? null;
  const identifier = value => {
    const normalized = Number(value);
    return Number.isSafeInteger(normalized) && normalized > 0 ? normalized : null;
  };
  const identity = (Array.isArray(rows) ? rows : []).map(row => ({
    queueRowId: rowId(row),
    project: project(row),
    promptNumber: lower(row.prompt_number ?? row.promptNumber),
    launchAttemptId: text(row.launch_attempt_id ?? row.launchAttemptId),
    status: lower(row.status),
    verdict: lower(row.verdict),
    reportStatus: lower(row.report_status ?? row.reportStatus),
    terminalReasonState: terminalReasonState(row),
    reportedCommitHash: lower(row.reported_commit_hash ?? row.reportedCommitHash),
    runCommitHash: lower(row.run_commit_hash ?? row.runCommitHash),
    integratedCommitHash: lower(row.integrated_commit_hash ?? row.integratedCommitHash),
    integrationMethod: lower(row.integration_method ?? row.integrationMethod),
    commitVerifiedHash: lower(row.commit_verified_hash ?? row.commitVerifiedHash),
    replacedByQueueId: identifier(row.replaced_by_queue_id ?? row.replacedByQueueId),
    retryOfQueueId: identifier(row.retry_of_queue_id ?? row.retryOfQueueId),
    parentQueueRowId: identifier(row.parent_queue_row_id ?? row.parentQueueRowId),
    sourceQueueId: identifier(row.source_queue_id ?? row.sourceQueueId),
    resumedFromId: identifier(row.resumed_from_id ?? row.resumedFromId),
    fallbackFrom: identifier(row.fallback_from ?? row.fallbackFrom),
    metadataFallbackTo: identifier(metadata(row).fallback_to),
    metadataFallbackFrom: identifier(metadata(row).fallback_from),
    authoritativePromptNumber: lower(row.authoritative_prompt_number ?? row.authoritativePromptNumber),
    rootQueueRowId: identifier(row.root_queue_row_id ?? row.rootQueueRowId),
    runToken: text(metadata(row).worktreeRunOwnership?.runToken),
  })).sort((left, right) => (left.queueRowId ?? 0) - (right.queueRowId ?? 0));
  return JSON.stringify(identity);
}

/** Return field names only, so launch diagnostics can explain an identity race
 * without logging commit hashes, run tokens, or any other stored values.
 */
export function dependencyOutcomeChangedFields(beforeFingerprint, afterFingerprint) {
  let before = [];
  let after = [];
  try { before = JSON.parse(String(beforeFingerprint || '[]')); } catch { return ['identity']; }
  try { after = JSON.parse(String(afterFingerprint || '[]')); } catch { return ['identity']; }
  if (!Array.isArray(before) || !Array.isArray(after)) return ['identity'];
  const fields = new Set();
  const count = Math.max(before.length, after.length);
  for (let index = 0; index < count; index += 1) {
    const prior = before[index];
    const current = after[index];
    if (!prior || !current || typeof prior !== 'object' || typeof current !== 'object') {
      fields.add('queueRowId');
      continue;
    }
    for (const field of new Set([...Object.keys(prior), ...Object.keys(current)])) {
      if (JSON.stringify(prior[field] ?? null) !== JSON.stringify(current[field] ?? null)) fields.add(field);
    }
  }
  return [...fields].sort();
}
