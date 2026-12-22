import { createHash } from 'node:crypto';

export const COMPLETION_PROJECTION_ALGORITHM_VERSION = 13;
export const COMPLETION_PROJECTION_MAX_UNITS_PER_DRAIN = 50;
const COMPLETION_PROJECTION_VALIDATION_CHUNK_SIZE = 50;

export function shouldRunCompletionProjectionVersionAudit({
  cachedAlgorithmVersion = 0,
  persistedAlgorithmVersion = 0,
  hasScopedWork = false,
  expectedAlgorithmVersion = COMPLETION_PROJECTION_ALGORITHM_VERSION,
} = {}) {
  if (Number(cachedAlgorithmVersion || 0) === Number(expectedAlgorithmVersion)) return false;
  // A transiently missing/stale serving snapshot is not proof that all rows
  // need re-derivation. If the durable row cache is already current and this
  // invalidation names rows or commits, the bounded pass can republish the
  // snapshot after applying only that scoped work.
  if (hasScopedWork && Number(persistedAlgorithmVersion || 0) === Number(expectedAlgorithmVersion)) return false;
  return true;
}

const VERDICT_ROW_FIELDS = Object.freeze([
  'id',
  'prompt_number',
  'launch_attempt_id',
  'status',
  'verdict',
  'verdict_source',
  'model',
  'metadata',
  'report_summary',
  'report_status',
  'content',
  'started_at',
  'completed_at',
  'updated_at',
  'expected_outcome',
  'outcome_paths',
  'error',
  'terminal_reason',
  'reported_commit_hash',
  'commit_verified_hash',
  'has_verified_owned_task_commit',
  'sandbox_session_id',
]);

const JSON_FIELDS = new Set([
  'metadata',
  'outcome_paths',
  'terminal_reason',
]);

const SELF_AUTHORED_SOURCES = new Set([
  'completion-projection',
  'completion-projection-cache',
  'projection-worker',
]);

const SELF_AUTHORED_REASONS = new Set([
  'projection-output-write',
  'projection-cache-write',
  'projection-bookkeeping-write',
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}

function normalizeCommitHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(hash) ? hash : null;
}

function normalizePromptIdentifier(value) {
  const identifier = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
  return identifier || null;
}

