#!/usr/bin/env node
// Batch monitor — the exit gate for pipeline changes (context/rules.md, "Pipeline changes" rule 6).
//
//   node scripts/batch-monitor.mjs start          take the baseline: cohort = every pending_approval row now
//   node scripts/batch-monitor.mjs                 append one sample (run every ~10 minutes)
//   node scripts/batch-monitor.mjs report          print the per-prompt table and the clean rate
//
// Reads ~/.orbit/queue.db read-only and the orbit.log slice since the last sample. Writes
// ~/.orbit/batch-monitor/{state.json,samples.jsonl,samples.md}. Never touches the server.
//
// Clean rate = rows that ended completed or partial (an agent's own verdict is not an
// infrastructure failure) over all terminal rows. Infra failures are failed, failed_setup,
// launch_failed, guard_dead, stalled, stuck, timeout, finalizing_blocked, evidence_incomplete —
// the same set the 2026-09-08 handoff used to measure the regression.

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, existsSync, appendFileSync, statSync, openSync, readSync, closeSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ORBIT_DIR = join(homedir(), '.orbit');
const OUT_DIR = join(ORBIT_DIR, 'batch-monitor');
const STATE = join(OUT_DIR, 'state.json');
const JSONL = join(OUT_DIR, 'samples.jsonl');
const MD = join(OUT_DIR, 'samples.md');
const LOG = join(ORBIT_DIR, 'orbit.log');
const PORT = Number(process.env.ORBIT_PORT || 4853);

const CLEAN = new Set(['completed', 'partial']);
const INFRA_FAIL = new Set(['failed', 'failed_setup', 'launch_failed', 'guard_dead', 'stalled', 'stuck', 'timeout', 'finalizing_blocked', 'evidence_incomplete']);
const NEUTRAL = new Set(['cancelled', 'canceled', 'superseded', 'unqueued', 'cleared_error']);
const LIVE = new Set(['launching', 'running', 'retrying', 'integrating', 'finalizing', 'pending', 'waiting', 'pending_approval', 'integrated_not_published']);

