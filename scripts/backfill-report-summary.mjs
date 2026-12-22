// ============================================================
// Orbit — Backfill report_summary from run-result files (#5055)
// ============================================================
// Many run-result files (<projectRoot>/.orbit/runs/<queueRowId>.result.json)
// captured the agent's real run summary in `agentSummary`, but that summary was
// never persisted into the DB `prompts.report_summary` column. When
// report_summary is NULL the completion card falls back to echoing the commit
// subject/title. This one-time backfill copies a REAL (post-filter) agentSummary
// into report_summary for every row whose report_summary is still empty.
//
// SAFETY (do not weaken):
//   - ADDITIVE ONLY. Writes report_summary ONLY when it is currently NULL/empty.
//     Never overwrites an existing non-empty value.
//   - Touches NO other column (only report_summary + updated_at).
//   - Idempotent: a second run updates nothing new.
//   - Filters garbage with the SAME resolver used by the cards, so template-echo
//     scaffolds ("[caveats, follow-ups, known issues …]"), rejection strings, and
//     commit-subject/title echoes are never persisted.
//
// Run (dry-run preview, writes nothing):
//   node --experimental-sqlite scripts/backfill-report-summary.mjs
// Apply the changes:
//   node --experimental-sqlite scripts/backfill-report-summary.mjs --apply
// ============================================================

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { realCompletionNote } from '../src/completion-summary-resolver.js';

const APPLY = process.argv.includes('--apply');
const orbitDir = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
const configPath = join(orbitDir, 'config.json');
const queueDbPath = join(orbitDir, 'queue.db');

function loadProjects() {
  let config;
  try { config = JSON.parse(readFileSync(configPath, 'utf8')); }
  catch (err) { console.error(`[backfill] cannot read config at ${configPath}: ${err?.message || err}`); process.exit(1); }
  return config?.projects && typeof config.projects === 'object' ? config.projects : {};
}

// Parse the queueRowId from a `<id>.result.json` filename. Returns null for
// anything that is not a plain integer id (defensive against stray files).
function rowIdFromFilename(filename) {
  const m = String(filename || '').match(/^(\d+)\.result\.json$/i);
  return m ? Number(m[1]) : null;
}

function main() {
  const projects = loadProjects();
  if (!existsSync(queueDbPath)) {
    console.error(`[backfill] queue.db not found at ${queueDbPath}`);
    process.exit(1);
  }
  const db = new DatabaseSync(queueDbPath);
  // Prepared once; report_summary is only ever written when still empty.
  const selectRow = db.prepare('SELECT id, project, content, report_summary FROM prompts WHERE id = ?');
  const updateRow = db.prepare(`
    UPDATE prompts
       SET report_summary = ?,
           updated_at = CURRENT_TIMESTAMP
     WHERE id = ?
       AND (report_summary IS NULL OR TRIM(report_summary) = '')
  `);

  let grandUpdated = 0;
  let grandScanned = 0;
  let grandRejected = 0;

  for (const [slug, project] of Object.entries(projects)) {
    const projectRoot = project?.path;
    if (!projectRoot) continue;
    const runsDir = join(projectRoot, '.orbit', 'runs');
    if (!existsSync(runsDir)) continue;

    let files = [];
    try { files = readdirSync(runsDir).filter((f) => /\.result\.json$/i.test(f)); }
    catch { continue; }

    let updated = 0;
    let rejected = 0;

    for (const file of files) {
      const rowId = rowIdFromFilename(file);
      if (rowId == null) continue;
      grandScanned++;

      let parsed = null;
      try { parsed = JSON.parse(readFileSync(join(runsDir, file), 'utf8')); } catch { continue; }
      const rawSummary = typeof parsed?.agentSummary === 'string' ? parsed.agentSummary.trim() : '';
      if (!rawSummary) continue;

      const row = selectRow.get(rowId);
      // Result files are keyed by the GLOBAL row id but live under a project root;
      // confirm the row actually belongs to this project before touching it.
      if (!row || row.project !== slug) continue;
      // Additive only — skip rows that already carry a summary.
      if (String(row.report_summary || '').trim()) continue;

      // Same filter the cards use: reject placeholders, template scaffolds,
      // rejection strings, and commit-subject/title echoes.
      const title = String(row.content || '').split(/\r?\n/)[0] || null;
      const real = realCompletionNote(rawSummary, { title });
      if (!real) { rejected++; continue; }

      if (APPLY) {
        const info = updateRow.run(real, rowId);
        if (info.changes > 0) updated++;
      } else {
        updated++; // dry-run: count what WOULD be written
      }
    }

    if (updated || rejected) {
      console.log(`[backfill] ${slug}: ${APPLY ? 'updated' : 'would update'} ${updated} row(s), rejected ${rejected} garbage/echo summary(ies)`);
    }
    grandUpdated += updated;
    grandRejected += rejected;
  }

  db.close();
  console.log('');
  console.log(`[backfill] ${APPLY ? 'APPLIED' : 'DRY-RUN'} — scanned ${grandScanned} result file(s); ${APPLY ? 'updated' : 'would update'} ${grandUpdated} row(s); rejected ${grandRejected} non-real summary(ies).`);
  if (!APPLY) console.log('[backfill] Re-run with --apply to persist these changes.');
}

main();