function parsePromptIdentifier(message) {
  const subject = String(message || '').split(/\r?\n/, 1)[0];
  const match = subject.match(/#(\d+[a-z]?)(?![\w-])/i);
  return match ? normalizePromptIdentifier(match[1]) : null;
}

function normalizeJsonValue(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  try { return JSON.parse(trimmed); } catch { return value; }
}

function canonicalize(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = canonicalize(value[key]);
    return result;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return value;
}

export function canonicalProjectionRow(row = {}) {
  const result = {};
  for (const field of VERDICT_ROW_FIELDS) {
    const value = row[field] ?? null;
    result[field] = canonicalize(JSON_FIELDS.has(field) ? normalizeJsonValue(value) : value);
  }
  return result;
}

export function canonicalProjectionInputHash(row, resolvedCommitIds = [], {
  algorithmVersion = COMPLETION_PROJECTION_ALGORITHM_VERSION,
} = {}) {
  const commits = [...new Set((resolvedCommitIds || [])
    .map(normalizeCommitHash)
    .filter(Boolean))]
    .sort();
  const input = canonicalize({
    algorithmVersion,
    row: canonicalProjectionRow(row),
    resolvedCommitIds: commits,
  });
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function projectionOutputHash(output) {
  return createHash('sha256').update(JSON.stringify(canonicalize(output))).digest('hex');
}

export function ensureCompletionProjectionIncrementalSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS completion_projection_row_cache (
      project TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      algorithm_version INTEGER NOT NULL,
      input_hash TEXT NOT NULL,
      output_hash TEXT NOT NULL,
      output_json TEXT NOT NULL,
      derived_at TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project, row_id)
    );
    CREATE INDEX IF NOT EXISTS idx_completion_projection_row_version
      ON completion_projection_row_cache(project, algorithm_version);

    CREATE TABLE IF NOT EXISTS completion_projection_commit_facts (
      project TEXT NOT NULL,
      commit_hash TEXT NOT NULL,
      reachable_from_head INTEGER,
      subject TEXT,
      body TEXT,
      files_json TEXT,
      run_ids_json TEXT,
      committed_at TEXT,
      computed_at_epoch INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project, commit_hash)
    );

    CREATE TABLE IF NOT EXISTS completion_projection_commit_rows (
      project TEXT NOT NULL,
      commit_hash TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY (project, commit_hash, row_id, source)
    );
    CREATE INDEX IF NOT EXISTS idx_completion_projection_commit_rows_row
      ON completion_projection_commit_rows(project, row_id);

    CREATE TABLE IF NOT EXISTS completion_projection_prompt_rows (
      project TEXT NOT NULL,
      prompt_identifier TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY (project, prompt_identifier, row_id, source)
    );
    CREATE INDEX IF NOT EXISTS idx_completion_projection_prompt_rows_row
      ON completion_projection_prompt_rows(project, row_id);

    CREATE TABLE IF NOT EXISTS completion_projection_state (
      project TEXT PRIMARY KEY,
      active_generation INTEGER NOT NULL DEFAULT 0,
      audit_epoch INTEGER NOT NULL DEFAULT 0,
      algorithm_version INTEGER NOT NULL,
      last_complete_output_hash TEXT,
      last_pass_json TEXT,
      maintenance_required INTEGER NOT NULL DEFAULT 0,
      pending_generation INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS completion_projection_pending (
      project TEXT NOT NULL,
      kind TEXT NOT NULL,
      value TEXT NOT NULL,
      generation INTEGER NOT NULL,
      reason TEXT,
      PRIMARY KEY (project, kind, value)
    );
    CREATE INDEX IF NOT EXISTS idx_completion_projection_pending_generation
      ON completion_projection_pending(project, generation);
  `);
  const factColumns = db.prepare('PRAGMA table_info(completion_projection_commit_facts)').all();
  if (!factColumns.some(column => column.name === 'run_ids_json')) {
    db.exec('ALTER TABLE completion_projection_commit_facts ADD COLUMN run_ids_json TEXT');
  }
  const stateColumns = new Set(db.prepare('PRAGMA table_info(completion_projection_state)').all().map(row => row.name));
  if (!stateColumns.has('pending_generation')) {
    db.exec('ALTER TABLE completion_projection_state ADD COLUMN pending_generation INTEGER NOT NULL DEFAULT 0');
  }
  return true;
}

export function journalCompletionProjectionInvalidation(liveDb, descriptor) {
  ensureCompletionProjectionIncrementalSchema(liveDb);
  const tx = liveDb.transaction(() => {
    liveDb.prepare(`
      INSERT INTO completion_projection_state
        (project,active_generation,audit_epoch,algorithm_version,maintenance_required,pending_generation)
      VALUES (?,0,0,?,0,0)
      ON CONFLICT(project) DO NOTHING
    `).run(descriptor.project, COMPLETION_PROJECTION_ALGORITHM_VERSION);
    liveDb.prepare(`
      UPDATE completion_projection_state
         SET pending_generation=pending_generation+1
       WHERE project=?
    `).run(descriptor.project);
    const generation = Number(liveDb.prepare(`
      SELECT pending_generation FROM completion_projection_state WHERE project=?
    `).get(descriptor.project)?.pending_generation || 0);
    const insert = liveDb.prepare(`
      INSERT INTO completion_projection_pending(project,kind,value,generation,reason)
      VALUES (?,?,?,?,?)
      ON CONFLICT(project,kind,value) DO UPDATE SET
        generation=MAX(generation,excluded.generation),
        reason=CASE WHEN completion_projection_pending.reason='completion-registration'
          THEN completion_projection_pending.reason ELSE excluded.reason END
    `);
    for (const rowId of descriptor.rowIds || []) {
      insert.run(descriptor.project, 'row', String(rowId), generation, descriptor.reason || null);
    }
    for (const hash of descriptor.commitHashes || []) {
      insert.run(descriptor.project, 'commit', String(hash).toLowerCase(), generation, descriptor.reason || null);
    }
    if (descriptor.fullAudit) {
      insert.run(descriptor.project, 'audit', 'full', generation, descriptor.reason || null);
    }
    if (descriptor.snapshotRefresh) {
      insert.run(descriptor.project, 'snapshot', 'completion-log-family', generation, descriptor.reason || null);
    }
    return generation;
  });
  return tx();
}

function insertPromptIndex(db, project, identifier, rowId, source) {
  const normalized = normalizePromptIdentifier(identifier);
  if (!normalized || rowId == null) return;
  db.prepare(`
    INSERT OR IGNORE INTO completion_projection_prompt_rows
      (project, prompt_identifier, row_id, source)
    VALUES (?, ?, ?, ?)
  `).run(project, normalized, rowId, source);
}

function insertCommitIndex(db, project, hash, rowId, source) {
  const normalized = normalizeCommitHash(hash);
  if (!normalized || rowId == null) return;
  db.prepare(`
    INSERT OR IGNORE INTO completion_projection_commit_rows
      (project, commit_hash, row_id, source)
    VALUES (?, ?, ?, ?)
  `).run(project, normalized, rowId, source);
}

export function refreshProjectionReverseIndexes(db, project, { rowIds = null } = {}) {
  ensureCompletionProjectionIncrementalSchema(db);
  const ids = [...new Set((rowIds || []).map(Number).filter(Number.isSafeInteger))];
  const filter = ids.length ? ` AND id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids.length ? [project, ...ids] : [project];
  const rows = db.prepare(`
    SELECT id, prompt_number, reported_commit_hash, commit_verified_hash
      FROM prompts WHERE project = ?${filter}
  `).all(...args);

  const tx = db.transaction(() => {
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      db.prepare(`DELETE FROM completion_projection_prompt_rows WHERE project=? AND row_id IN (${placeholders})`)
        .run(project, ...ids);
      db.prepare(`DELETE FROM completion_projection_commit_rows WHERE project=? AND row_id IN (${placeholders})`)
        .run(project, ...ids);
    } else {
      db.prepare('DELETE FROM completion_projection_prompt_rows WHERE project=?').run(project);
      db.prepare('DELETE FROM completion_projection_commit_rows WHERE project=?').run(project);
    }

    for (const row of rows) {
      insertPromptIndex(db, project, row.prompt_number, row.id, 'prompt-row');
      insertCommitIndex(db, project, row.commit_verified_hash, row.id, 'prompt-verified');
      insertCommitIndex(db, project, row.reported_commit_hash, row.id, 'prompt-reported');
    }

    if (tableExists(db, 'prompt_commit_ownership')) {
      const ownershipFilter = ids.length ? ` AND queue_row_id IN (${ids.map(() => '?').join(',')})` : '';
      const ownership = db.prepare(`
        SELECT commit_hash, queue_row_id
          FROM prompt_commit_ownership
         WHERE project = ? AND COALESCE(is_task_commit, 1) = 1${ownershipFilter}
      `).all(project, ...ids);
      for (const item of ownership) {
        if (!ids.length || ids.includes(Number(item.queue_row_id))) {
          insertCommitIndex(db, project, item.commit_hash, item.queue_row_id, 'ownership');
        }
      }
    }

    if (tableExists(db, 'prompt_run_ledger')) {
      const ledgerFilter = ids.length ? ` AND queue_row_id IN (${ids.map(() => '?').join(',')})` : '';
      const ledger = db.prepare(`
        SELECT queue_row_id, prompt_number, attributed_commit
          FROM prompt_run_ledger WHERE project = ?${ledgerFilter}
      `).all(project, ...ids);
      for (const item of ledger) {
        if (!ids.length || ids.includes(Number(item.queue_row_id))) {
          insertPromptIndex(db, project, item.prompt_number, item.queue_row_id, 'run-ledger');
          insertCommitIndex(db, project, item.attributed_commit, item.queue_row_id, 'run-ledger');
        }
      }
    }

    if (tableExists(db, 'completion_registrations')) {
      const registrationFilter = ids.length ? ` AND queue_row_id IN (${ids.map(() => '?').join(',')})` : '';
      const registrations = db.prepare(`
        SELECT queue_row_id, prompt_label, commit_hash
          FROM completion_registrations
         WHERE project = ? AND queue_row_id IS NOT NULL${registrationFilter}
      `).all(project, ...ids);
      for (const item of registrations) {
        if (!ids.length || ids.includes(Number(item.queue_row_id))) {
          insertPromptIndex(db, project, item.prompt_label, item.queue_row_id, 'registration');
          insertCommitIndex(db, project, item.commit_hash, item.queue_row_id, 'registration');
        }
      }
    }
  });
  tx();
  return { rowsIndexed: rows.length };
}

