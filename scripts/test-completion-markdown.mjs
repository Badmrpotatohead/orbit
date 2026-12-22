// GATE 4 proof — markdown is a derived export; malformed input cannot corrupt it.
//
// Seeds COMPLETION_LOG.md with a deliberately malformed agent line ("239 - foo",
// no valid table row) plus a pre-existing legacy archive block, then regenerates
// FROM the projection (real imagestudio git + a synthetic DB row carrying a
// #239 note). Asserts the compact table is valid with #239 shown correctly, the
// malformed line is gone, no other row is corrupted, legacy archive is
// preserved, and the note lands in the archive.
//
// Usage:  node scripts/test-completion-markdown.mjs

import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fetchGitCommits, buildProjection } from '../src/completion-projection.js';
import { regenerateCompletionMarkdown, PROJECTION_NOTES_SENTINEL } from '../src/completion-markdown.js';
import { COMPACT_INDEX_HEADER, getCompletionArchivePath } from '../src/completion-log.js';

const IS_PATH = 'C:/Sivants Projects/Image Studio';
const BASE = join(tmpdir(), `orbit-md-test-${process.pid}`);
const MAIN = join(BASE, 'COMPLETION_LOG.md');
const ARCHIVE = getCompletionArchivePath(MAIN);
const NOTE_239 = 'GATE4-NOTE: overlay buttons fixed and prompt history persisted across reloads.';
const LEGACY_BLOCK = '## #100 — Legacy historical entry (must be preserved)\n**Status:** ✅ Shipped\n**Commit:** abc1234d\n**Notes:** This legacy note predates the projection and must survive regeneration.';

const checks = [];
const check = (name, pass, detail) => checks.push({ name, pass, detail });

function readRows(slug) {
  const db = new DatabaseSync(join(homedir(), '.orbit', 'queue.db'), { readOnly: true });
  const rows = db.prepare(
    `SELECT id, prompt_number, status, model, metadata, substr(content,1,2000) AS content, started_at, completed_at, updated_at
     FROM prompts WHERE project = ? AND prompt_number IS NOT NULL AND TRIM(prompt_number) <> '' ORDER BY id DESC`
  ).all(slug);
  db.close();
  return rows;
}

try {
  mkdirSync(BASE, { recursive: true });

  // ── Seed a CORRUPT main log: valid headers, a malformed agent line, junk ──
  writeFileSync(MAIN,
    COMPACT_INDEX_HEADER +
    '239 - foo\n' +                                   // malformed: no table row
    '| #240 | ✅ | half a row missing columns\n' +     // malformed row
    'garbage line that is not a row at all\n');
  // ── Seed legacy archive content (must be preserved) ──
  writeFileSync(ARCHIVE, LEGACY_BLOCK + '\n');

  // ── Build the projection from real git + DB, injecting a #239 DB note ──
  const commits = fetchGitCommits(IS_PATH, { limit: 500 });
  const rows = readRows('imagestudio').map(r => {
    if (String(r.prompt_number).toLowerCase() === '239') {
      let meta = {}; try { meta = r.metadata ? JSON.parse(r.metadata) : {}; } catch { meta = {}; }
      meta.notes = NOTE_239;
      return { ...r, metadata: JSON.stringify(meta) };
    }
    return r;
  });
  const entries = buildProjection({ commits, promptRows: rows });

  // ── Regenerate the markdown from the projection (twice → idempotency) ──
  regenerateCompletionMarkdown({ entries, mainPath: MAIN });
  const res = regenerateCompletionMarkdown({ entries, mainPath: MAIN });

  const main = readFileSync(MAIN, 'utf8');
  const archive = readFileSync(ARCHIVE, 'utf8');
  const mainLines = main.split('\n');

  // 1. Three header comments verbatim
  const headerOk = main.startsWith(COMPACT_INDEX_HEADER);
  check('three header comments preserved verbatim', headerOk,
    headerOk ? 'COMPACT_INDEX_HEADER intact' : `got: ${JSON.stringify(mainLines.slice(0, 3))}`);

  // 2. #239 row present with its own commit 52e0b28
  const row239 = mainLines.find(l => /^\| #239 \|/.test(l));
  check('#239 row present with its own commit 52e0b28',
    !!row239 && /\| 52e0b28/.test(row239), row239 || 'MISSING');

  // 3. #240 row intact with eb2aafb (not corrupted by the malformed seed)
  const row240 = mainLines.find(l => /^\| #240 \|/.test(l));
  check('#240 row intact with eb2aafb', !!row240 && /\| eb2aafb/.test(row240), row240 || 'MISSING');

  // 4. The malformed inputs are GONE
  check('malformed "239 - foo" line removed', !/^239 - foo$/m.test(main), 'searched main');
  check('malformed half-row / junk removed',
    !main.includes('half a row missing columns') && !main.includes('garbage line that is not a row'),
    'searched main');

  // 5. EVERY non-blank, non-comment line in main is a valid compact pipe-row
  const ROW_RE = /^\| #\S+ \| .+ \| .+ \| .+ \| .+ \|$/;
  const badLines = mainLines.filter(l => l.trim() && !l.trim().startsWith('<!--') && !ROW_RE.test(l));
  check('every content line is a valid compact pipe-row (table not corrupted)',
    badLines.length === 0, badLines.length ? `bad: ${JSON.stringify(badLines.slice(0, 3))}` : `all ${mainLines.filter(l => ROW_RE.test(l)).length} rows valid`);

  // 6. Note landed in the archive
  check('archive contains the derived-notes sentinel', archive.includes(PROJECTION_NOTES_SENTINEL), '');
  const has239Block = /## #239 — [^\n]*\n[\s\S]*?\*\*Notes:\*\* GATE4-NOTE:/.test(archive);
  check('#239 note landed in the archive (from the DB notes field)', has239Block,
    has239Block ? 'block + note present' : 'MISSING');

  // 7. Legacy archive content preserved (non-destructive), exactly once
  const legacyCount = (archive.match(/Legacy historical entry \(must be preserved\)/g) || []).length;
  const sentinelCount = (archive.match(/ORBIT_PROJECTION_NOTES/g) || []).length;
  check('legacy archive history preserved exactly once (non-destructive, idempotent)',
    legacyCount === 1 && sentinelCount === 1, `legacy=${legacyCount} sentinel=${sentinelCount}`);

  // ── Report ──
  console.log('\n=== GATE 4 — Markdown as derived export (malformed-input resistant) ===\n');
  let allPass = true;
  for (const c of checks) {
    console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}\n         ${c.detail}`);
    if (!c.pass) allPass = false;
  }
  console.log(`\nregenerated: ${res.rows} compact rows, ${res.notes} archive notes`);
  console.log('--- main head ---');
  console.log(mainLines.slice(0, 6).map(l => '  ' + l).join('\n'));
  console.log('--- archive #239 block ---');
  const blk = archive.split('\n').filter(l => /#239|GATE4-NOTE/.test(l));
  console.log(blk.map(l => '  ' + l).join('\n'));
  console.log(`\n=== ${allPass ? 'ALL GATE-4 CHECKS PASSED' : 'GATE-4 FAILURES PRESENT'} ===\n`);

  rmSync(BASE, { recursive: true, force: true });
  process.exit(allPass ? 0 : 1);
} catch (err) {
  try { rmSync(BASE, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error('GATE 4 test error:', err);
  process.exit(1);
}
