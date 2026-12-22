// GATE 2 proof — the view's data source is the cached git+DB projection.
//
// Builds the projection cache to a TEMP dir (so it can't touch the real one),
// reads it back from disk, maps through the same toViewEntry the server uses,
// and asserts the dashboard-facing contract. Also confirms the cache file is a
// real persisted artifact (survives "restart" = a fresh read).
//
// DB rows come via node:sqlite (better-sqlite3 is Electron-ABI only); the
// server injects an equivalent getProjectionPromptRows-backed callback.
//
// Usage:  node scripts/test-projection-cache.mjs

import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, rmSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { regenerateProjectionCache, readProjectionCache, projectionCachePath } from '../src/completion-projection-cache.js';
import { toViewEntry } from '../src/completion-projection.js';

const IS_PATH = 'C:/Sivants Projects/Image Studio';
const SLUG = 'imagestudio';
const BASE = join(tmpdir(), `orbit-projection-test-${process.pid}`);

function getPromptRows(slug) {
  const db = new DatabaseSync(join(homedir(), '.orbit', 'queue.db'), { readOnly: true });
  const rows = db.prepare(
    `SELECT id, prompt_number, status, model, metadata, content, started_at, completed_at, updated_at
     FROM prompts WHERE project = ? AND prompt_number IS NOT NULL AND TRIM(prompt_number) <> ''
     ORDER BY id DESC`
  ).all(slug);
  db.close();
  return rows;
}

const checks = [];
const check = (name, pass, detail) => checks.push({ name, pass, detail });

try {
  // ── Build the cache (full rebuild, like a manual Refresh) ──
  const built = regenerateProjectionCache(SLUG, { projectPath: IS_PATH, getPromptRows, baseDir: BASE });

  // 1. Cache file is a real persisted artifact
  const cachePath = projectionCachePath(SLUG, BASE);
  check('cache file written to disk', existsSync(cachePath), cachePath);
  check('cache records git HEAD (feeds Phase-3 incremental)', !!built.head, `head=${built.head?.slice(0, 8)} count=${built.count}`);

  // ── Re-read from disk (simulates a fresh process / restart) ──
  const reread = readProjectionCache(SLUG, BASE);
  check('cache re-readable after write (survives restart)', !!reread && Array.isArray(reread.entries), `entries=${reread?.entries?.length}`);

  // ── Map through the server's view mapper ──
  const view = (reread.entries || []).map(toViewEntry);
  const byNum = new Map(view.filter(e => e.number).map(e => [e.number, e]));
  const manual = view.filter(e => e.source === 'manual');

  // 2. #238 and #239 are DISTINCT entries with their own commits
  const v238 = byNum.get('238');
  const v239 = byNum.get('239');
  check('#238 distinct → f9763f4, status "✅ Shipped"',
    !!v238 && v238.commit?.startsWith('f9763f4') && v238.status === '✅ Shipped',
    v238 ? `commit=${v238.commit?.slice(0, 8)} status="${v238.status}"` : 'MISSING');
  check('#239 distinct → 52e0b28 (its own)',
    !!v239 && v239.commit?.startsWith('52e0b28'),
    v239 ? `commit=${v239.commit?.slice(0, 8)}` : 'MISSING');
  check('#238 and #239 are different entries with different commits',
    !!v238 && !!v239 && v238.commit !== v239.commit,
    `238=${v238?.commit?.slice(0, 8)} 239=${v239?.commit?.slice(0, 8)}`);

  // 3. #240 shows eb2aafb (NOT #239's 52e0b28 — the original bug)
  const v240 = byNum.get('240');
  check('#240 → eb2aafb (NOT 52e0b28)',
    !!v240 && v240.commit?.startsWith('eb2aafb') && v240.commit !== v239?.commit,
    v240 ? `commit=${v240.commit?.slice(0, 8)}` : 'MISSING');

  // 4. Manual commits show as "manual" (number null, source manual, no status chip)
  check('manual entries present (number=null, source=manual)',
    manual.length >= 1 && manual[0].number === null && manual[0].status === '',
    `count=${manual.length} e.g. "${manual[0]?.description}" (${manual[0]?.commit?.slice(0, 8)})`);

  // 5. Collisions show primary + secondary
  check('#239 collision → primary + secondary[ed50c13]',
    !!v239 && Array.isArray(v239.secondary) && v239.secondary.some(s => String(s.commit).startsWith('ed50c13')),
    v239 ? `secondary=[${v239.secondary.map(s => s.commit).join(',')}]` : 'MISSING');

  // ── Report ──
  console.log('\n=== GATE 2 — View reads the cached projection (imagestudio) ===');
  console.log(`cache: ${cachePath}\nentries: ${view.length}   manual: ${manual.length}\n`);
  let allPass = true;
  for (const c of checks) {
    console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}\n         ${c.detail}`);
    if (!c.pass) allPass = false;
  }

  console.log('\n--- view entries #237–#241 (as the dashboard receives them) ---');
  for (const n of ['241', '240', '239', '238', '237']) {
    const e = byNum.get(n);
    if (!e) { console.log(`  #${n}: <absent>`); continue; }
    const sec = e.secondary.length ? `  +secondary[${e.secondary.map(s => s.commit).join(',')}]` : '';
    console.log(`  #${e.number}  ${String(e.commit).slice(0, 8)}  "${e.status}"  cx=${e.complexity || '-'}${sec}`);
  }
  console.log('\n--- sample manual view entries ---');
  for (const e of manual.slice(0, 3)) console.log(`  number=${e.number}  status="${e.status}"  ${String(e.commit).slice(0, 8)}  "${e.description}"`);

  console.log(`\n=== ${allPass ? 'ALL GATE-2 CHECKS PASSED' : 'GATE-2 FAILURES PRESENT'} ===\n`);
  rmSync(BASE, { recursive: true, force: true });
  process.exit(allPass ? 0 : 1);
} catch (err) {
  try { rmSync(BASE, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('GATE 2 test error:', err);
  process.exit(1);
}
