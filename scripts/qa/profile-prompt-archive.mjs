// Read-only live source; all archive writes target a better-sqlite3 backup.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { getDatabase } from '../../src/db-driver.js';
import { runPromptArchiveOffThread } from '../../src/prompt-archive-maintenance.js';

const sourcePath = resolve(process.argv[2]);
const outputDir = resolve(process.argv[3]);
mkdirSync(outputDir, { recursive: true });
const backupPath = join(outputDir, 'queue-backup.db');
if (sourcePath === backupPath) throw new Error('backup must differ from source');
const source = getDatabase(sourcePath, { readonly: true, fileMustExist: true });
try { await source.backup(backupPath); } finally { source.close(); }
const readCounts = () => {
  const copy = getDatabase(backupPath, { readonly: true, fileMustExist: true });
  try {
    return { ...copy.prepare(`SELECT (SELECT COUNT(*) FROM prompts) AS hot,
      (SELECT COUNT(*) FROM prompts_archive) AS archived`).get(),
      foreignKeyViolations: copy.pragma('foreign_key_check').length };
  } finally { copy.close(); }
};
const before = readCounts();
const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
const started = performance.now();
const slices = [];
let hasMore = true;
while (hasMore) {
  const result = await runPromptArchiveOffThread({ profile: true, budgetMs: 2000, maxBatches: 100 }, { dbPath: backupPath });
  slices.push(result);
  hasMore = result.hasMore;
  console.log(JSON.stringify({ slice: slices.length, elapsedMs: result.elapsedMs, moved: result.moved,
    batches: result.batches, hasMore }));
}
lag.disable();
const statements = slices.flatMap(slice => slice.profile.statements);
const batches = slices.flatMap(slice => slice.profile.batches);
const report = { sourcePath, backupPath, totalDrainMs: performance.now() - started,
  before, after: readCounts(),
  firstBatchMs: slices[0]?.profile.batches[0]?.sinceStartMs,
  maxStatement: statements.reduce((a, b) => a.elapsedMs > b.elapsedMs ? a : b),
  statementsOver250Ms: statements.filter(s => s.elapsedMs > 250),
  eventLoop: { maxMs: lag.max / 1e6, p99Ms: lag.percentile(99) / 1e6 },
  slices, batches };
writeFileSync(join(outputDir, 'measurements.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, slices: slices.length, batches: batches.length }));
if (report.before.hot + report.before.archived !== report.after.hot + report.after.archived
  || report.after.foreignKeyViolations !== report.before.foreignKeyViolations
  || report.statementsOver250Ms.length) process.exitCode = 1;