function addRowIdsFromQuery(db, rowIds, sql, args) {
  for (const row of db.prepare(sql).all(...args)) {
    const rowId = Number(row.row_id);
    if (Number.isSafeInteger(rowId)) rowIds.add(rowId);
  }
}

function candidateReverseIndexRowIds(db, project, hashes, identifiers) {
  const rowIds = new Set();
  if (hashes.length) {
    const values = hashes.map(() => '?').join(',');
    addRowIdsFromQuery(db, rowIds, `
      SELECT DISTINCT row_id
        FROM completion_projection_commit_rows
       WHERE project=? AND commit_hash IN (${values})
    `, [project, ...hashes]);
    addRowIdsFromQuery(db, rowIds, `
      SELECT id AS row_id
        FROM prompts
       WHERE project=? AND LOWER(TRIM(reported_commit_hash)) IN (${values})
    `, [project, ...hashes]);
    addRowIdsFromQuery(db, rowIds, `
      SELECT id AS row_id
        FROM prompts
       WHERE project=? AND LOWER(TRIM(commit_verified_hash)) IN (${values})
    `, [project, ...hashes]);
    if (tableExists(db, 'prompt_commit_ownership')) {
      addRowIdsFromQuery(db, rowIds, `
        SELECT queue_row_id AS row_id
          FROM prompt_commit_ownership
         WHERE project=? AND COALESCE(is_task_commit, 1)=1
           AND LOWER(TRIM(commit_hash)) IN (${values})
      `, [project, ...hashes]);
    }
    if (tableExists(db, 'prompt_run_ledger')) {
      addRowIdsFromQuery(db, rowIds, `
        SELECT queue_row_id AS row_id
          FROM prompt_run_ledger
         WHERE project=? AND LOWER(TRIM(attributed_commit)) IN (${values})
      `, [project, ...hashes]);
    }
    if (tableExists(db, 'completion_registrations')) {
      addRowIdsFromQuery(db, rowIds, `
        SELECT queue_row_id AS row_id
          FROM completion_registrations
         WHERE project=? AND queue_row_id IS NOT NULL
           AND LOWER(TRIM(commit_hash)) IN (${values})
      `, [project, ...hashes]);
    }
  }

  if (identifiers.length) {
    const values = identifiers.map(() => '?').join(',');
    const normalized = column => `LOWER(CASE WHEN SUBSTR(TRIM(${column}),1,1)='#' THEN SUBSTR(TRIM(${column}),2) ELSE TRIM(${column}) END)`;
    addRowIdsFromQuery(db, rowIds, `
      SELECT DISTINCT row_id
        FROM completion_projection_prompt_rows
       WHERE project=? AND prompt_identifier IN (${values})
    `, [project, ...identifiers]);
    addRowIdsFromQuery(db, rowIds, `
      SELECT id AS row_id
        FROM prompts
       WHERE project=? AND ${normalized('prompt_number')} IN (${values})
    `, [project, ...identifiers]);
    if (tableExists(db, 'prompt_run_ledger')) {
      addRowIdsFromQuery(db, rowIds, `
        SELECT queue_row_id AS row_id
          FROM prompt_run_ledger
         WHERE project=? AND ${normalized('prompt_number')} IN (${values})
      `, [project, ...identifiers]);
    }
    if (tableExists(db, 'completion_registrations')) {
      addRowIdsFromQuery(db, rowIds, `
        SELECT queue_row_id AS row_id
          FROM completion_registrations
         WHERE project=? AND queue_row_id IS NOT NULL
           AND ${normalized('prompt_label')} IN (${values})
      `, [project, ...identifiers]);
    }
  }
  return [...rowIds].sort((a, b) => a - b);
}

