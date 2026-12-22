export const GIT_IMPORT_RECORD_TYPE = 'git-derived';
export const GIT_IMPORT_PARSE_KINDS = Object.freeze(['native-format', 'foreign-format']);
export const GIT_IMPORT_COMMIT_STATES = Object.freeze([
  'present',
  'missing_from_current_history',
  'restored',
]);

const FULL_COMMIT_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const ADDITIVE_COLUMNS = Object.freeze([
  ['path_prefix', "TEXT NOT NULL DEFAULT '.'"],
  ['parent_hashes_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['files_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['inferred_category', 'TEXT'],
  ['bootstrap_run_id', 'TEXT'],
  ['apollo_context_eligible', 'INTEGER NOT NULL DEFAULT 0 CHECK (apollo_context_eligible = 0)'],
  // #8560 — ordinary-repo history backfill. Author display name only (never
  // the email), a scrubbed body excerpt, the full changed-file count beside
  // the capped files_json list, and which importer wrote the row.
  ['author_name', 'TEXT'],
  ['body_excerpt', 'TEXT'],
  ['files_total', 'INTEGER'],
  ['import_source', 'TEXT'],
]);

function requiredText(value, field) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${field} is required.`);
  return normalized;
}

function nullableText(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function normalizedCommitHash(value) {
  const hash = requiredText(value, 'sourceCommitHash').toLowerCase();
  if (!FULL_COMMIT_HASH_RE.test(hash)) {
    throw new Error('sourceCommitHash must be a full 40- or 64-character hexadecimal commit hash.');
  }
  return hash;
}

function normalizedImportedPromptNumber(value, parseKind) {
  if (value == null || String(value).trim() === '') return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error('importedPromptNumber must be a positive integer when supplied.');
  }
  if (parseKind !== 'native-format') {
    throw new Error('importedPromptNumber is allowed only for native-format entries.');
  }
  return number;
}

/**
 * Install the physically separate git-history entity. Its identity is the
 * immutable full commit hash scoped by project and constant record type. It
 * deliberately has no queue id, earned-work bit, or terminal-state model.
 */
export function ensureGitImportEntrySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_import_entries (
      project TEXT NOT NULL CHECK (length(trim(project)) > 0),
      record_type TEXT NOT NULL DEFAULT 'git-derived'
        CHECK (record_type = 'git-derived'),
      parse_kind TEXT NOT NULL
        CHECK (parse_kind IN ('native-format', 'foreign-format')),
      source_commit_hash TEXT NOT NULL
        CHECK (
          source_commit_hash = lower(source_commit_hash)
          AND length(source_commit_hash) IN (40, 64)
          AND source_commit_hash NOT GLOB '*[^0-9a-f]*'
        ),
      topological_position INTEGER NOT NULL
        CHECK (typeof(topological_position) = 'integer' AND topological_position >= 0),
      imported_prompt_number INTEGER
        CHECK (
          imported_prompt_number IS NULL
          OR (
            parse_kind = 'native-format'
            AND typeof(imported_prompt_number) = 'integer'
            AND imported_prompt_number > 0
          )
        ),
      description TEXT NOT NULL CHECK (length(trim(description)) > 0),
      subject TEXT NOT NULL CHECK (length(trim(subject)) > 0),
      committed_at TEXT NOT NULL CHECK (length(trim(committed_at)) > 0),
      committed_tz TEXT NOT NULL CHECK (length(trim(committed_tz)) > 0),
      path_prefix TEXT NOT NULL DEFAULT '.' CHECK (length(trim(path_prefix)) > 0),
      parent_hashes_json TEXT NOT NULL DEFAULT '[]',
      files_json TEXT NOT NULL DEFAULT '[]',
      inferred_category TEXT,
      bootstrap_run_id TEXT,
      apollo_context_eligible INTEGER NOT NULL DEFAULT 0
        CHECK (apollo_context_eligible = 0),
      source_commit_state TEXT NOT NULL DEFAULT 'present'
        CHECK (source_commit_state IN ('present', 'missing_from_current_history', 'restored')),
      missing_since TEXT,
      last_seen_at TEXT,
      earned_by_orbit_prompt INTEGER NOT NULL DEFAULT 0
        CHECK (earned_by_orbit_prompt = 0),
      queue_row_id INTEGER DEFAULT NULL
        CHECK (queue_row_id IS NULL),
      terminal_verdict TEXT DEFAULT NULL
        CHECK (terminal_verdict IS NULL),
      PRIMARY KEY (project, record_type, source_commit_hash),
      UNIQUE (project, record_type, source_commit_hash),
      CHECK (
        source_commit_state != 'missing_from_current_history'
        OR (missing_since IS NOT NULL AND length(trim(missing_since)) > 0)
      )
    ) WITHOUT ROWID;
  `);
  const existingColumns = new Set(db.prepare('PRAGMA table_info(git_import_entries)').all()
    .map((column) => column.name));
  for (const [name, definition] of ADDITIVE_COLUMNS) {
    if (!existingColumns.has(name)) {
      db.exec(`ALTER TABLE git_import_entries ADD COLUMN ${name} ${definition}`);
    }
  }
  assertGitImportEntrySchema(db, { requireIdentityIndex: false });
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_git_import_entries_identity
      ON git_import_entries(project, record_type, source_commit_hash);
    CREATE INDEX IF NOT EXISTS idx_git_import_entries_topology
      ON git_import_entries(project, topological_position, source_commit_hash);
  `);
  assertGitImportEntrySchema(db);
}

/**
 * Fail closed if an existing database has a lookalike table without the
 * exclusion constraints. CREATE TABLE IF NOT EXISTS alone is not a schema gate.
 */
export function assertGitImportEntrySchema(db, { requireIdentityIndex = true } = {}) {
  const table = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'git_import_entries'
  `).get();
  if (!table?.sql) throw new Error('git_import_entries schema is missing.');

  const columns = new Map(db.prepare('PRAGMA table_info(git_import_entries)').all()
    .map((column) => [column.name, column]));
  const requiredColumns = [
    'project', 'record_type', 'parse_kind', 'source_commit_hash',
    'topological_position', 'imported_prompt_number', 'description', 'subject',
    'committed_at', 'committed_tz', 'path_prefix', 'parent_hashes_json',
    'files_json', 'inferred_category', 'bootstrap_run_id', 'apollo_context_eligible',
    'source_commit_state', 'missing_since',
    'last_seen_at', 'earned_by_orbit_prompt', 'queue_row_id', 'terminal_verdict',
  ];
  const missingColumns = requiredColumns.filter((name) => !columns.has(name));
  if (missingColumns.length) {
    throw new Error(`git_import_entries exclusion schema is missing columns: ${missingColumns.join(', ')}`);
  }

  const primaryKey = [...columns.values()]
    .filter((column) => Number(column.pk) > 0)
    .sort((left, right) => Number(left.pk) - Number(right.pk))
    .map((column) => column.name);
  if (primaryKey.join(',') !== 'project,record_type,source_commit_hash') {
    throw new Error('git_import_entries identity must be (project, record_type, source_commit_hash).');
  }

  const normalizedSql = String(table.sql).replace(/\s+/g, ' ').toLowerCase();
  const requiredChecks = [
    "record_type = 'git-derived'",
    'earned_by_orbit_prompt = 0',
    'queue_row_id is null',
    'terminal_verdict is null',
    'apollo_context_eligible = 0',
    'without rowid',
  ];
  const missingChecks = requiredChecks.filter((fragment) => !normalizedSql.includes(fragment));
  if (missingChecks.length) {
    throw new Error(`git_import_entries exclusion schema is missing constraints: ${missingChecks.join(', ')}`);
  }

  if (requireIdentityIndex) {
    const identityIndex = db.prepare(`PRAGMA index_list(git_import_entries)`).all()
      .find((index) => index.name === 'idx_git_import_entries_identity' && Number(index.unique) === 1);
    if (!identityIndex) throw new Error('git_import_entries immutable identity index is missing.');
  }
  return true;
}

