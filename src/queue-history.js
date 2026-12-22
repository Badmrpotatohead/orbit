import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HISTORY_TABLES, QUEUE_RETENTION_POLICIES } from './queue-retention-policy.js';

export const quote = name => `"${String(name).replaceAll('"', '""')}"`;
export const queueHistoryPath = dbPath => join(dirname(dbPath), 'queue-history.db');

// Connection initialization/migration owns these descriptors. Readers only
// consume them; a missing/failed descriptor is a readiness error, never absence.
const schemas = new WeakMap();
const connections = new Map();
const connectionKeys = new WeakMap();
const connectionKey = db => {
  if (!connectionKeys.has(db)) {
    if (db.name === ':memory:') connectionKeys.set(db, Symbol('memory queue'));
    else {
      const path = realpathSync(resolve(db.name));
      connectionKeys.set(db, process.platform === 'win32' ? path.toLowerCase() : path);
    }
  }
  return connectionKeys.get(db);
};
const schemaError = message => Object.assign(new Error(message), { code: 'SQLITE_SCHEMA' });

export function initializeQueueReadSchema(db) {
  const current = schemas.get(db);
  if (current?.descriptor) return current.descriptor;
  if (current?.error) throw current.error;
  const prepare = db.__queueHistoryReads?.prepare || db.prepare.bind(db);
  const tables = new Map();
  const tableRows = prepare(`SELECT name, sql FROM main.sqlite_schema
    WHERE type='table' AND name IN ('prompts', 'prompts_archive') ORDER BY name`).all();
  for (const { name } of tableRows) {
    tables.set(name, Object.freeze(prepare(`SELECT * FROM main.${quote(name)} LIMIT 0`).columns().map(c => c.name)));
  }
  const prompts = tables.get('prompts') || [];
  const archive = tables.get('prompts_archive');
  if (archive) {
    const missing = prompts.filter(name => !archive.includes(name));
    if (missing.length) throw schemaError(`prompts_archive is missing columns: ${missing.join(', ')}`);
  }
  const promptSchemaSql = JSON.stringify(tableRows.filter(row => ['prompts', 'prompts_archive'].includes(row.name)));
  const descriptor = Object.freeze({ prompts, archive, columns: prompts.map(quote).join(', '), promptSchemaSql });
  schemas.set(db, { descriptor });
  const key = connectionKey(db);
  if (!connections.has(key)) connections.set(key, new Set());
  if (![...connections.get(key)].some(ref => ref.deref() === db)) {
    const ref = new WeakRef(db);
    connections.get(key).add(ref);
    const close = db.close.bind(db);
    db.close = (...args) => {
      const result = close(...args);
      schemas.delete(db);
      connections.get(key)?.delete(ref);
      if (!connections.get(key)?.size) connections.delete(key);
      return result;
    };
  }
  return descriptor;
}

export function getQueueReadSchema(db, { requireArchive = false } = {}) {
  const state = schemas.get(db);
  if (state?.error) throw state.error;
  const descriptor = state?.descriptor;
  if (!descriptor || !descriptor.prompts.length) throw schemaError('Queue history schema is not initialized');
  if (requireArchive && !descriptor.archive) throw schemaError('Queue history schema is missing prompts_archive');
  return descriptor;
}

// Indexed readers can split a routed source into its physical partitions.
// Readiness and source availability still belong to the history connection.
export function getRetainedQueueReadSource(db, table) {
  if (!db.__queueHistoryReads) return null;
  getQueueReadSchema(db);
  return db.__queueHistoryReads.sourceDescriptor(table);
}

// Only the existing write-authorized migration/connection lifecycle calls this.
// Invalidating first also makes an interrupted/failed migration fail closed.
export function invalidateQueueReadSchemas(db) {
  const refs = connections.get(connectionKey(db));
  const affected = new Set([db]);
  for (const ref of refs || []) {
    const connection = ref.deref();
    if (!connection?.open) { refs.delete(ref); continue; }
    affected.add(connection);
  }
  for (const connection of affected) {
    schemas.set(connection, { error: schemaError('Queue history schema migration has not completed') });
    connection.__queueHistoryReads?.invalidate();
  }
  return affected;
}