export function collectProjectionCandidates(db, { project, commits = [] } = {}) {
  ensureCompletionProjectionIncrementalSchema(db);
  const hashes = [...new Set((commits || []).map(commit => normalizeCommitHash(commit?.hash)).filter(Boolean))];
  const identifiers = [...new Set((commits || []).map(commit => parsePromptIdentifier(commit?.message)).filter(Boolean))];
  // Include both current authoritative matches and old reverse-index matches.
  // The latter makes a changed row self-healing: its stale mapping is deleted
  // even when the new source value no longer matches the requested commit.
  const candidateRowIds = candidateReverseIndexRowIds(db, project, hashes, identifiers);
  if (candidateRowIds.length) {
    refreshProjectionReverseIndexes(db, project, { rowIds: candidateRowIds });
  }
  const rowIds = new Set();
  const unknownCommitHashes = [];
  const sources = {};
  const selectCommitRows = db.prepare(`
    SELECT row_id, source FROM completion_projection_commit_rows
     WHERE project=? AND commit_hash=?
     ORDER BY CASE source
       WHEN 'ownership' THEN 0
       WHEN 'run-ledger' THEN 1
       WHEN 'registration' THEN 2
       ELSE 3 END, row_id
  `);
  const selectPromptRows = db.prepare(`
    SELECT row_id FROM completion_projection_prompt_rows
     WHERE project=? AND prompt_identifier=? ORDER BY row_id
  `);

  for (const commit of commits || []) {
    const hash = normalizeCommitHash(commit?.hash);
    if (!hash) continue;
    const authoritative = selectCommitRows.all(project, hash);
    if (authoritative.length) {
      for (const row of authoritative) rowIds.add(Number(row.row_id));
      sources[hash] = 'authoritative';
    }
    const identifier = parsePromptIdentifier(commit?.message);
    const parsedRows = identifier ? selectPromptRows.all(project, identifier) : [];
    if (parsedRows.length) {
      for (const row of parsedRows) rowIds.add(Number(row.row_id));
      if (!sources[hash]) sources[hash] = 'message-additive';
    }
    if (!authoritative.length && !parsedRows.length) unknownCommitHashes.push(hash);
  }
  return {
    rowIds: [...rowIds].sort((a, b) => a - b),
    unknownCommitHashes: [...new Set(unknownCommitHashes)].sort(),
    sources,
  };
}

export function upsertProjectionRowCache(db, {
  project,
  rowId,
  algorithmVersion = COMPLETION_PROJECTION_ALGORITHM_VERSION,
  inputHash = null,
  output = null,
  derivedAt = new Date().toISOString(),
  generation = 0,
  deleted = false,
} = {}) {
  ensureCompletionProjectionIncrementalSchema(db);
  const tx = db.transaction(() => {
    if (deleted) {
      db.prepare('DELETE FROM completion_projection_row_cache WHERE project=? AND row_id=?').run(project, rowId);
      db.prepare('DELETE FROM completion_projection_commit_rows WHERE project=? AND row_id=?').run(project, rowId);
      db.prepare('DELETE FROM completion_projection_prompt_rows WHERE project=? AND row_id=?').run(project, rowId);
      return { deleted: true, rowId };
    }
    const outputHash = projectionOutputHash(output);
    db.prepare(`
      INSERT INTO completion_projection_row_cache
        (project,row_id,algorithm_version,input_hash,output_hash,output_json,derived_at,generation)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(project,row_id) DO UPDATE SET
        algorithm_version=excluded.algorithm_version,
        input_hash=excluded.input_hash,
        output_hash=excluded.output_hash,
        output_json=excluded.output_json,
        derived_at=excluded.derived_at,
        generation=excluded.generation
    `).run(
      project,
      rowId,
      algorithmVersion,
      inputHash,
      outputHash,
      JSON.stringify(output),
      derivedAt,
      generation,
    );
    return { rowId, algorithmVersion, inputHash, outputHash, derivedAt, generation };
  });
  return tx();
}

export function currentProjectionInputHashForRow(db, project, rowId, {
  algorithmVersion = COMPLETION_PROJECTION_ALGORITHM_VERSION,
} = {}) {
  ensureCompletionProjectionIncrementalSchema(db);
  const row = db.prepare('SELECT * FROM prompts WHERE project=? AND id=?').get(project, rowId);
  if (!row) return null;
  refreshProjectionReverseIndexes(db, project, { rowIds: [rowId] });
  const commits = db.prepare(`
    SELECT DISTINCT commit_hash
      FROM completion_projection_commit_rows
     WHERE project=? AND row_id=?
     ORDER BY commit_hash
  `).all(project, rowId).map(item => item.commit_hash);
  return canonicalProjectionInputHash(row, commits, { algorithmVersion });
}

export async function applyProjectionRowsChunked(db, project, rows, {
  algorithmVersion = COMPLETION_PROJECTION_ALGORITHM_VERSION,
  generation = 0,
  chunkSize = 50,
  onChunk = null,
} = {}) {
  ensureCompletionProjectionIncrementalSchema(db);
  const list = Array.isArray(rows) ? rows : [];
  const size = Math.max(1, Number(chunkSize) || 50);
  let applied = 0;
  let maxChunkMs = 0;
  const upsert = db.prepare(`
    INSERT INTO completion_projection_row_cache
      (project,row_id,algorithm_version,input_hash,output_hash,output_json,derived_at,generation)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(project,row_id) DO UPDATE SET
      algorithm_version=excluded.algorithm_version,
      input_hash=excluded.input_hash,
      output_hash=excluded.output_hash,
      output_json=excluded.output_json,
      derived_at=excluded.derived_at,
      generation=excluded.generation
  `);
  const deleteCache = db.prepare('DELETE FROM completion_projection_row_cache WHERE project=? AND row_id=?');
  const deleteCommits = db.prepare('DELETE FROM completion_projection_commit_rows WHERE project=? AND row_id=?');
  const deletePrompts = db.prepare('DELETE FROM completion_projection_prompt_rows WHERE project=? AND row_id=?');
  for (let offset = 0; offset < list.length; offset += size) {
    const chunk = list.slice(offset, offset + size);
    const chunkStarted = performance.now();
    const tx = db.transaction(() => {
      for (const row of chunk) {
        if (row.deleted === true) {
          deleteCache.run(project, row.rowId);
          deleteCommits.run(project, row.rowId);
          deletePrompts.run(project, row.rowId);
          continue;
        }
        const output = row.output ?? null;
        upsert.run(
          project,
          row.rowId,
          algorithmVersion,
          row.inputHash,
          projectionOutputHash(output),
          JSON.stringify(output),
          row.derivedAt || new Date().toISOString(),
          generation,
        );
      }
    });
    tx();
    maxChunkMs = Math.max(maxChunkMs, performance.now() - chunkStarted);
    applied += chunk.length;
    if (typeof onChunk === 'function') onChunk({ applied, total: list.length });
    if (offset + size < list.length) await new Promise(resolve => setImmediate(resolve));
  }
  return { applied, maxChunkMs };
}

