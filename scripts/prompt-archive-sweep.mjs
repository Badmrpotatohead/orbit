// Own connection, no initQueue(): startup migrations and server-side queue
// settlement must never run in a maintenance child.
import { getDatabase } from '../src/db-driver.js';
import { runPromptArchiveSweep } from '../src/queue.js';
import { runQueueStorageSlice, compactQueueAtIdle, queueStorageMetrics } from '../src/queue-storage-maintenance.js';

const db = getDatabase(process.argv[2], { fileMustExist: true, timeout: 0, queueHistory: false });
try {
  const options = JSON.parse(process.argv[3] || '{}');
  if (options.compactionOnly) {
    const completed = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='maintenance_sweep_watermarks'").get()
      && db.prepare("SELECT 1 FROM maintenance_sweep_watermarks WHERE sweep_key='queue-storage-full-drain'").get();
    const free = Number(db.pragma('freelist_count',{simple:true}));
    const compaction = completed && free > 0 ? compactQueueAtIdle(db) : {compacted:false,reason:'no-completed-drain'};
    const result = {moved:0,batches:0,hasMore:false,storageMaintenance:{compaction,storage:queueStorageMetrics(db)}};
    db.close();
    process.send?.({result},()=>process.exit(0));
    if (!process.send) process.exit(0);
  } else {
  const statements = [];
  const batches = [];
  const observed = options.profile ? new Proxy(db, { get(target, key) {
    const time = (sql, fn) => (...args) => {
      const started = performance.now();
      let result;
      try { result = fn(...args); }
      catch (error) { error.message += `; statement: ${String(sql).trim().slice(0, 250)}`; throw error; }
      statements.push({ sql: String(sql).trim().slice(0, 160), elapsedMs: performance.now() - started });
      return result;
    };
    if (key === 'exec') return sql => time(sql, target.exec.bind(target))(sql);
    if (key === 'prepare') return sql => {
      const statement = target.prepare(sql);
      return new Proxy(statement, { get(stmt, method) {
        const value = Reflect.get(stmt, method, stmt);
        return ['all', 'get', 'run'].includes(method) ? time(sql, value.bind(stmt))
          : typeof value === 'function' ? value.bind(stmt) : value;
      } });
    }
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) : db;
  const result = await runPromptArchiveSweep({ ...options, db: observed,
    onBatch: batch => { if (options.profile) batches.push(batch); } });
  if (options.storageMaintenance && !result.hasMore) {
    result.storageMaintenance = await runQueueStorageSlice(db, options);
    result.hasMore ||= result.storageMaintenance.hasMore;
  }
  if (options.profile) result.profile = { batches, statements };
  db.close();
  process.send?.({ result }, () => process.exit(0));
  if (!process.send) process.exit(0);
  }
} catch (error) {
  try { db.close(); } catch {}
  if (error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED') {
    process.send?.({ result: { moved: 0, batches: 0, hasMore: true, busy: true } }, () => process.exit(0));
    if (!process.send) process.exit(0);
  } else {
    process.send?.({ error: error?.message || String(error) }, () => process.exit(1));
    if (!process.send) process.exit(1);
  }
}
