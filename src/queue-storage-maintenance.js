import { statSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';
import { getDatabase } from './db-driver.js';
import { missingRetentionPolicies, HISTORY_TABLES, QUEUE_HISTORY_EXPIRATION_POLICIES, QUEUE_HISTORY_LATEST_ROW_TABLES, QUEUE_RETENTION_POLICIES, QUEUE_HOT_SIZE_LIMIT_BYTES } from './queue-retention-policy.js';
import { ensureHistoryTable, queueHistoryPath, quote } from './queue-history.js';
import { ensureApiUsageDailyRollupSchema } from './queue-db-maintenance.js';
import { PROMPT_ARCHIVE_TERMINAL_STATUSES } from './queue.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL = [...PROMPT_ARCHIVE_TERMINAL_STATUSES,'archived','moved','orphaned'].map(s=>`'${s}'`).join(',');

export function initializeQueueHistory(hot) {
  const history = getDatabase(queueHistoryPath(hot.name), { queueHistory: false });
  try {
    history.pragma('journal_mode = WAL');
    history.pragma('synchronous = FULL');
    for (const table of HISTORY_TABLES) if (exists(hot, table)) ensureHistoryTable(hot, history, table);
  } finally { history.close(); }
}

function exists(db, table) {
  return !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(table);
}

function foreignKeys(db) {
  const references = [];
  for (const { name } of db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const grouped = new Map();
    for (const fk of db.prepare(`PRAGMA main.foreign_key_list(${quote(name)})`).all()) {
      if (!grouped.has(fk.id)) grouped.set(fk.id, []);
      grouped.get(fk.id).push(fk);
    }
    for (const columns of grouped.values()) references.push({ child: name, parent: columns[0].table, columns });
  }
  return references;
}

function tableBytes(db, table) {
  return Number(db.prepare('SELECT COALESCE(SUM(pgsize),0) AS bytes FROM dbstat WHERE name=?').get(table).bytes);
}

function ensureRetentionIndex(db, name, table, clock) {
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='index' AND name=?").get(name)) {
    db.exec(`CREATE INDEX IF NOT EXISTS ${quote(name)} ON ${quote(table)} (${clock})`);
  }
}