/**
 * Insert or reconcile one already-derived entry. This is persistence only: it
 * accepts parsed metadata and never reads git, assigns queue identity, mutates a
 * prompt counter, or infers a verdict.
 */
export function upsertGitImportEntry(db, input = {}) {
  assertGitImportEntrySchema(db);
  const project = requiredText(input.project, 'project').toLowerCase();
  const parseKind = requiredText(input.parseKind ?? input.parse_kind, 'parseKind');
  if (!GIT_IMPORT_PARSE_KINDS.includes(parseKind)) {
    throw new Error(`parseKind must be one of: ${GIT_IMPORT_PARSE_KINDS.join(', ')}.`);
  }
  const sourceCommitHash = normalizedCommitHash(input.sourceCommitHash ?? input.source_commit_hash);
  const topologicalPosition = Number(input.topologicalPosition ?? input.topological_position);
  if (!Number.isInteger(topologicalPosition) || topologicalPosition < 0) {
    throw new Error('topologicalPosition must be a non-negative integer.');
  }
  const importedPromptNumber = normalizedImportedPromptNumber(
    input.importedPromptNumber ?? input.imported_prompt_number,
    parseKind,
  );
  const subject = requiredText(input.subject ?? input.description, 'subject');
  const description = requiredText(input.description ?? input.subject, 'description');
  const committedAt = requiredText(input.committedAt ?? input.committed_at, 'committedAt');
  const committedTz = requiredText(input.committedTz ?? input.committed_tz, 'committedTz');
  const pathPrefix = requiredText(input.pathPrefix ?? input.path_prefix ?? '.', 'pathPrefix')
    .replace(/\\/g, '/');
  const parentHashes = normalizeHashList(input.parentHashes ?? input.parent_hashes ?? []);
  const files = normalizeFileList(input.files ?? []);
  const inferredCategory = nullableText(input.inferredCategory ?? input.inferred_category);
  const bootstrapRunId = nullableText(input.bootstrapRunId ?? input.bootstrap_run_id);
  const sourceCommitState = requiredText(
    input.sourceCommitState ?? input.source_commit_state ?? 'present',
    'sourceCommitState',
  );
  if (!GIT_IMPORT_COMMIT_STATES.includes(sourceCommitState)) {
    throw new Error(`sourceCommitState must be one of: ${GIT_IMPORT_COMMIT_STATES.join(', ')}.`);
  }
  const missingSince = nullableText(input.missingSince ?? input.missing_since);
  const lastSeenAt = nullableText(input.lastSeenAt ?? input.last_seen_at);
  const authorName = nullableText(input.authorName ?? input.author_name);
  const bodyExcerpt = nullableText(input.bodyExcerpt ?? input.body_excerpt);
  const rawFilesTotal = input.filesTotal ?? input.files_total;
  const filesTotal = rawFilesTotal == null ? null : Number(rawFilesTotal);
  if (filesTotal !== null && (!Number.isInteger(filesTotal) || filesTotal < 0)) {
    throw new Error('filesTotal must be a non-negative integer when supplied.');
  }
  const importSource = nullableText(input.importSource ?? input.import_source);
  if (sourceCommitState === 'missing_from_current_history' && !missingSince) {
    throw new Error('missingSince is required when sourceCommitState is missing_from_current_history.');
  }

  db.prepare(`
    INSERT INTO git_import_entries (
      project, record_type, parse_kind, source_commit_hash,
      topological_position, imported_prompt_number, description, subject,
      committed_at, committed_tz, path_prefix, parent_hashes_json, files_json,
      inferred_category, bootstrap_run_id, apollo_context_eligible,
      source_commit_state, missing_since, last_seen_at,
      earned_by_orbit_prompt, queue_row_id, terminal_verdict,
      author_name, body_excerpt, files_total, import_source
    ) VALUES (?, 'git-derived', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?)
    ON CONFLICT(project, record_type, source_commit_hash) DO UPDATE SET
      parse_kind = excluded.parse_kind,
      topological_position = excluded.topological_position,
      imported_prompt_number = excluded.imported_prompt_number,
      description = excluded.description,
      subject = excluded.subject,
      committed_at = excluded.committed_at,
      committed_tz = excluded.committed_tz,
      path_prefix = excluded.path_prefix,
      parent_hashes_json = excluded.parent_hashes_json,
      files_json = excluded.files_json,
      inferred_category = excluded.inferred_category,
      bootstrap_run_id = excluded.bootstrap_run_id,
      apollo_context_eligible = 0,
      source_commit_state = CASE
        WHEN git_import_entries.source_commit_state IN ('missing_from_current_history', 'restored')
          AND excluded.source_commit_state = 'present'
          THEN 'restored'
        ELSE excluded.source_commit_state
      END,
      missing_since = CASE
        WHEN excluded.source_commit_state = 'missing_from_current_history'
          THEN COALESCE(excluded.missing_since, git_import_entries.missing_since)
        ELSE NULL
      END,
      last_seen_at = excluded.last_seen_at,
      author_name = COALESCE(excluded.author_name, git_import_entries.author_name),
      body_excerpt = COALESCE(excluded.body_excerpt, git_import_entries.body_excerpt),
      files_total = COALESCE(excluded.files_total, git_import_entries.files_total),
      import_source = COALESCE(git_import_entries.import_source, excluded.import_source)
  `).run(
    project,
    parseKind,
    sourceCommitHash,
    topologicalPosition,
    importedPromptNumber,
    description,
    subject,
    committedAt,
    committedTz,
    pathPrefix,
    JSON.stringify(parentHashes),
    JSON.stringify(files),
    inferredCategory,
    bootstrapRunId,
    sourceCommitState,
    missingSince,
    lastSeenAt,
    authorName,
    bodyExcerpt,
    filesTotal,
    importSource,
  );

  return getGitImportEntryByHash(db, project, sourceCommitHash);
}

