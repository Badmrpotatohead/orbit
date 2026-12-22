// GATE 1 proof for the git-as-source completion projection (Phase 1).
//
// Runs the PURE projection builder against REAL inputs:
//   - git commits from the Image Studio repo
//   - imagestudio prompt rows from ~/.orbit/queue.db (read via node:sqlite,
//     because better-sqlite3 is built for Electron's ABI and won't load here)
//
// Asserts every GATE-1 criterion and prints a pass/fail summary.
//
// Usage:  node scripts/test-completion-projection.mjs

import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fetchGitCommits, buildProjection } from '../src/completion-projection.js';

const IS_PATH = 'C:/Sivants Projects/Image Studio';
const SLUG = 'imagestudio';

function readPromptRows(slug) {
  const db = new DatabaseSync(join(homedir(), '.orbit', 'queue.db'), { readOnly: true });
  const rows = db.prepare(
    `SELECT id, prompt_number, status, model, metadata, content, started_at, completed_at, updated_at
     FROM prompts WHERE project = ? ORDER BY id DESC`
  ).all(slug);
  db.close();
  return rows;
}

const commits = fetchGitCommits(IS_PATH, { limit: 500 });
const promptRows = readPromptRows(SLUG);
const projection = buildProjection({ commits, promptRows });

const byNum = new Map(projection.filter(e => e.number).map(e => [e.number, e]));
const manual = projection.filter(e => e.source === 'manual');

const checks = [];
const check = (name, pass, detail) => { checks.push({ name, pass, detail }); };

// 1. #238 present with f9763f4
const e238 = byNum.get('238');
check('#238 → f9763f4', !!e238 && e238.shortCommit === 'f9763f4',
  e238 ? `commit=${e238.shortCommit} status=${e238.status} flags=[${e238.flags}]` : 'MISSING');

// 2. #239 present with ITS OWN 52e0b28 (NOT the ed50c13 completion-log chore)
const e239 = byNum.get('239');
check('#239 → 52e0b28 (its own, not the chore)', !!e239 && e239.shortCommit === '52e0b28',
  e239 ? `commit=${e239.shortCommit} secondary=[${e239.secondary.map(s => s.shortCommit).join(',')}]` : 'MISSING');

// 3. #240 present with ITS OWN eb2aafb (NOT #239's 52e0b28 — the original bug)
const e240 = byNum.get('240');
check('#240 → eb2aafb (NOT 52e0b28)', !!e240 && e240.shortCommit === 'eb2aafb' && e240.commit !== e239?.commit,
  e240 ? `commit=${e240.shortCommit}` : 'MISSING');

// 4. At least one non-prompt commit appears as source="manual"
check('≥1 manual (unnumbered) entry', manual.length >= 1,
  `count=${manual.length} e.g. "${manual[0]?.description}" (${manual[0]?.shortCommit})`);

// 5. At least one no-commit prompt sourced from the DB with a real status
const noCommit = projection.filter(e => e.source === 'orbit-prompt' && !e.commit && e.flags.includes('no-commit'));
const realStatus = noCommit.filter(e => ['failed', 'partial', 'cancelled'].includes(e.status));
check('≥1 no-commit prompt from DB (failed/partial/cancelled)', realStatus.length >= 1,
  realStatus.length ? `e.g. #${realStatus[0].number} status=${realStatus[0].status}` : `none (noCommit total=${noCommit.length})`);

// 6. Same-#NNN-twice resolves deterministically (newest non-chore primary,
//    older shown as secondary, NEITHER dropped)
const collision = e239;
const collisionOk = !!collision
  && collision.secondary.length >= 1
  && collision.shortCommit === '52e0b28'
  && collision.secondary.some(s => s.shortCommit === 'ed50c13');
check('same-#NNN-twice deterministic (primary+secondary, none dropped)', collisionOk,
  collision ? `primary=${collision.shortCommit} secondary=[${collision.secondary.map(s => s.shortCommit + (s.chore ? '(chore)' : '')).join(',')}]` : 'MISSING');

// ── Report ──
console.log('\n=== GATE 1 — Completion Projection (imagestudio) ===');
console.log(`git commits scanned: ${commits.length}   DB rows: ${promptRows.length}   projection entries: ${projection.length}\n`);
let allPass = true;
for (const c of checks) {
  console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}\n         ${c.detail}`);
  if (!c.pass) allPass = false;
}

console.log('\n--- imagestudio #237–#241 projection slice ---');
for (const n of ['241', '240', '239', '238', '237']) {
  const e = byNum.get(n);
  if (!e) { console.log(`  #${n}: <absent>`); continue; }
  const sec = e.secondary.length ? `  +secondary[${e.secondary.map(s => s.shortCommit).join(',')}]` : '';
  console.log(`  #${e.number}  ${e.shortCommit}  status=${e.status}  model=${e.model || '-'}  cx=${e.complexity || '-'}  flags=[${e.flags}]${sec}`);
  console.log(`        "${e.description}"`);
}

console.log('\n--- sample manual entries ---');
for (const e of manual.slice(0, 4)) {
  console.log(`  manual  ${e.shortCommit}  "${e.description}"`);
}

console.log('\n--- sample no-commit DB entries ---');
for (const e of realStatus.slice(0, 4)) {
  console.log(`  #${e.number}  (no commit)  status=${e.status}  "${e.description}"`);
}

console.log(`\n=== ${allPass ? 'ALL GATE-1 CHECKS PASSED' : 'GATE-1 FAILURES PRESENT'} ===\n`);
process.exit(allPass ? 0 : 1);