function mergeDescriptors(target, descriptor) {
  const incomingProject = String(descriptor.project || '').trim() || null;
  if (target.project && incomingProject && target.project !== incomingProject) {
    throw new Error(`completion projection descriptor project mismatch: ${target.project} != ${incomingProject}`);
  }
  target.project = target.project || incomingProject;
  for (const id of descriptor.rowIds || []) {
    const number = Number(id);
    if (Number.isSafeInteger(number) && number > 0) target.rowIds.add(number);
  }
  for (const hash of descriptor.commitHashes || []) {
    const normalized = normalizeCommitHash(hash);
    if (normalized) target.commitHashes.add(normalized);
  }
  if (descriptor.fullAudit) target.fullAudit = true;
  if (descriptor.snapshotRefresh) target.snapshotRefresh = true;
  if (descriptor.historyMovement) target.historyMovement = descriptor.historyMovement;
  if (descriptor.baseHead) target.baseHead = String(descriptor.baseHead);
  if (descriptor.head) target.head = String(descriptor.head);
  target.invalidationGeneration = Math.max(
    Number(target.invalidationGeneration || 0),
    Number(descriptor.invalidationGeneration || 0),
  );
  if (descriptor.reason) target.reasons.add(String(descriptor.reason));
  const causalCandidates = [
    descriptor.mutationId,
    descriptor.causalId,
    ...(Array.isArray(descriptor.causalIds) ? descriptor.causalIds : []),
  ];
  for (const candidate of causalCandidates) {
    const id = String(candidate || '').trim();
    if (!id || target.causalIds.size >= 16) continue;
    target.causalIds.add(id.slice(0, 160));
  }
  if (!target.mutationId && descriptor.mutationId) {
    target.mutationId = String(descriptor.mutationId).slice(0, 160);
  }
  const causalStartedAtMs = Number(descriptor.causalStartedAtMs);
  if (Number.isFinite(causalStartedAtMs)) {
    target.causalStartedAtMs = Number.isFinite(target.causalStartedAtMs)
      ? Math.min(target.causalStartedAtMs, causalStartedAtMs)
      : causalStartedAtMs;
  }
}

function emptyPending(project = null) {
  return {
    project: String(project || '').trim() || null,
    rowIds: new Set(),
    commitHashes: new Set(),
    reasons: new Set(),
    causalIds: new Set(),
    mutationId: null,
    causalStartedAtMs: null,
    fullAudit: false,
    snapshotRefresh: false,
    historyMovement: null,
    baseHead: null,
    head: null,
    invalidationGeneration: 0,
  };
}

function hasWork(pending) {
  return pending.fullAudit || pending.snapshotRefresh || pending.rowIds.size > 0 || pending.commitHashes.size > 0;
}

function pendingUnitCount(pending) {
  return pending.rowIds.size + pending.commitHashes.size + (pending.snapshotRefresh ? 1 : 0);
}

function freezeBatch(pending, { maxUnits = Infinity } = {}) {
  const limit = Math.max(1, Number(maxUnits) || 1);
  // A full audit is already delegated to the projection worker. Keep it atomic
  // rather than silently changing its consistency contract; normal deferred
  // row/commit work below is deliberately sliced before every worker pass.
  const rowIds = [...pending.rowIds].sort((a, b) => a - b);
  const commitHashes = [...pending.commitHashes].sort();
  const selectedRows = pending.fullAudit ? rowIds : rowIds.slice(0, limit);
  const remaining = Math.max(0, limit - selectedRows.length);
  const selectedCommits = pending.fullAudit ? commitHashes : commitHashes.slice(0, remaining);
  return Object.freeze({
    project: pending.project,
    rowIds: Object.freeze(selectedRows),
    commitHashes: Object.freeze(selectedCommits),
    reasons: Object.freeze([...pending.reasons].sort()),
    causalIds: Object.freeze([...pending.causalIds]),
    mutationId: pending.mutationId,
    causalStartedAtMs: pending.causalStartedAtMs,
    fullAudit: pending.fullAudit,
    snapshotRefresh: pending.snapshotRefresh,
    historyMovement: pending.historyMovement,
    baseHead: pending.baseHead,
    head: pending.head,
    invalidationGeneration: pending.invalidationGeneration,
  });
}

function removeBatchFromPending(pending, batch) {
  for (const rowId of batch.rowIds) pending.rowIds.delete(rowId);
  for (const hash of batch.commitHashes) pending.commitHashes.delete(hash);
  if (batch.fullAudit) pending.fullAudit = false;
  if (batch.snapshotRefresh) pending.snapshotRefresh = false;
  // Metadata describes the coalesced invalidation, not a unit of work. It is
  // retained for residual chunks so every slice remains attributable.
  return pending;
}