function normalizeHashList(value) {
  if (!Array.isArray(value)) throw new Error('parentHashes must be an array.');
  return value.map((item) => normalizedCommitHash(item));
}

function normalizeFileList(value) {
  if (!Array.isArray(value)) throw new Error('files must be an array.');
  const files = value.map((item) => requiredText(item, 'files item').replace(/\\/g, '/'));
  return [...new Set(files)].sort((left, right) => left.localeCompare(right));
}

export function reconcileMissingGitImportEntries(db, project, currentHashes, observedAt) {
  assertGitImportEntrySchema(db);
  const normalizedProject = requiredText(project, 'project').toLowerCase();
  const present = new Set([...currentHashes].map((hash) => normalizedCommitHash(hash)));
  const missingSince = requiredText(observedAt, 'observedAt');
  const rows = db.prepare(`
    SELECT source_commit_hash, source_commit_state
      FROM git_import_entries
     WHERE project = ? AND record_type = 'git-derived'
  `).all(normalizedProject);
  const update = db.prepare(`
    UPDATE git_import_entries
       SET source_commit_state = 'missing_from_current_history',
           missing_since = COALESCE(missing_since, ?)
     WHERE project = ? AND record_type = 'git-derived' AND source_commit_hash = ?
  `);
  let missing = 0;
  for (const row of rows) {
    if (present.has(row.source_commit_hash)) continue;
    update.run(missingSince, normalizedProject, row.source_commit_hash);
    missing += 1;
  }
  return missing;
}

