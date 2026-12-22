// The production source is read-only. All moves, retirement seals and simulated
// idle compaction operate exclusively on SQLite backup copies in the worktree.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getDatabase } from '../../src/db-driver.js';
import { runPromptArchiveOffThread } from '../../src/prompt-archive-maintenance.js';
import { HISTORY_TABLES } from '../../src/queue-retention-policy.js';
import { quote, installQueueHistoryReads, queueHistoryPath } from '../../src/queue-history.js';
import { queueStorageMetrics } from '../../src/queue-storage-maintenance.js';

const sourcePath = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
mkdirSync(output, {recursive:true});
const baselinePath = join(output,'baseline.db');
const backupPath = join(output,'queue.db');
if ([baselinePath,backupPath].includes(sourcePath)) throw new Error('Source must differ from backups');
const source = getDatabase(sourcePath,{readonly:true,fileMustExist:true,queueHistory:false});
try { await source.backup(baselinePath, { progress: progress => progress.totalPages }); } finally { source.close(); }
const baseline = getDatabase(baselinePath,{readonly:true,queueHistory:false});
await baseline.backup(backupPath, { progress: progress => progress.totalPages });
const initialMetrics = queueStorageMetrics(baseline);
const slices = [];
const started = performance.now();
let result;
do {
  result = await runPromptArchiveOffThread({storageMaintenance:true,compact:false,budgetMs:2000,maxBatches:100}, {dbPath:backupPath});
  slices.push(result);
  console.log(JSON.stringify({slice:slices.length,promptsMoved:result.moved,storageMoved:result.storageMaintenance?.moved,hasMore:result.hasMore}));
} while (result.hasMore);
const hot = getDatabase(backupPath,{queueHistory:false});
hot.prepare('ATTACH DATABASE ? AS baseline').run(baselinePath);
hot.prepare('ATTACH DATABASE ? AS history').run(queueHistoryPath(backupPath));
const counts = [];
const tableNames = baseline.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r=>r.name);
for (const table of tableNames.filter(t=>!['prompts','prompts_archive','api_usage_daily_rollup'].includes(t))) {
  const columns=baseline.prepare(`PRAGMA table_info(${quote(table)})`).all().map(c=>quote(c.name)).join(',');
  const hasHistory=!!hot.prepare("SELECT 1 FROM history.sqlite_schema WHERE type='table' AND name=?").get(table);
  const retained=`SELECT ${columns} FROM main.${quote(table)}${hasHistory ? ` UNION ALL SELECT ${columns} FROM history.${quote(table)}` : ''}`;
  const before=baseline.prepare(`SELECT COUNT(*) n FROM ${quote(table)}`).get().n;
  const after=hot.prepare(`SELECT COUNT(*) n FROM (${retained})${table==='maintenance_sweep_watermarks' ? " WHERE sweep_key NOT IN ('queue-storage-full-drain')" : ''}`).get().n;
  const missing=hot.prepare(`SELECT COUNT(*) n FROM (SELECT ${columns} FROM baseline.${quote(table)} EXCEPT SELECT * FROM (${retained}))`).get().n;
  counts.push({table,before,after,missing});
}
const promptColumns=baseline.prepare('PRAGMA table_info(prompts)').all().map(c=>c.name);
const archivedCols=new Set(baseline.prepare('PRAGMA table_info(prompts_archive)').all().map(c=>c.name));
const shared=promptColumns.filter(c=>archivedCols.has(c)).map(quote).join(',');
const beforePrompts=`SELECT ${shared} FROM baseline.prompts UNION ALL SELECT ${shared} FROM baseline.prompts_archive`;
const afterPrompts=`SELECT ${shared} FROM main.prompts UNION ALL SELECT ${shared} FROM main.prompts_archive UNION ALL SELECT ${shared} FROM history.prompts_archive`;
counts.push({table:'prompts+prompts_archive',before:hot.prepare(`SELECT COUNT(*) n FROM (${beforePrompts})`).get().n,
  after:hot.prepare(`SELECT COUNT(*) n FROM (${afterPrompts})`).get().n,
  missing:hot.prepare(`SELECT COUNT(*) n FROM (SELECT * FROM (${beforePrompts}) EXCEPT SELECT * FROM (${afterPrompts}))`).get().n});
const foreignKeyViolations=hot.pragma('foreign_key_check').length;
const initialForeignKeyViolations=baseline.pragma('foreign_key_check').length;
hot.exec('DETACH baseline; DETACH history');
// Simulate the later operator idle point only after proving preservation against
// the original snapshot. This changes no counts and never touches the live DB.
const activeRows=hot.prepare("SELECT id FROM prompts WHERE status IN ('running','launching','claimed','finalizing','awaiting_input','needs_input') OR launch_state IN ('claimed','launching')").all();
const idle=hot.transaction(()=>{ for(const r of activeRows) hot.prepare("UPDATE prompts SET status='waiting',launch_state=NULL WHERE id=?").run(r.id); });
// Prompt status triggers would create synthetic audit rows. Do not fire them in
// this offline simulation; restore them atomically before reopening the child.
hot.transaction(()=>{
  const triggers=hot.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='prompts'").all();
  for(const t of triggers) hot.exec(`DROP TRIGGER ${quote(t.name)}`);
  idle();
  for(const t of triggers) hot.exec(t.sql);
}).immediate();
hot.close(); baseline.close();
const compacted=await runPromptArchiveOffThread({storageMaintenance:true,budgetMs:2000,maxBatches:100}, {dbPath:backupPath});
const read=getDatabase(backupPath,{queueHistory:false});
installQueueHistoryReads(read);
const readerCounts={};
for(const table of HISTORY_TABLES.filter(t=>tableNames.includes(t))) readerCounts[table]=read.prepare(`SELECT COUNT(*) n FROM ${quote(table)}`).get().n;
const metrics=queueStorageMetrics(read);
read.close();
const report={initialMetrics,metrics,counts,foreignKeyViolations,initialForeignKeyViolations,readerCounts,
  simulatedIdleRows:activeRows.map(r=>r.id),totalDrainMs:performance.now()-started,
  compaction:compacted.storageMaintenance?.compaction,slices};
writeFileSync(join(output,'measurements.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({beforeBytes:initialMetrics.bytes,afterBytes:metrics.bytes,countsMatch:counts.every(r=>r.before===r.after&&r.missing===0),
  foreignKeyViolations,simulatedIdleRows:activeRows.length,compaction:report.compaction,slices:slices.length}));
if(counts.some(r=>r.before!==r.after||r.missing!==0)||foreignKeyViolations!==initialForeignKeyViolations||metrics.overLimit||!report.compaction?.compacted) process.exitCode=1;