export class CompletionProjectionDeltaController {
  constructor({
    derive,
    currentInputHash,
    apply,
    onRepeatedFailure = null,
    onPass = null,
    admit = null,
    onDeferred = null,
    retryDelayMs = 100,
    coalesceDelayMs = 25,
    maxRetryDelayMs = 60_000,
    maxFailuresBeforeAudit = 3,
    maxUnitsPerDrain = COMPLETION_PROJECTION_MAX_UNITS_PER_DRAIN,
  } = {}) {
    if (typeof derive !== 'function') throw new TypeError('derive callback is required');
    if (typeof currentInputHash !== 'function') throw new TypeError('currentInputHash callback is required');
    if (typeof apply !== 'function') throw new TypeError('apply callback is required');
    this.derive = derive;
    this.currentInputHash = currentInputHash;
    this.apply = apply;
    this.onRepeatedFailure = onRepeatedFailure;
    this.onPass = onPass;
    this.admit = typeof admit === 'function' ? admit : null;
    this.onDeferred = typeof onDeferred === 'function' ? onDeferred : null;
    this.retryDelayMs = Math.max(0, Number(retryDelayMs) || 0);
    this.coalesceDelayMs = Math.max(0, Number(coalesceDelayMs) || 0);
    this.maxRetryDelayMs = Math.max(this.retryDelayMs, Number(maxRetryDelayMs) || 60_000);
    this.maxFailuresBeforeAudit = Math.max(1, Number(maxFailuresBeforeAudit) || 3);
    this.maxUnitsPerDrain = Math.max(1, Number(maxUnitsPerDrain) || COMPLETION_PROJECTION_MAX_UNITS_PER_DRAIN);
    // `pending` remains the public compatibility view for the first/default
    // bucket. Additional projects wait in insertion-ordered buckets so the one
    // worker stays serialized without ever mixing project-scoped identities.
    this.pending = emptyPending();
    this.pendingByProject = new Map();
    this.active = false;
    this.retryTimer = null;
    this.retryTimerDueAt = null;
    this.failureCountByProject = new Map();
    this.retryNotBeforeByProject = new Map();
    this.drainTimer = null;
    this.admissionTimer = null;
    this.admissionTimerDueAt = null;
    this.lastDeferral = null;
    this.failureCount = 0;
    this.telemetry = [];
    this.idleWaiters = [];
    this.stopped = false;
  }

  invalidate(descriptor = {}) {
    if (this.stopped) return false;
    if (SELF_AUTHORED_SOURCES.has(String(descriptor.source || ''))
      || SELF_AUTHORED_REASONS.has(String(descriptor.reason || ''))) return false;
    const pending = this._mergePendingDescriptor(descriptor);
    if (!pending || !hasWork(pending)) return false;
    if (!this.active) this._scheduleDrain();
    return true;
  }

  notifyAdmissionChanged() {
    if (this.stopped || this.active || !this._hasPendingWork()) return false;
    void this._drain();
    return true;
  }

  _mergePendingDescriptor(descriptor = {}) {
    const project = String(descriptor.project || '').trim() || null;
    if (!hasWork(this.pending)) {
      this.pending = emptyPending(project);
      mergeDescriptors(this.pending, descriptor);
      return this.pending;
    }
    if (!this.pending.project || !project || this.pending.project === project) {
      mergeDescriptors(this.pending, descriptor);
      return this.pending;
    }
    let bucket = this.pendingByProject.get(project);
    if (!bucket) {
      bucket = emptyPending(project);
      this.pendingByProject.set(project, bucket);
    }
    mergeDescriptors(bucket, descriptor);
    return bucket;
  }

  _promoteNextPending() {
    if (hasWork(this.pending)) return this.pending;
    this.pending = emptyPending();
    for (const [project, bucket] of this.pendingByProject) {
      this.pendingByProject.delete(project);
      if (!hasWork(bucket)) continue;
      this.pending = bucket;
      return bucket;
    }
    return this.pending;
  }

  _hasPendingWork() {
    if (hasWork(this.pending)) return true;
    for (const bucket of this.pendingByProject.values()) {
      if (hasWork(bucket)) return true;
    }
    return false;
  }

  _pendingCount() {
    let count = pendingUnitCount(this.pending);
    for (const bucket of this.pendingByProject.values()) count += pendingUnitCount(bucket);
    return count;
  }

  _pendingProjects() {
    const projects = [];
    if (hasWork(this.pending) && this.pending.project) projects.push(this.pending.project);
    for (const [project, bucket] of this.pendingByProject) {
      if (hasWork(bucket)) projects.push(project);
    }
    return projects;
  }

  _retryProjectKey(project) {
    return String(project || '').trim() || '__default__';
  }

  _isPendingEligible(pending, now = Date.now()) {
    if (!hasWork(pending)) return false;
    const retryAt = Number(this.retryNotBeforeByProject.get(this._retryProjectKey(pending.project)) || 0);
    return retryAt <= now;
  }

  _hasEligiblePendingWork(now = Date.now()) {
    if (this._isPendingEligible(this.pending, now)) return true;
    for (const bucket of this.pendingByProject.values()) {
      if (this._isPendingEligible(bucket, now)) return true;
    }
    return false;
  }

  _selectNextEligiblePending(now = Date.now()) {
    if (this._isPendingEligible(this.pending, now)) return this.pending;
    let selectedProject = null;
    let selectedBucket = null;
    for (const [project, bucket] of this.pendingByProject) {
      if (!this._isPendingEligible(bucket, now)) continue;
      selectedProject = project;
      selectedBucket = bucket;
      break;
    }
    if (!selectedBucket) return null;
    this.pendingByProject.delete(selectedProject);
    const blocked = this.pending;
    if (hasWork(blocked) && blocked.project) this.pendingByProject.set(blocked.project, blocked);
    this.pending = selectedBucket;
    return selectedBucket;
  }