const cmd = process.argv[2] || 'sample';
mkdirSync(OUT_DIR, { recursive: true });
const db = new DatabaseSync(join(ORBIT_DIR, 'queue.db'), { readOnly: true });
const stamp = d => { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

if (cmd === 'start') {
  const cohortIds = db.prepare(`SELECT id FROM prompts WHERE status='pending_approval'`).all().map(r => r.id);
  const maxIdAtT0 = db.prepare(`SELECT max(id) m FROM prompts`).get().m;
  const now = new Date();
  writeFileSync(STATE, JSON.stringify({ t0: now.toISOString(), t0Local: stamp(now), cohortIds, maxIdAtT0, logOffset: statSync(LOG).size, samples: 0 }, null, 1));
  writeFileSync(JSONL, '');
  writeFileSync(MD, `# Batch monitor — started ${stamp(now)} — cohort ${cohortIds.length} rows\n\n| time | /version ms | rows by status | live | loop>1s / max ms | launch-hold max ms | wd skips | stage timeouts (cum.) | autopush fail | clean rate |\n|---|---|---|---|---|---|---|---|---|---|\n`);
  console.log(`baseline taken: ${cohortIds.length} rows pending approval (${cohortIds.map(i => 'q' + i).join(' ')}); anything created after id ${maxIdAtT0} joins the cohort`);
  process.exit(0);
}

if (!existsSync(STATE)) { console.error('no baseline — run `node scripts/batch-monitor.mjs start` before releasing the batch'); process.exit(2); }
const state = JSON.parse(readFileSync(STATE, 'utf8'));
const { t0, cohortIds, maxIdAtT0 } = state;

const rows = db.prepare(`SELECT id, project, prompt_number, status, launch_stage, review_verdict, substr(integrated_commit_hash,1,9) commit_hash, substr(error,1,160) error, started_at, completed_at
  FROM prompts WHERE id IN (${cohortIds.map(() => '?').join(',') || 'NULL'}) OR id > ? ORDER BY id`).all(...cohortIds, maxIdAtT0);
const attemptsFor = db.prepare(`SELECT count(*) n FROM prompt_launch_attempts WHERE queue_row_id=? AND claimed_at>=?`);
const timeoutsFor = db.prepare(`SELECT count(*) n FROM launch_stage_timeout_observations WHERE queue_row_id=? AND timed_out_at>=?`);

const terminal = rows.filter(r => CLEAN.has(r.status) || INFRA_FAIL.has(r.status) || NEUTRAL.has(r.status));
const clean = rows.filter(r => CLEAN.has(r.status));
const infra = rows.filter(r => INFRA_FAIL.has(r.status));
const judged = clean.length + infra.length;
const cleanRate = judged ? Math.round(100 * clean.length / judged) : null;
const cleanRateText = cleanRate == null ? 'n/a' : `${cleanRate}% (${clean.length}/${judged})`;

if (cmd === 'report') {
  console.log(`# Batch report — started ${state.t0Local}, ${state.samples} samples\n`);
  console.log(`| row | prompt | status | review | commit | attempts | 30s stage timeouts | started → done |\n|---|---|---|---|---|---|---|---|`);
  for (const r of rows) {
    console.log(`| q${r.id} | ${r.project} #${r.prompt_number} | ${r.status} | ${r.review_verdict || '—'} | ${r.commit_hash || '—'} | ${attemptsFor.get(r.id, t0).n} | ${timeoutsFor.get(r.id, t0).n} | ${(r.started_at || '').slice(11, 16)} → ${(r.completed_at || '').slice(11, 16)} |`);
  }
  console.log(`\nclean rate: ${cleanRateText} · infra failures: ${infra.length} · neutral (cancelled/superseded): ${terminal.length - judged} · still live: ${rows.length - terminal.length}`);
  if (infra.length) for (const r of infra) console.log(`  FAIL q${r.id} #${r.prompt_number} ${r.status}: ${r.error || ''}`);
  const stages = db.prepare(`SELECT stage, budget_ms, count(*) n, round(avg(elapsed_ms)) elapsed, round(avg(event_loop_hold_ms)) hold FROM launch_stage_timeout_observations WHERE timed_out_at >= ? GROUP BY stage, budget_ms`).all(t0);
  if (stages.length) { console.log('\nlaunch stage timeouts:'); for (const s of stages) console.log(`  ${s.stage} budget ${s.budget_ms}ms × ${s.n}, avg elapsed ${s.elapsed}ms, avg max observed event-loop delay ${s.hold}ms`); }
  console.log(`\nperformance table: ${MD}`);
  process.exit(0);
}

// ---- sample
let versionMs = -1;
try { const s = performance.now(); await fetch(`http://127.0.0.1:${PORT}/version`, { signal: AbortSignal.timeout(20000) }); versionMs = Math.round(performance.now() - s); } catch {}

const byStatus = {}; for (const r of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
const timeouts = db.prepare(`SELECT stage, count(*) n FROM launch_stage_timeout_observations WHERE timed_out_at >= ? GROUP BY stage`).all(t0);

let offset = state.logOffset ?? 0;
const size = statSync(LOG).size;
if (size < offset) offset = 0; // rotated
let chunk = '';
if (size > offset) { const fd = openSync(LOG, 'r'); const buf = Buffer.alloc(size - offset); readSync(fd, buf, 0, buf.length, offset); closeSync(fd); chunk = buf.toString('utf8'); }
let blockedOver1s = 0, blockedMax = 0, launchHoldMax = 0, watchdogSkips = 0, autopushFail = 0;
for (const l of chunk.split('\n')) {
  let m;
  if ((m = l.match(/Event loop blocked ([\d.]+)(ms|s) during/))) { const ms = m[2] === 's' ? Number(m[1]) * 1000 : Number(m[1]); if (ms >= 1000) blockedOver1s++; blockedMax = Math.max(blockedMax, ms); }
  if ((m = l.match(/\[launch-hold\].*max_observed_event_loop_delay_ms=([\d.]+)/))) launchHoldMax = Math.max(launchHoldMax, Number(m[1]));
  if (/skipped: event loop degraded/.test(l)) watchdogSkips++;
  if (/\[auto-push\] FAILED/.test(l)) autopushFail++;
}

const now = new Date();
const live = rows.filter(r => !CLEAN.has(r.status) && !INFRA_FAIL.has(r.status) && !NEUTRAL.has(r.status) && r.status !== 'pending_approval')
  .map(r => `${r.project}#${r.prompt_number}:${r.status}${r.launch_stage ? '@' + r.launch_stage : ''}`);
const sample = { at: now.toISOString(), versionMs, rows: byStatus, live, infraFailures: infra.map(r => `${r.project}#${r.prompt_number}:${r.status}`), timeouts, cleanRate, log: { blockedOver1s, blockedMaxMs: Math.round(blockedMax), launchHoldMaxMs: Math.round(launchHoldMax), watchdogSkips, autopushFail } };
appendFileSync(JSONL, JSON.stringify(sample) + '\n');
appendFileSync(MD, `| ${stamp(now)} | ${versionMs} | ${Object.entries(byStatus).map(([k, v]) => k + '=' + v).join(' ')} | ${live.join(' ') || '-'} | ${blockedOver1s} / ${Math.round(blockedMax)} | ${Math.round(launchHoldMax)} | ${watchdogSkips} | ${timeouts.map(t => t.stage + '×' + t.n).join(' ') || '-'} | ${autopushFail} | ${cleanRateText} |\n`);
writeFileSync(STATE, JSON.stringify({ ...state, logOffset: size, samples: (state.samples || 0) + 1 }, null, 1));
console.log(JSON.stringify(sample, null, 1));
console.log(`clean rate so far: ${cleanRateText} · live: ${live.length} · all terminal: ${rows.length === terminal.length}`);
