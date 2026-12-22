#!/usr/bin/env node
// pipeline-truth.mjs — answer "did my prompts actually work?" without trusting
// any badge, card, or agent report. Reads queue.db and git directly.
//
//   node scripts/pipeline-truth.mjs            # last 12 hours, orbit
//   node scripts/pipeline-truth.mjs 48 orbit   # last 48 hours
//
// Every line is derived from git or the DB. Nothing here reads Orbit's own
// verdict machinery, so it cannot inherit its bugs.
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from '../src/managed-child-process.js';
import os from 'node:os';
import path from 'node:path';

const HOURS = Number(process.argv[2] || 12);
const SLUG = process.argv[3] || 'orbit';

const cfg = JSON.parse(execFileSync('node', ['-e',
  `const fs=require('fs'),os=require('os'),p=require('path');process.stdout.write(fs.readFileSync(p.join(os.homedir(),'.orbit','config.json'),'utf8'))`,
], { encoding: 'utf8' }));
const REPO = cfg.projects?.[SLUG]?.path;
if (!REPO) { console.error(`no path for project '${SLUG}'`); process.exit(1); }

const db = new DatabaseSync(path.join(os.homedir(), '.orbit', 'queue.db'), { readOnly: true });
const promptColumns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(row => row.name));
const optionalColumn = name => promptColumns.has(name) ? name : `NULL AS ${name}`;
// NOTE: several git commands (cat-file -e, merge-base --is-ancestor) succeed
// with NO stdout. Exit status is the signal, not output — conflating the two
// makes every existing commit look missing.
const git = (args) => {
  try {
    const out = execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return { ok: true, out: String(out).trim() };
  } catch {
    return { ok: false, out: '' };
  }
};

const since = new Date(Date.now() - HOURS * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
const rows = db.prepare(`
  SELECT id, prompt_number, status, report_status, report_summary, push_result,
         reported_commit_hash, commit_verified_hash,
         ${optionalColumn('run_commit_hash')}, ${optionalColumn('integrated_commit_hash')},
         ${optionalColumn('integration_method')}, completed_at
  FROM prompts WHERE project=? AND completed_at >= ? ORDER BY completed_at`).all(SLUG, since);

console.log(`\nPIPELINE TRUTH — ${SLUG}, last ${HOURS}h (${rows.length} finished)\n`);

const problems = [];
let clean = 0;

for (const r of rows) {
  const n = `#${r.prompt_number}`.padEnd(7);
  // The agent-reported/run identity remains provenance. Canonical reachability
  // is evaluated against the separately persisted integrated identity.
  const commit = r.integrated_commit_hash || r.commit_verified_hash || r.reported_commit_hash || null;
  const flags = [];

  const hasCommit = commit && commit !== 'none';
  const exists = hasCommit && git(['cat-file', '-e', `${commit}^{commit}`]).ok;

  // 1. Claimed a commit that does not exist in the repo.
  if (hasCommit && !exists) flags.push('COMMIT-MISSING');

  // 2. Commit exists but its work is not in HEAD (clobbered by a later commit).
  if (exists) {
    if (!git(['merge-base', '--is-ancestor', commit, 'HEAD']).ok) flags.push('NOT-IN-HEAD');
    else if (!git(['branch', '-r', '--contains', commit]).out) flags.push('UNPUSHED');
  }

  // 3. Finished with a commit but no push was ever recorded.
  if (hasCommit && !r.push_result) flags.push('PUSH-UNRECORDED');

  // 4. The agent's own words were never captured.
  if (!r.report_summary || !String(r.report_summary).trim()) flags.push('NO-AGENT-NOTES');

  // 5. The two verdict fields disagree.
  const s = String(r.status || '').toLowerCase();
  const rs = String(r.report_status || '').toLowerCase();
  if (rs.includes('ship') && ['failed', 'partial', 'error'].includes(s)) flags.push('VERDICT-CONTRADICTION');

  // 6. Not shipped, and no commit to explain why.
  if (['partial', 'failed'].includes(s) && !hasCommit) flags.push('NO-WORK-FOUND');

  if (flags.length) problems.push({ r, commit, flags });
  else clean++;
}

for (const { r, commit, flags } of problems) {
  console.log(`  ${`#${r.prompt_number}`.padEnd(8)} q${String(r.id).padEnd(6)} ${String(r.status).padEnd(10)} ${commit ? commit.slice(0, 9) : '---------'}  ${flags.join(' ')}`);
}
if (!problems.length) console.log('  no problems found.');

console.log(`\n  clean: ${clean}/${rows.length}`);
const ahead = git(["rev-list","--count","origin/master..master"]).out;
console.log(`  unpushed commits on master: ${ahead ?? '?'}`);

console.log('\nWHAT THE FLAGS MEAN');
console.log('  COMMIT-MISSING        claimed a commit that is not in the repo — the work is gone');
console.log('  NOT-IN-HEAD           commit exists but a later commit reverted it (concurrency clobber)');
console.log('  UNPUSHED              committed and in HEAD, but never pushed to the remote');
console.log('  PUSH-UNRECORDED       produced a commit but no push was ever attempted or logged');
console.log('  NO-AGENT-NOTES        the agent report was not captured; any summary shown is inferred');
console.log('  VERDICT-CONTRADICTION status and report_status disagree with each other');
console.log('  NO-WORK-FOUND         marked partial/failed and there is genuinely no commit');
console.log('');
console.log('  UNPUSHED / PUSH-UNRECORDED on real work = a false partial, not a failure.');
console.log('  NOT-IN-HEAD is the serious one: real work that got overwritten.');
console.log('');
console.log('  Cherry-picked runs are checked with integrated_commit_hash; run_commit_hash remains provenance.\n');