  _syncFailureCount() {
    this.failureCount = this.failureCountByProject.size
      ? Math.max(...this.failureCountByProject.values())
      : 0;
    return this.failureCount;
  }

  _recordProjectFailure(project) {
    const key = this._retryProjectKey(project);
    const failureCount = Number(this.failureCountByProject.get(key) || 0) + 1;
    this.failureCountByProject.set(key, failureCount);
    this._syncFailureCount();
    return failureCount;
  }

  _clearProjectFailure(project) {
    const key = this._retryProjectKey(project);
    this.failureCountByProject.delete(key);
    this.retryNotBeforeByProject.delete(key);
    this._syncFailureCount();
    this._scheduleRetryWake();
  }

  diagnostics() {
    const pendingProjects = this._pendingProjects();
    return {
      active: this.active,
      pendingCount: this._pendingCount(),
      pendingProjectCount: pendingProjects.length,
      pendingProjects: Object.freeze(pendingProjects),
      updatingText: this.active || !!this.drainTimer || this._hasPendingWork()
        ? 'Updating completion history in the background'
        : null,
      failureCount: this.failureCount,
      retryingProjectCount: this.retryNotBeforeByProject.size,
      pressureDeferred: !!this.lastDeferral && this._hasPendingWork(),
      admissionWakeAtMs: this.admissionTimerDueAt,
      lastDeferral: this.lastDeferral,
      lastPass: this.telemetry.at(-1) || null,
    };
  }

  whenIdle() {
    if (!this.active && !this.retryTimer && !this.drainTimer && !this.admissionTimer && !this._hasPendingWork()) return Promise.resolve();
    this.retryTimer?.ref?.();
    this.drainTimer?.ref?.();
    this.admissionTimer?.ref?.();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    if (this.admissionTimer) clearTimeout(this.admissionTimer);
    this.retryTimer = null;
    this.retryTimerDueAt = null;
    this.drainTimer = null;
    this.admissionTimer = null;
    this.admissionTimerDueAt = null;
    this.pending = emptyPending();
    this.pendingByProject.clear();
    this.failureCountByProject.clear();
    this.retryNotBeforeByProject.clear();
    this.failureCount = 0;
    this._resolveIdle();
  }