export function refreshQueueReadSchemas(db) {
  const affected = invalidateQueueReadSchemas(db);
  for (const connection of affected) {
    schemas.set(connection, {});
    try {
      initializeQueueReadSchema(connection);
      connection.__queueHistoryReads?.refresh();
    } catch (error) {
      schemas.set(connection, { error });
      throw error;
    }
  }
}

// A long-lived worker is a different isolate from the migration owner. At its
// request boundary, compare canonical schema DDL using SELECT (no PRAGMA/DDL).
// Reinitialize only when that schema changed, validating all partitions before
// publishing columns. This is connection readiness, never a migration on read.
export function synchronizeQueueReadConnection(db) {
  if (!db.readonly) throw new Error('Queue reader synchronization requires a read-only connection');
  const prepare = db.__queueHistoryReads?.prepare || db.prepare.bind(db);
  const schemaSql = JSON.stringify(prepare(`SELECT name, sql FROM main.sqlite_schema
    WHERE type='table' AND name IN ('prompts', 'prompts_archive') ORDER BY name`).all());
  if (schemaSql !== schemas.get(db)?.descriptor?.promptSchemaSql) refreshQueueReadSchemas(db);
  return getQueueReadSchema(db);
}

// History has independent durable commits. Do not copy hot FK constraints: their
// parents may remain hot, while historical rows must survive parent retirement.
export function ensureHistoryTable(hot, history, table) {
  const columns = hot.prepare(`PRAGMA main.table_info(${quote(table)})`).all();
  const keys = columns.filter(c => c.pk).sort((a, b) => a.pk - b.pk);
  if (!keys.length) throw new Error(`History requires a stable primary key: ${table}`);
  history.exec(`CREATE TABLE IF NOT EXISTS ${quote(table)} (${columns.map(c => `${quote(c.name)} ${c.type || 'BLOB'}`).join(',')}, PRIMARY KEY (${keys.map(c => quote(c.name)).join(',')}))`);
  const existing = new Set(history.prepare(`PRAGMA table_info(${quote(table)})`).all().map(c => c.name));
  for (const column of columns) if (!existing.has(column.name)) history.exec(`ALTER TABLE ${quote(table)} ADD COLUMN ${quote(column.name)} ${column.type || 'BLOB'}`);
  // Preserve read indexes for time-window cost queries, lineage and replay.
  for (const { sql } of hot.prepare("SELECT sql FROM main.sqlite_schema WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table)) {
    history.exec(sql.replace(/CREATE (UNIQUE )?INDEX /i, 'CREATE $1INDEX IF NOT EXISTS '));
  }
  return { columns, keys };
}

// Explicit read-only views, installed on each queue connection. SQL tokenization
// avoids changing quoted strings/comments; only SELECT read sources are routed.
// Writes still address main, preserving all existing authority/FK triggers.
export function installQueueHistoryReads(db, { historyPath = queueHistoryPath(db.name), createHistory } = {}) {
  if (db.__queueHistoryReads) return db;
  if (createHistory) createHistory();
  initializeQueueReadSchema(db);
  if (!existsSync(historyPath)) return db;
  const prepare = db.prepare.bind(db);
  prepare('ATTACH DATABASE ? AS queue_history').run(historyPath);
  const views = new Set();
  const sources = new Map();
  const tableKeys = new Map();
  let generation = 0;
  // PRAGMA query_only rejects CREATE TEMP. Initialize sources eagerly; writable
  // handles retain views/triggers, while reader handles need no TEMP DDL.
  const readsAreFrozen = () => {
    try { return Number(db.pragma('query_only', { simple: true })) === 1; }
    catch { return false; }
  };
  function view(table) {
    if (sources.has(table)) return true;
    if (!prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(table)
      || !prepare("SELECT 1 FROM queue_history.sqlite_schema WHERE type='table' AND name=?").get(table)) return false;
    if (!db.readonly && readsAreFrozen()) {
      throw new Error(`queue history read was not initialized before query_only: ${table}`);
    }
    // Additive migrations keep primary keys stable. Initialize those keys
    // once, then refresh column metadata with SELECT, including in a reader
    // worker's readiness boundary; that boundary must issue no schema PRAGMA.
    const hot = tableKeys.has(table)
      ? prepare(`SELECT * FROM main.${quote(table)} LIMIT 0`).columns()
      : prepare(`PRAGMA main.table_info(${quote(table)})`).all();
    const cold = new Set(prepare(`SELECT * FROM queue_history.${quote(table)} LIMIT 0`).columns().map(c => c.name));
    const keys = tableKeys.get(table) || hot.filter(c => c.pk);
    if (!keys.length || hot.some(c => !cold.has(c.name)) || keys.some(c => !hot.some(column => column.name === c.name))) {
      throw schemaError(`History read schema mismatch: ${table}`);
    }
    tableKeys.set(table, keys);
    const columns = hot.map(c => quote(c.name)).join(',');
    const historicColumns = hot.map(c => cold.has(c.name) ? `h.${quote(c.name)}` : 'NULL').join(',');
    const source = `SELECT ${columns} FROM main.${quote(table)}
      UNION ALL SELECT ${historicColumns} FROM queue_history.${quote(table)} h
      WHERE NOT EXISTS (SELECT 1 FROM main.${quote(table)} m WHERE ${keys.map(c => `m.${quote(c.name)} IS h.${quote(c.name)}`).join(' AND ')})`;
    // SQLITE_OPEN_READONLY connections use an initialized inline source. They
    // never issue even TEMP DDL, including when a migration refreshes them.
    if (!db.readonly) db.exec(`CREATE TEMP VIEW ${quote(`retained_${table}`)} AS ${source}`);
    // Keep append-only idempotency keys authoritative across retirement. TEMP
    // triggers can consult this connection's attached history; normal triggers
    // cannot. Existing hot constraints still own every newly written row.
    if (!db.readonly && ['job_lifecycle_events','prompt_completion_evidence','prompt_evidence_triage_audit'].includes(table)) {
      const identity=hot.find(c=>c.name==='idempotency_key');
      if (identity && cold.has(identity.name)) db.exec(`CREATE TEMP TRIGGER ${quote(`retained_${table}_identity`)}
        BEFORE INSERT ON main.${quote(table)} WHEN EXISTS (SELECT 1 FROM queue_history.${quote(table)} h WHERE h.idempotency_key IS NEW.idempotency_key)
        BEGIN SELECT RAISE(IGNORE); END`);
    }
    views.add(table);
    sources.set(table, {
      sql: source,
      descriptor: Object.freeze({
        columns: Object.freeze([...cold]),
        keys: Object.freeze(keys.map(column => column.name)),
      }),
    });
    return true;
  }
  db.prepare = function prepareWithHistory(sql) {
    const executable=String(sql).replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/,'');
    if (!/^(?:SELECT|WITH|EXPLAIN)\b/i.test(executable)) {
      const terminalRepair = /^\s*UPDATE\s+prompt_terminal_records\b/i.test(sql);
      // The additive content audit owns only its evidence/retry columns. Like
      // terminal repairs, its writes must follow retained rows into history.
      const contentRepair = /^\s*UPDATE\s+(prompts|prompts_archive)\s+SET\s+(?:integration_content_(?:state|checked_at|target_ref|target_hash|input_hash|evidence|attempts|undetermined_attempts|next_retry_at|parked_at)\s*=\s*\?\s*,?\s*){6,10}WHERE\s+id\s*=\s*\?\s*$/i.exec(sql);
      const deletion = /^\s*DELETE\s+FROM\s+(completion_projection_row_cache|completion_projection_commit_facts)\b/i.exec(sql);
      const statement = prepare(sql);
      // Terminal records explicitly permit later evidence revisions. Keep those
      // authorized repairs working after retirement without changing any verdict
      // validation in completion-evidence.js.
      const repairTable = terminalRepair ? 'prompt_terminal_records' : contentRepair?.[1];
      if (repairTable && sources.has(repairTable)) {
        const coldRepair=prepare(sql.replace(/UPDATE\s+\w+/i,`UPDATE queue_history.${quote(repairTable)}`));
        const run=statement.run.bind(statement);
        statement.run=(...args)=>{const result=run(...args);return result.changes ? result : coldRepair.run(...args);};
      }
      // Explicit cache invalidation must also invalidate the cold cache entry.
      if (deletion && sources.has(deletion[1])) {
        const coldDelete = prepare(sql.replace(deletion[1], `queue_history.${quote(deletion[1])}`));
        const run = statement.run.bind(statement);
        statement.run = (...args) => db.transaction(() => { coldDelete.run(...args); return run(...args); })();
      }
      return statement;
    }
    const tokens = String(sql).match(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|[a-zA-Z_][a-zA-Z_0-9]*|\s+|./g) || [];
    const significant = tokens.map((token, i) => ({ token, i })).filter(x => !/^\s+$|^--|^\/\*/.test(x.token));
    const replacements = new Set();
    for (let n = 0; n < significant.length; n++) {
      const { token, i } = significant[n];
      const name = token.replace(/^["`\[]|["`\]]$/g, '').toLowerCase();
      if (!HISTORY_TABLES.includes(name)) continue;
      const previous = significant[n - 1]?.token;
      const next = significant[n + 1]?.token;
      if ((/^(FROM|JOIN)$/i.test(previous || '') || next === '.') && previous !== '.') {
        getQueueReadSchema(db);
        if (sources.has(name)) replacements.add(i);
      }
    }
    for (const i of replacements) {
      const name = tokens[i].replace(/^["`\[]|["`\]]$/g, '').toLowerCase();
      const n = significant.findIndex(x => x.i === i);
      const previous = significant[n - 1]?.token;
      const next = significant[n + 1]?.token;
      const retained = quote(`retained_${name}`);
      const hasAlias = next && (/^AS$/i.test(next) || (/^[a-zA-Z_"`\[]/.test(next)
        && !/^(WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|FULL|ON|GROUP|ORDER|LIMIT|UNION|EXCEPT|INTERSECT|HAVING|WINDOW|INDEXED|NOT)$/i.test(next)));
      tokens[i] = db.readonly && /^(FROM|JOIN)$/i.test(previous || '')
        ? `(${sources.get(name).sql})${hasAlias ? '' : ` AS ${retained}`}`
        : retained;
    }
    const statement = prepare(tokens.join(''));
    if (replacements.size) {
      const preparedGeneration = generation;
      for (const method of ['all', 'get', 'iterate']) {
        const run = statement[method].bind(statement);
        statement[method] = (...args) => {
          getQueueReadSchema(db);
          if (preparedGeneration !== generation) throw schemaError('Queue history statement was invalidated by migration; prepare it again');
          return run(...args);
        };
      }
    }
    return statement;
  };
  for (const table of HISTORY_TABLES) view(table);
  Object.defineProperty(db, '__queueHistoryReads', { value: {
    prepare,
    sourceDescriptor: table => sources.get(table)?.descriptor ?? null,
    invalidate() { generation += 1; sources.clear(); },
    refresh() {
      if (!db.readonly) {
        for (const table of views) {
          db.exec(`DROP VIEW IF EXISTS temp.${quote(`retained_${table}`)}`);
          db.exec(`DROP TRIGGER IF EXISTS temp.${quote(`retained_${table}_identity`)}`);
        }
      }
      views.clear();
      sources.clear();
      for (const table of HISTORY_TABLES) view(table);
    },
  } });
  return db;
}

export function isRetiredShadowTable(name) { return QUEUE_RETENTION_POLICIES[name]?.kind === 'retired'; }
