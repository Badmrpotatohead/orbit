#!/usr/bin/env node
// Re-decide recent verdicts from the agent's own report.
//
//   node scripts/heal-recent-verdicts.mjs                    # dry run, last 25
//   node scripts/heal-recent-verdicts.mjs --limit 40         # dry run, last 40
//   node scripts/heal-recent-verdicts.mjs --apply            # write them
//
// Deliberately BOUNDED. `inferred` decided 174 of the last 300 verdicts, so
// there are hundreds of historical rows this would touch; rewriting verdicts
// from a year of history is a different and riskier operation than correcting
// what the operator is currently looking at. Default is the recent window.
//
// Only ever moves a row TOWARD the agent's word. A row the agent called
// partial or failed is left alone -- the agent is the only thing that may
// declare a shortfall, and that includes shortfalls already recorded.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { agentReportAuthority } from '../src/displayed-outcome.js';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const numeric = flag => {
  const i = argv.indexOf(flag);
  return i >= 0 ? Number(argv[i + 1]) : null;
};
const LIMIT = numeric('--limit') || 25;
// Default is every project: a false partial on WorldGen reads exactly as badly
// as one on Orbit, and the operator's history timeline is fleet-wide.
const PROJECT = (() => { const i = argv.indexOf('--project'); return i >= 0 ? argv[i + 1] : null; })();
const dbPath = (() => { const i = argv.indexOf('--db'); return i >= 0 ? argv[i + 1] : join(process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit'), 'queue.db'); })();

if (!existsSync(dbPath)) {
  console.error(`[heal-verdicts] queue.db not found at ${dbPath}`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: !APPLY });
const rows = db.prepare(`
  SELECT id, project, prompt_number, status, verdict, verdict_source, report_status, report_summary, terminal_reason, verdict_evidence,
         integrated_commit_hash, commit_verified_hash, reported_commit_hash, run_commit_hash
    FROM prompts
   WHERE (? IS NULL OR project = ?)
     AND status NOT IN ('pending','pending_approval','running','finalizing','cancelled','superseded','archived')
   ORDER BY id DESC
   LIMIT ?
`).all(PROJECT, PROJECT, LIMIT);

console.log(`[heal-verdicts] ${APPLY ? 'APPLYING to' : 'DRY RUN over'} the last ${LIMIT} ${PROJECT || 'fleet'} rows`);

// Only the verdict is written, never verdict_source. The prompts table carries
// a CHECK constraint permitting only completion_log, result_file_recovery,
// inferred, manual and evidence_timeout -- so `agent_report`, which
// COMPLETION_VERDICT_SOURCES declares and ranks second only to `manual`,
// CANNOT BE STORED AT ALL. That is why inference wins by default: it is one of
// the handful of sources the schema will accept. Declared vocabulary with no
// writer, enforced by a constraint. Widening that CHECK means rebuilding the
// table, which is not something to do in passing; the display authority
// derives the source at read time and needs no column.
const update = APPLY
  ? db.prepare('UPDATE prompts SET verdict = ? WHERE id = ?')
  : null;

let changed = 0;
let agreed = 0;
let noReport = 0;
for (const row of rows) {
  const authority = agentReportAuthority({ row });
  if (!authority) { noReport += 1; continue; }
  const current = String(row.verdict || '').trim().toLowerCase();
  if (current === authority.verdict) { agreed += 1; continue; }
  // Never overwrite a shortfall the agent itself declared.
  if (current === 'partial' && authority.verdict !== 'shipped') { agreed += 1; continue; }
  changed += 1;
  console.log(`  #${row.prompt_number ?? row.id}  ${current || '(none)'} -> ${authority.verdict}`
    + `   [${row.project}; was source=${row.verdict_source || '-'}] ${authority.reason}`);
  if (APPLY) update.run(authority.verdict, row.id);
}

console.log(`\n[heal-verdicts] examined=${rows.length} corrected=${changed} already_agreed=${agreed} no_agent_report=${noReport}`);
if (!APPLY) console.log('[heal-verdicts] nothing written; re-run with --apply');
db.close();