  _resolveIdle() {
    if (this.active || this.retryTimer || this.drainTimer || this.admissionTimer || this._hasPendingWork()) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  _restoreBatch(batch) {
    const pending = this._mergePendingDescriptor({
      project: batch.project,
      rowIds: batch.rowIds,
      commitHashes: batch.commitHashes,
      fullAudit: batch.fullAudit,
      snapshotRefresh: batch.snapshotRefresh,
      historyMovement: batch.historyMovement,
      baseHead: batch.baseHead,
      head: batch.head,
      invalidationGeneration: batch.invalidationGeneration,
      causalIds: batch.causalIds,
      mutationId: batch.mutationId,
      causalStartedAtMs: batch.causalStartedAtMs,
    });
    for (const reason of batch.reasons) pending.reasons.add(reason);
  }

  /**
   * Back off exponentially while a project keeps failing. The flat retry delay
   * meant a project whose derive step always throws re-ran every 100ms forever:
   * the orbit project logged 2,257 consecutive failures at 2-19s of work each,
   * which is enough CPU burn on its own to wedge the app and keep the HTTP
   * server from coming up. A failing project now yields instead of spinning,
   * while healthy projects keep draining. Each project's successful pass clears
   * only its own streak; another repository cannot reset a chronic failure.
   */
  _retryDelayForFailureCount(failureCount = this.failureCount) {
    const count = Math.max(0, Number(failureCount) || 0);
    if (count <= 1) return this.retryDelayMs;
    const backoff = this.retryDelayMs * (2 ** Math.min(count - 1, 12));
    return Math.min(backoff, this.maxRetryDelayMs);
  }

  _scheduleRetry(project = null, failureCount = this.failureCount) {
    if (this.stopped) return;
    const key = this._retryProjectKey(project);
    const retryAt = Date.now() + this._retryDelayForFailureCount(failureCount);
    this.retryNotBeforeByProject.set(key, retryAt);
    this._scheduleRetryWake();
  }

  _scheduleRetryWake() {
    if (this.stopped) return;
    let earliest = null;
    for (const retryAt of this.retryNotBeforeByProject.values()) {
      const value = Number(retryAt);
      if (!Number.isFinite(value)) continue;
      earliest = earliest == null ? value : Math.min(earliest, value);
    }
    if (earliest == null) {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.retryTimerDueAt = null;
      return;
    }
    if (this.retryTimer && this.retryTimerDueAt === earliest) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimerDueAt = earliest;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryTimerDueAt = null;
      const now = Date.now();
      for (const [key, retryAt] of this.retryNotBeforeByProject) {
        if (Number(retryAt) <= now) this.retryNotBeforeByProject.delete(key);
      }
      if (!this.active && this._hasEligiblePendingWork(now)) this._scheduleDrain();
      this._scheduleRetryWake();
      this._resolveIdle();
    }, Math.max(0, earliest - Date.now()));
    if (this.idleWaiters.length === 0) this.retryTimer.unref?.();
  }

  _scheduleDrain({ yieldToLoop = false } = {}) {
    if (this.stopped || this.active || this.drainTimer || this.admissionTimer || !this._hasPendingWork()) return;
    if (!this._hasEligiblePendingWork()) {
      this._scheduleRetryWake();
      return;
    }
    if (this.coalesceDelayMs === 0 && !yieldToLoop) {
      void this._drain();
      return;
    }
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      void this._drain();
    }, yieldToLoop ? 0 : this.coalesceDelayMs);
    if (this.idleWaiters.length === 0) this.drainTimer.unref?.();
  }

  _clearAdmissionTimer() {
    if (this.admissionTimer) clearTimeout(this.admissionTimer);
    this.admissionTimer = null;
    this.admissionTimerDueAt = null;
  }

  _scheduleAdmissionWake(decision) {
    if (decision?.waitForPressureSample === true) return;
    const explicitDueAt = decision?.retryAtMs == null ? null : Number(decision.retryAtMs);
    const retryAfterMs = decision?.retryAfterMs == null ? null : Number(decision.retryAfterMs);
    const dueAt = explicitDueAt != null && Number.isFinite(explicitDueAt)
      ? explicitDueAt
      : retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Date.now() + retryAfterMs
        : null;
    if (dueAt == null) return;
    if (this.admissionTimer && Number(this.admissionTimerDueAt) <= dueAt) return;
    this._clearAdmissionTimer();
    this.admissionTimerDueAt = dueAt;
    this.admissionTimer = setTimeout(() => {
      this.admissionTimer = null;
      this.admissionTimerDueAt = null;
      if (!this.active && this._hasPendingWork()) void this._drain();
      else this._resolveIdle();
    }, Math.max(0, dueAt - Date.now()));
    if (this.idleWaiters.length === 0) this.admissionTimer.unref?.();
  }

  async _drain() {
    if (this.stopped || this.active || !this._hasPendingWork()) return;
    this._promoteNextPending();
    if (!this._selectNextEligiblePending()) {
      this._scheduleRetryWake();
      return;
    }
    if (this.admit) {
      let decision = null;
      try { decision = this.admit(this.pending); } catch { decision = { run: true, reason: 'admission-error-fail-open' }; }
      if (decision?.run === false) {
        this.lastDeferral = Object.freeze({
          project: this.pending.project,
          reason: decision.pressureReason || decision.reason || 'background-pressure',
          retryAfterMs: Number(decision.retryAfterMs) || null,
          retryAtMs: Number(decision.retryAtMs) || null,
          waitForPressureSample: decision.waitForPressureSample === true,
          coalesced: decision.coalesced === true,
          waitedMs: Math.max(0, Number(decision.waitedMs) || 0),
          causalIds: Object.freeze([...this.pending.causalIds]),
        });
        if (!decision.coalesced) {
          try { this.onDeferred?.(this.lastDeferral); } catch { /* diagnostics cannot lose work */ }
        }
        this._scheduleAdmissionWake(decision);
        return;
      }
      this._clearAdmissionTimer();
      this.lastDeferral = null;
    }
    const batch = freezeBatch(this.pending, { maxUnits: this.maxUnitsPerDrain });
    removeBatchFromPending(this.pending, batch);
    if (!hasWork(this.pending)) this.pending = emptyPending();
    this._promoteNextPending();
    this.active = true;
    const started = performance.now();
    const pass = {
      project: batch.project,
      reasons: batch.reasons,
      causalIds: batch.causalIds,
      mutationId: batch.mutationId,
      causalStartedAtMs: batch.causalStartedAtMs,
      requestedRows: batch.rowIds.length,
      requestedCommits: batch.commitHashes.length,
      rowsRederived: 0,
      cacheHits: 0,
      uniqueCommitsInspected: 0,
      gitCallCount: 0,
      staleResultsDiscarded: 0,
      pendingCount: 0,
      durationMs: 0,
      applied: false,
    };
    try {
      const result = await this.derive(batch);
      const rows = Array.isArray(result?.rows) ? result.rows : [];
      pass.rowsRederived = rows.length;
      pass.cacheHits = Number(result?.telemetry?.cacheHits || 0);
      pass.uniqueCommitsInspected = Number(result?.telemetry?.uniqueCommitsInspected || 0);
      pass.gitCallCount = Number(result?.telemetry?.gitCallCount || 0);
      const valid = [];
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
        const row = rows[rowIndex];
        const current = await this.currentInputHash(row.rowId, batch.project);
        if (current !== row.inputHash) {
          pass.staleResultsDiscarded += 1;
          this._mergePendingDescriptor({
            project: batch.project,
            rowIds: [row.rowId],
            reason: 'stale-worker-result',
          });
        } else {
          valid.push(row);
        }
        if ((rowIndex + 1) % COMPLETION_PROJECTION_VALIDATION_CHUNK_SIZE === 0 && rowIndex + 1 < rows.length) {
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      if (valid.length || result?.commitFacts?.length || batch.commitHashes.length || batch.fullAudit || batch.snapshotRefresh) {
        await this.apply(valid, { batch, result });
      }
      pass.applied = true;
      this._clearProjectFailure(batch.project);
    } catch (error) {
      pass.error = String(error?.message || error);
      const projectFailureCount = this._recordProjectFailure(batch.project);
      if (!this.stopped) this._restoreBatch(batch);
      if (projectFailureCount >= this.maxFailuresBeforeAudit && typeof this.onRepeatedFailure === 'function') {
        try {
          await this.onRepeatedFailure({
            project: batch.project,
            batch,
            error,
            failureCount: projectFailureCount,
          });
        } catch { /* maintenance escalation cannot erase the retained batch */ }
      }
    } finally {
      pass.pendingCount = this._pendingCount();
      pass.durationMs = Math.max(0, performance.now() - started);
      this.telemetry.push(Object.freeze(pass));
      if (typeof this.onPass === 'function') {
        try { await this.onPass(pass); } catch { /* telemetry cannot change pass outcome */ }
      }
      this.active = false;
      if (!this.stopped && this._hasPendingWork()) {
        if (pass.error) this._scheduleRetry(batch.project, this.failureCountByProject.get(this._retryProjectKey(batch.project)) || 1);
        this._scheduleDrain({ yieldToLoop: true });
      } else {
        this._resolveIdle();
      }
    }
  }
}