export function queueStorageMetrics(db) {
  const bytes = statSync(db.name).size;
  let walBytes = 0;
  try { walBytes = statSync(`${db.name}-wal`).size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // Aggregate inside dbstat: the schema join needs one row per object, not
  // one per page on both databases at the end of every maintenance slice.
  const largestTables = db.prepare(`SELECT s.tbl_name AS tableName, SUM(d.pgsize) AS bytes
    FROM dbstat d JOIN main.sqlite_schema s ON s.name=d.name
    WHERE d.aggregate=TRUE AND s.type IN ('table','index') AND s.tbl_name NOT LIKE 'sqlite_%'
    GROUP BY s.tbl_name ORDER BY bytes DESC LIMIT 10`).all();
  return { bytes, walBytes, freelistPages: Number(db.pragma('freelist_count', { simple: true })),
    allocatedBytes: Number(db.pragma('page_count', { simple: true })) * Number(db.pragma('page_size', { simple: true })),
    limitBytes: QUEUE_HOT_SIZE_LIMIT_BYTES, overLimit: bytes + walBytes > QUEUE_HOT_SIZE_LIMIT_BYTES, largestTables };
}

function eligibleSql(db, table, policy, references, now) {
  const terms = [];
  const bindings = [];
  if (policy.promptOwned) {
    // The archive sweep alone decides when the prompt leaves the hot tier.
    // Missing parent schema is not permission to retire submission evidence.
    terms.push(exists(db, 'prompts') ? 'NOT EXISTS (SELECT 1 FROM main.prompts p WHERE p.id=h.queue_row_id)' : '0');
  }
  if (!policy.all && !policy.capBytes) {
    if (!db.prepare(`PRAGMA table_info(${quote(table)})`).all().some(c => c.name === policy.column)) {
      throw new Error(`Missing retention clock ${table}.${policy.column}`);
    }
    terms.push(policy.numeric ? `h.${quote(policy.column)} IS NOT NULL AND h.${quote(policy.column)} < ?`
      : `julianday(h.${quote(policy.column)}) < julianday(?)`);
    const cutoff = now - policy.days * DAY_MS;
    bindings.push(policy.numeric ? cutoff : new Date(cutoff).toISOString().replace('T', ' ').slice(0, 19));
  }
  if (policy.guard) terms.push(policy.guard);
  if (table === 'publication_writer_permits') terms.push('h.permit_id IN (SELECT permit_id FROM temp.retention_completed_permits)');
  // Protect active ownership even when its audit clock is older than the hot window.
  const columns = db.prepare(`PRAGMA table_info(${quote(table)})`).all();
  const queueColumn = ['queue_row_id','prompt_id'].find(c => columns.some(col => col.name === c));
  if (queueColumn && exists(db, 'prompts')) terms.push(`NOT EXISTS (SELECT 1 FROM main.prompts p
    WHERE p.id=h.${quote(queueColumn)} AND p.status NOT IN (${TERMINAL}))`);
  // Do not let FK cascades remove uncopied children or referenced authority.
  for (const ref of references.filter(r => r.parent === table)) {
    const keys = columns.filter(c => c.pk).sort((a,b) => a.pk-b.pk);
    const equality = ref.columns.map((c, i) => `r.${quote(c.from)}=h.${quote(c.to || keys[i]?.name)}`).join(' AND ');
    terms.push(`NOT EXISTS (SELECT 1 FROM main.${quote(ref.child)} r WHERE ${equality})`);
  }
  return { where: terms.length ? terms.join(' AND ') : '1', bindings };
}

function addUsageRollups(hot, rows) {
  const groups = new Map();
  for (const r of rows) {
    const day = new Date(r.ts).toISOString().slice(0,10);
    const key = JSON.stringify([day, r.project || '', r.model || '']);
    const item = groups.get(key) || { key: JSON.parse(key), totals: [0,0,0,0,0,0] };
    const values = [1, r.prompt_tokens, r.completion_tokens, r.cache_read_input_tokens, r.cost_usd, r.imputed_usd];
    values.forEach((v,i) => { item.totals[i] += Number(v || 0); });
    groups.set(key,item);
  }
  const fields = ['request_count','prompt_tokens','completion_tokens','cache_read_input_tokens','cost_usd','imputed_usd'];
  for (const { key, totals } of groups.values()) {
    const before = hot.prepare('SELECT * FROM api_usage_daily_rollup WHERE day=? AND project=? AND model=?').get(...key);
    hot.prepare(`INSERT INTO api_usage_daily_rollup (day,project,model,${fields.join(',')}) VALUES (${Array(9).fill('?').join(',')})
      ON CONFLICT(day,project,model) DO UPDATE SET ${fields.map(f => `${f}=${f}+excluded.${f}`).join(',')}`).run(...key,...totals);
    const after = hot.prepare('SELECT * FROM api_usage_daily_rollup WHERE day=? AND project=? AND model=?').get(...key);
    fields.forEach((f,i) => {
      if (Math.abs(Number(after[f]) - Number(before?.[f] || 0) - totals[i]) > 1e-8 * Math.max(1,Math.abs(totals[i]))) {
        throw new Error(`Usage rollup verification failed: ${f}`);
      }
    });
  }
}

// `replace` is for rebuildable caches (retention kind 'cache-cap'): a cache key is
// re-derived under the same primary key after its older version was archived, so
// the newer derivation must supersede the archived one. With INSERT OR IGNORE the
// copy was skipped, verification found no matching row, and every storage slice
// aborted on completion_projection_row_cache (#8047: 375 of 603 hot cache rows
// collided with archived keys on 2026-10-06).
export function moveVerifiedHistoryBatch(hot, history, table, ids, { afterCopy, eligibility, replace = false } = {}) {
  const { columns, keys } = ensureHistoryTable(hot,history,table);
  const names = columns.map(c => c.name);
  const fields = names.map(quote).join(',');
  const keyWhere = keys.map(c => `${quote(c.name)} IS ?`).join(' AND ');
  const latestRow = QUEUE_HISTORY_LATEST_ROW_TABLES[table];
  if (latestRow && !names.includes(latestRow.updatedAtColumn)) {
    throw new Error(`Latest history copy requires ${table}.${latestRow.updatedAtColumn}`);
  }
  const read = hot.prepare(`SELECT ${fields} FROM main.${quote(table)} h WHERE h.rowid=?${eligibility ? ` AND (${eligibility.where})` : ''}`);
  const updates = names.filter(name => !keys.some(key => key.name === name)).map(name => `${quote(name)}=excluded.${quote(name)}`).join(',');
  const copy = latestRow
    ? history.prepare(`INSERT INTO ${quote(table)} (${fields}) VALUES (${names.map(() => '?').join(',')})
      ON CONFLICT (${keys.map(key => quote(key.name)).join(',')}) DO UPDATE SET ${updates}
      WHERE excluded.${quote(latestRow.updatedAtColumn)} >= ${quote(latestRow.updatedAtColumn)}`)
    : history.prepare(`INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO ${quote(table)} (${fields}) VALUES (${names.map(() => '?').join(',')})`);
  const verify = history.prepare(`SELECT COUNT(*) AS n FROM ${quote(table)} WHERE ${names.map(n => `${quote(n)} IS ?`).join(' AND ')}`);
  const existing = latestRow ? history.prepare(`SELECT ${fields} FROM ${quote(table)} WHERE ${keyWhere}`) : null;
  return hot.transaction(() => {
    const rows = ids.map(id => read.get(id,...(eligibility?.bindings || []))).filter(Boolean);
    const winners = [];
    // Commit history FIRST with FULL synchronization. An interruption can leave
    // duplicates, never a deleted row without a durable copy. Retry verifies them.
    history.transaction(() => {
      for (const row of rows) {
        const archived = existing?.get(...keys.map(key => row[key.name]));
        // Equal timestamps choose the hot copy, matching the upsert writer's
        // current revision and avoiding an ambiguous stale payload.
        winners.push(archived && String(archived[latestRow.updatedAtColumn]) > String(row[latestRow.updatedAtColumn]) ? archived : row);
        copy.run(...names.map(n => row[n]));
      }
    }).immediate();
    afterCopy?.(history, rows);
    for (const row of winners) if (verify.get(...names.map(n => row[n])).n !== 1) throw new Error(`History copy verification failed: ${table}`);
    if (table === 'api_usage') addUsageRollups(hot,rows);
    const triggers = hot.prepare("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=?").all(table)
      .filter(t => /BEFORE DELETE[\s\S]*append-only/i.test(t.sql));
    // Only inside the verified immediate transaction; other connections never
    // observe a schema without its append-only authority guards.
    for (const trigger of triggers) hot.exec(`DROP TRIGGER ${quote(trigger.name)}`);
    const remove = hot.prepare(`DELETE FROM main.${quote(table)} WHERE ${keyWhere}`);
    let moved = 0;
    for (const row of rows) moved += remove.run(...keys.map(c => row[c.name])).changes;
    for (const trigger of triggers) hot.exec(trigger.sql);
    if (moved !== rows.length) throw new Error(`History deletion count mismatch: ${table}`);
    return moved;
  }).immediate();
}

// ── Compaction (#8047) ───────────────────────────────────────────────────────
// The previous compaction took locking_mode=EXCLUSIVE and ran a full VACUUM. In
// WAL mode that needs every other connection closed, and the running server
// always holds queue.db open, so it returned 'connections-busy' whenever Orbit
// was up (reproduced with one idle connection). queue.db reached 960 MB of
// which 87 MB was data (223,800 free pages, 2026-10-06).
//
// Free pages are now reclaimed incrementally: a one-time conversion to
// auto_vacuum=INCREMENTAL runs at startup before the server holds connections
// (measured 1.99 s on a copy of the 960 MB file), and the idle maintenance
// child then releases free pages in small ordinary write transactions, which
// work alongside the server's open connections. Measured slice cost on that
// copy: 512 pages 1 ms, 2,048 pages 7 ms, 8,192 pages 201 ms.
export const INCREMENTAL_VACUUM_SLICE_PAGES = 2048;
const AUTO_VACUUM_INCREMENTAL = 2;
const ACTIVE_PROMPTS_SQL = `SELECT COUNT(*) AS n FROM main.prompts
  WHERE status IN ('running','launching','claimed','finalizing','awaiting_input','needs_input')
    OR (launch_state IN ('claimed','launching') AND status NOT IN (${TERMINAL}))`;

/**
 * One-time switch to auto_vacuum=INCREMENTAL. auto_vacuum only takes effect
 * through a VACUUM, which needs the file to itself, so this runs on the
 * server's first queue connection at startup. A refusal (another process has
 * the file open) is reported and retried at the next startup; it never blocks.
 */
export function ensureIncrementalAutoVacuum(db) {
  const current = Number(db.pragma('auto_vacuum', { simple: true }));
  if (current === AUTO_VACUUM_INCREMENTAL) return { converted: false, reason: 'already-incremental' };
  const bytesBefore = statSync(db.name).size;
  const started = performance.now();
  try {
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
  } catch (error) {
    if (['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(error.code)) {
      return { converted: false, reason: 'connections-busy', bytesBefore };
    }
    throw error;
  }
  const converted = Number(db.pragma('auto_vacuum', { simple: true })) === AUTO_VACUUM_INCREMENTAL;
  return {
    converted, reason: converted ? 'converted' : 'conversion-not-applied',
    bytesBefore, bytesAfter: statSync(db.name).size, elapsedMs: Math.round(performance.now() - started),
  };
}

/**
 * Release free pages while Orbit is idle. Runs in the maintenance child; each
 * slice is its own short write transaction, so it coexists with the server's
 * open connections and stops as soon as a prompt becomes active or the budget
 * is spent. The file shrinks as those slices are checkpointed.
 */
export function compactQueueAtIdle(db, { budgetMs = 2000, slicePages = INCREMENTAL_VACUUM_SLICE_PAGES } = {}) {
  if (isMainThread && typeof process.send !== 'function') throw new Error('Queue compaction requires a maintenance child or worker');
  const bytesBefore = statSync(db.name).size;
  const freeBefore = Number(db.pragma('freelist_count', { simple: true }));
  if (Number(db.pragma('auto_vacuum', { simple: true })) !== AUTO_VACUUM_INCREMENTAL) {
    return { compacted: false, reason: 'needs-incremental-conversion', bytesBefore, bytesAfter: bytesBefore, freePages: freeBefore };
  }
  const active = () => exists(db, 'prompts') && db.prepare(ACTIVE_PROMPTS_SQL).get().n > 0;
  const started = performance.now();
  let reason = 'reclaimed';
  try {
    while (Number(db.pragma('freelist_count', { simple: true })) > 0) {
      if (active()) { reason = 'prompts-active'; break; }
      if (performance.now() - started >= budgetMs) { reason = 'budget-exhausted'; break; }
      db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(slicePages))})`);
    }
    db.pragma('wal_checkpoint(PASSIVE)');
  } catch (error) {
    if (!['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(error.code)) throw error;
    reason = 'connections-busy';
  }
  const freeAfter = Number(db.pragma('freelist_count', { simple: true }));
  return {
    compacted: freeAfter < freeBefore, reason, bytesBefore, bytesAfter: statSync(db.name).size,
    freePagesBefore: freeBefore, freePages: freeAfter, elapsedMs: Math.round(performance.now() - started),
  };
}

function hasActivePrompts(db) {
  return exists(db, 'prompts') && db.prepare(ACTIVE_PROMPTS_SQL).get().n > 0;
}

export function queueHistoryVacuumStatus(history) {
  const autoVacuum = Number(history.pragma('auto_vacuum', { simple: true }));
  return {
    autoVacuum,
    readyForIncrementalVacuum: autoVacuum === AUTO_VACUUM_INCREMENTAL,
    prerequisite: autoVacuum === AUTO_VACUUM_INCREMENTAL ? null : 'requires-startup-exclusive-incremental-conversion',
  };
}

function expireHistoryBatch(history, table, policy, now, batchSize, admit) {
  try {
    if (!exists(history, table)) return { deleted: 0, hasMore: false };
    const columns = history.prepare(`PRAGMA table_info(${quote(table)})`).all();
    if (!columns.some(column => column.name === policy.column)) {
      throw new Error(`Missing history expiration clock ${table}.${policy.column}`);
    }
    const index = `idx_queue_history_expiration_${table}`;
    ensureRetentionIndex(history, index, table, `julianday(${quote(policy.column)})`);
    const cutoff = new Date(now - policy.days * DAY_MS).toISOString().replace('T', ' ').slice(0, 19);
    const select = history.prepare(`SELECT rowid FROM ${quote(table)} INDEXED BY ${quote(index)}
      WHERE ${quote(policy.column)} IS NOT NULL AND julianday(${quote(policy.column)}) < julianday(?)
      ORDER BY julianday(${quote(policy.column)}), rowid LIMIT ?`);
    const limit = Math.max(1, Math.min(500, batchSize));
    const ids = select.all(cutoff, limit).map(row => row.rowid);
    if (!ids.length) return { deleted: 0, hasMore: false };
    if (!admit()) return { deleted: 0, hasMore: true, stopped: true };
    const deleted = history.transaction(() => history.prepare(`DELETE FROM ${quote(table)}
      WHERE rowid IN (${ids.map(() => '?').join(',')})`).run(...ids).changes).immediate();
    return { deleted, hasMore: ids.length >= limit };
  } catch (error) {
    if (['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(error.code)) {
      return { deleted: 0, hasMore: true, skipped: 'connections-busy' };
    }
    throw error;
  }
}

function expireHistoricalDiagnostics(history, { now, batchSize, maxBatches, started, budgetMs, progressed }) {
  const expired = {};
  const batchMeasurements = [];
  let batches = 0;
  let hasMore = false;
  let skipped = null;
  for (const [table, policy] of Object.entries(QUEUE_HISTORY_EXPIRATION_POLICIES)) {
    while (true) {
      const began = performance.now();
      const result = expireHistoryBatch(history, table, policy, now, batchSize,
        () => batches < maxBatches && (!(progressed || batches) || performance.now() - started < budgetMs));
      if (result.stopped) return { expired, batchMeasurements, batches, hasMore: true, skipped };
      if (result.deleted) expired[table] = (expired[table] || 0) + result.deleted;
      if (result.deleted) batches++;
      batchMeasurements.push({ table, rows: result.deleted, holdMs: performance.now() - began });
      if (result.skipped) return { expired, batchMeasurements, batches, hasMore: true, skipped: result.skipped };
      if (!result.hasMore) break;
    }
  }
  return { expired, batchMeasurements, batches, hasMore, skipped };
}

export async function runQueueStorageSlice(hot, { now = Date.now(), batchSize = 100, budgetMs = 2000, maxBatches = 100, compact = true } = {}) {
  const unmappedTables = missingRetentionPolicies(hot);
  if (hot.__queueHistoryReads) throw new Error('Maintenance requires a raw hot-only connection');
  const started = performance.now();
  const history = getDatabase(queueHistoryPath(hot.name), { queueHistory:false, timeout:0 });
  const moved = {};
  const batchMeasurements = [];
  let hasMore = false;
  let batches = 0;
  let compaction = null;
  let historyExpired = {};
  let historyExpiration = null;
  let historyCompaction = null;
  let historyVacuum = null;
  let historyStorage = null;
  const tableFailures = {};
  try {
    history.pragma('journal_mode = WAL');
    history.pragma('synchronous = FULL');
    if (!exists(hot,'api_usage_daily_rollup')) ensureApiUsageDailyRollupSchema(hot);
    const references = foreignKeys(hot);
    const tables = HISTORY_TABLES.filter(t => exists(hot,t));
    // Children drain before parents; FK guards handle cycles conservatively.
    const depth = (table, seen = new Set()) => seen.has(table) ? 0 : Math.max(0,...references.filter(r=>r.parent===table).map(r=>1+depth(r.child,new Set([...seen,table]))));
    tables.sort((a,b) => depth(a)-depth(b));
    for (const table of tables) {
      const tableStarted = performance.now();
      try {
        const policy = QUEUE_RETENTION_POLICIES[table];
        if (table === 'publication_writer_permits') {
          // Seven unfinished permits in the measured 50,868-row ledger remain
          // hot: an unconsumed permit may still need its physical FK parent.
          hot.exec('CREATE TEMP TABLE IF NOT EXISTS retention_completed_permits (permit_id TEXT PRIMARY KEY); DELETE FROM retention_completed_permits');
          // Probe indexed completion keys only for surviving hot permits. The
          // former full history scan rebuilt an ever-growing temp set each slice.
          const lookups = [hot,history].filter(db => exists(db,'publication_writer_permit_completions'))
            .map(db => db.prepare('SELECT 1 FROM publication_writer_permit_completions WHERE permit_id=?'));
          const completed = hot.prepare('SELECT permit_id FROM main.publication_writer_permits').all()
            .filter(row => lookups.some(select => select.get(row.permit_id))).map(row => row.permit_id);
          hot.prepare('INSERT OR IGNORE INTO retention_completed_permits SELECT value FROM json_each(?)').run(JSON.stringify(completed));
        }
        if (policy.kind === 'retired' && !hot.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND name=?").get(`retired_${table}_no_insert`)) {
          hot.exec(`CREATE TRIGGER IF NOT EXISTS ${quote(`retired_${table}_no_insert`)} BEFORE INSERT ON ${quote(table)} BEGIN SELECT RAISE(ABORT, 'retired comparison writer'); END`);
        }
        if (policy.capBytes && tableBytes(hot,table) <= policy.capBytes) continue;
        const clock = policy.column && (policy.numeric || policy.capBytes ? quote(policy.column) : `julianday(${quote(policy.column)})`);
        if (clock) ensureRetentionIndex(hot, `idx_queue_retention_${table}`, table, clock);
        const {where,bindings} = eligibleSql(hot,table,policy,references,now);
        const select = hot.prepare(`SELECT h.rowid AS storageRowId FROM main.${quote(table)} h ${clock ? `INDEXED BY ${quote(`idx_queue_retention_${table}`)}` : ''} WHERE ${where}
          ORDER BY ${clock ? `${policy.numeric || policy.capBytes ? `h.${quote(policy.column)}` : `julianday(h.${quote(policy.column)})`},` : ''} h.rowid LIMIT ?`);
        while (true) {
          if (policy.capBytes && tableBytes(hot,table) <= policy.capBytes) break;
          const ids = select.all(...bindings,Math.max(1,Math.min(500,batchSize))).map(r=>r.storageRowId);
          if (!ids.length) break;
          // Setup time is not evidence of backlog. Probe first, and allow the
          // first atomic batch even after setup spends the admission budget.
          if (batches >= maxBatches || (batches > 0 && performance.now()-started >= budgetMs)) { hasMore=true; break; }
          const began = performance.now();
          const n = moveVerifiedHistoryBatch(hot,history,table,ids,{eligibility:{where,bindings},replace:policy.kind==='cache-cap'});
          moved[table] = (moved[table] || 0) + n;
          batches++;
          batchMeasurements.push({table,rows:n,holdMs:performance.now()-began});
          await new Promise(resolve=>setImmediate(resolve));
        }
      } catch (error) {
        const message = error?.message || String(error);
        tableFailures[table] = message;
        batchMeasurements.push({ table, rows: 0, holdMs: performance.now() - tableStarted, error: message });
      }
      if (hasMore) break;
    }
    // Historical deletion is intentionally a separate, exact-table policy.
    // It is skipped while work is active and shares this slice's existing time
    // and batch budget; it never turns hot-to-history `days` into expiry.
    historyVacuum = queueHistoryVacuumStatus(history);
    if (!hasMore && hasActivePrompts(hot)) {
      historyExpiration = { skipped: 'prompts-active', expired: {}, batches: 0, hasMore: false };
    } else if (!hasMore) {
      historyExpiration = expireHistoricalDiagnostics(history, {
        now, batchSize, maxBatches: Math.max(0, maxBatches - batches), started, budgetMs, progressed: batches > 0,
      });
      historyExpired = historyExpiration.expired;
      batches += historyExpiration.batches;
      batchMeasurements.push(...historyExpiration.batchMeasurements);
      hasMore ||= historyExpiration.hasMore;
      if (!hasMore && !Object.keys(tableFailures).length && compact) {
        // This touches queue-history.db, never queue.db. A non-incremental
        // history file reports its startup-exclusive prerequisite rather than
        // attempting a blocking full VACUUM beside the running server.
        historyCompaction = compactQueueAtIdle(history);
      }
    }
    historyStorage = queueStorageMetrics(history);
    history.close();
    // Re-run prompt eligibility after child-reference retirement releases FK
    // parents. The first full drain includes this final prompt/archive pass.
    hasMore ||= references.some(r=>r.parent==='prompts' && moved[r.child]>0);
    const drained = !hasMore && !Object.keys(tableFailures).length && historyExpiration?.skipped !== 'connections-busy';
    if (drained && !unmappedTables.length && exists(hot,'maintenance_sweep_watermarks')) {
      hot.prepare(`INSERT INTO maintenance_sweep_watermarks (sweep_key,successful_at,project_heads_json)
        VALUES ('queue-storage-full-drain',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'{}')
        ON CONFLICT(sweep_key) DO UPDATE SET successful_at=excluded.successful_at`).run();
    }
    // Compaction and the scheduler must use the same final backlog answer.
    hasMore &&= Object.values(moved).some(n => n > 0) || Object.values(historyExpired).some(n => n > 0);
    // Active prompts skip expiration but still need the existing idle retry.
    if (!hasMore && !Object.keys(tableFailures).length && compact) compaction=compactQueueAtIdle(hot);
    const status = unmappedTables.length || Object.keys(tableFailures).length ? 'degraded' : 'ok';
    const storage = { ...queueStorageMetrics(hot), status, unmappedTables, tableFailures };
    const elapsedMs = performance.now()-started;
    return {moved, status, unmappedTables, tableFailures, historyExpired, historyExpiration, batches, hasMore, elapsedMs, budgetHit: elapsedMs >= budgetMs,
      batchMeasurements, compaction, historyCompaction, historyVacuum, storage, historyStorage};
  } finally { if (history.open) history.close(); }
}