export function getGitImportEntryByHash(db, project, sourceCommitHash) {
  return db.prepare(`
    SELECT * FROM git_import_entries
     WHERE project = ? AND record_type = 'git-derived' AND source_commit_hash = ?
  `).get(
    requiredText(project, 'project').toLowerCase(),
    normalizedCommitHash(sourceCommitHash),
  ) || null;
}

/**
 * Commit time is evidence only. Deterministic traversal uses the caller-supplied
 * topological position, then immutable full hash as the tie-breaker.
 */
export function listGitImportEntries(db, project) {
  return db.prepare(`
    SELECT * FROM git_import_entries
     WHERE project = ? AND record_type = 'git-derived'
     ORDER BY topological_position ASC, source_commit_hash ASC
  `).all(requiredText(project, 'project').toLowerCase());
}

/**
 * #8560 — read imported git history for agents, newest commit first.
 * `search` is split on whitespace; every word must appear (case-insensitive
 * for ASCII) in the subject, body excerpt, changed paths or author name.
 * Read-only; returns the matching total beside the bounded rows.
 */
export function listImportedGitCommits(db, { project = null, search = '', limit = 30, offset = 0 } = {}) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'git_import_entries'").get();
  if (!exists) return { rows: [], total: 0 };
  const columns = new Set(db.prepare('PRAGMA table_info(git_import_entries)').all().map((column) => column.name));
  const optional = (name) => (columns.has(name) ? name : `NULL AS ${name}`);
  const where = ["record_type = 'git-derived'"];
  const params = [];
  const slug = nullableText(project);
  if (slug) {
    where.push('project = ?');
    params.push(slug.toLowerCase());
  }
  const words = String(search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
  const searchable = ['subject', 'files_json', ...['body_excerpt', 'author_name'].filter((name) => columns.has(name))];
  for (const word of words) {
    const pattern = `%${word.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;
    where.push(`(${searchable.map((name) => `${name} LIKE ? ESCAPE '!'`).join(' OR ')})`);
    for (let index = 0; index < searchable.length; index += 1) params.push(pattern);
  }
  const whereSql = where.join(' AND ');
  const total = Number(db.prepare(`SELECT COUNT(*) AS count FROM git_import_entries WHERE ${whereSql}`).get(...params)?.count || 0);
  const boundedLimit = Math.max(1, Math.min(Number.isInteger(Number(limit)) ? Number(limit) : 30, 500));
  const boundedOffset = Math.max(0, Number.isInteger(Number(offset)) ? Number(offset) : 0);
  const rows = db.prepare(`
    SELECT project, parse_kind, source_commit_hash, imported_prompt_number, subject,
           committed_at, files_json, source_commit_state,
           ${optional('author_name')}, ${optional('body_excerpt')}, ${optional('files_total')}, ${optional('import_source')}
      FROM git_import_entries
     WHERE ${whereSql}
     ORDER BY julianday(committed_at) DESC, source_commit_hash ASC
     LIMIT ? OFFSET ?
  `).all(...params, boundedLimit, boundedOffset);
  return { rows, total };
}
