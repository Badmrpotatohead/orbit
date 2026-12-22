#!/usr/bin/env node
// Program C phase 01 — one-shot re-derivation of stored run truth.
//
// Reads Git, compares it to what the row claims, and corrects the row. It never
// changes a verdict, never integrates, never pushes, and never touches a branch
// or ref. Correcting the record is the whole job.
//
//   node scripts/rederive-run-truth.mjs --dry-run           # report only
//   node scripts/rederive-run-truth.mjs --apply             # write corrections
//   node scripts/rederive-run-truth.mjs --apply --rows 10728,10726
//
// Batching contract: git spawns scale with the number of PROJECTS, not rows.
// The script prints its own spawn count so the claim stays falsifiable.

import { spawn } from '../src/managed-child-process.js';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import {
  readStoredRunIntegrationRows,
  observeGitRunTruth,
  applyDerivedRunTruth,
} from '../src/run-truth.js';

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : null;
};

const apply = has('--apply');
const dryRun = !apply;
const rowFilter = (valueOf('--rows') || '').split(',').map(Number).filter(Number.isFinite);
const projectFilter = valueOf('--project');
const sinceRowId = Number(valueOf('--since') || 0) || 0;
const limit = Number(valueOf('--limit') || 500) || 500;

const orbitHome = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
const dbPath = valueOf('--db') || join(orbitHome, 'queue.db');
const configPath = valueOf('--config') || join(orbitHome, 'config.json');

function runGit(cwd, args, { timeout = 15_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, timeout);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, status: -1, stdout: '', stderr: 'spawn failed' }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, status: code, stdout, stderr }); });
  });
}

const config = JSON.parse(readFileSync(configPath, 'utf8'));
const projectRoots = {};
const policies = {};
for (const [slug, project] of Object.entries(config.projects || {})) {
  projectRoots[slug] = project?.path || null;
  policies[slug] = {
    mode: project?.gitPublish?.mode || 'commit-only',
    remote: project?.gitPublish?.remote || 'origin',
    branch: project?.gitPublish?.branch || null,
  };
}

const db = new DatabaseSync(dbPath, { readOnly: dryRun });
let rows = readStoredRunIntegrationRows(db, 'git-rederive-candidates', {
  sinceRowId, limit, project: projectFilter,
});
if (rowFilter.length) rows = rows.filter((row) => rowFilter.includes(Number(row.id)));

console.log(`[rederive] ${rows.length} candidate row(s) from ${dbPath}`);
console.log(`[rederive] mode=${dryRun ? 'DRY RUN (read-only db handle)' : 'APPLY'}`);

const started = Date.now();
const { observations, spawns } = await observeGitRunTruth({
  rows, projectRoots, policies, runGit, log: (line) => console.log(line),
});
const observedMs = Date.now() - started;

const corrections = applyDerivedRunTruth({
  db, observations, dryRun, log: (line) => console.log(line),
});

console.log('');
console.log(`[rederive] observation: ${rows.length} row(s), ${spawns.total} git spawn(s), ${observedMs}ms`);
console.log(`[rederive] spawns per row: ${(spawns.total / Math.max(1, rows.length)).toFixed(3)}`);
console.log('');
if (!corrections.length) {
  console.log('[rederive] no corrections required');
} else {
  console.log('row\tprompt\tproject\tfield\tbefore -> after');
  for (const item of corrections) {
    console.log(`q${item.queueRowId}\t#${item.promptNumber || '?'}\t${item.project}\t${item.field}\t${item.before} -> ${item.after}\t(${item.reason})`);
  }
}
db.close();
