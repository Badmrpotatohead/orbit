#!/usr/bin/env node
// One-time + reusable cleanup for compact COMPLETION_LOG.md index files.
//
// The compact index is meant to hold exactly ONE row per prompt number. A race
// between the parked-PTY safety-net finalizer and the process-exit finalizer
// could stack duplicate rows for the same prompt (e.g. a clean "Shipped/abc1234"
// row AND a stale "⚠️/none" placeholder row). insertCompactIndexRow is now
// idempotent so this can't recur, but existing logs still carry the duplicates.
//
// This collapses each prompt number to its single BEST row:
//   real commit  > "none"/empty/pending
//   ✅ Shipped    > ⚠️ Partial > ❌ Failed
// Ties keep the first (newest-first ordering) occurrence. Order is otherwise
// preserved. Backs up every file it changes to <file>.predupe-backup.
//
// Usage:
//   node scripts/dedupe-completion-index.mjs            # dry run (default)
//   node scripts/dedupe-completion-index.mjs --apply    # write changes
//   node scripts/dedupe-completion-index.mjs --apply <path-to-COMPLETION_LOG.md> [...]

import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const NORMALIZE = args.includes('--normalize');
const explicitPaths = args.filter((a) => !a.startsWith('--'));

const EXTERNAL_DELIMITER = '<!-- ORBIT_EXTERNAL_CHANGES_START -->';
const DEFAULT_HEADER = [
  '<!-- Orbit Compact Log — one line per entry, newest first -->',
  '<!-- Full notes: COMPLETION_LOG.archive.md -->',
  '<!-- Format: | #N | status | description | commit | date | -->',
];

// Newest-first: higher number first; for the same base, the lettered revision
// (#204a, logged after #204) sorts ahead of the bare number.
function cmpLabelDesc(a, b) {
  const na = parseInt(a, 10);
  const nb = parseInt(b, 10);
  if (na !== nb) return nb - na;
  const sa = String(a).replace(/^\d+/, '');
  const sb = String(b).replace(/^\d+/, '');
  if (sa === sb) return 0;
  return sa < sb ? 1 : -1; // 'a' (a suffix) ahead of '' (no suffix)
}

// Full structural rebuild for a degraded compact index: consolidate the header,
// keep the BEST single row per prompt number, sort newest-first, and preserve the
// external-changes section verbatim (minus any prompt rows that drifted into it).
function normalizeIndex(content) {
  const lines = content.split('\n');
  const delimIdx = lines.findIndex((l) => l.trim() === EXTERNAL_DELIMITER);

  // Recover the real header comment lines wherever they ended up; fall back to defaults.
  const header = DEFAULT_HEADER.map((def) => {
    const key = def.includes('Orbit Compact Log') ? 'Orbit Compact Log'
      : def.includes('Full notes') ? 'Full notes'
      : 'Format';
    return lines.find((l) => l.includes(key)) || def;
  });

  // Best row per label across the WHOLE file (index rows can live on either side
  // of the external delimiter once the file has degraded).
  const best = new Map(); // label -> { row, score }
  lines.forEach((line) => {
    const m = line.match(ROW_RE);
    if (!m) return;
    const [, label, status, , commit] = m;
    const score = scoreRow(status, commit);
    const prev = best.get(label);
    if (!prev || score > prev.score) best.set(label, { row: line.trim(), score });
  });

  // External section: from the delimiter to EOF, with stray prompt rows removed.
  let externalBlock = '';
  if (delimIdx !== -1) {
    externalBlock = lines.slice(delimIdx).filter((l) => !ROW_RE.test(l)).join('\n').replace(/\n+$/, '');
  }

  const ordered = [...best.keys()].sort(cmpLabelDesc).map((k) => best.get(k).row);
  let out = header.join('\n') + '\n' + ordered.join('\n') + '\n';
  if (externalBlock) out += '\n' + externalBlock + '\n';
  const changed = out !== content;
  return { changed, content: out, rowCount: ordered.length };
}

const ROW_RE = /^\|\s*#(\d+[a-z]*)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/;

function logPathsFromConfig() {
  const cfgPath = join(homedir(), '.orbit', 'config.json');
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const projects = cfg.projects || {};
    return Object.values(projects)
      .map((p) => (p && p.path ? join(p.path, p.completion_log || 'COMPLETION_LOG.md') : null))
      .filter((p) => p && existsSync(p));
  } catch (err) {
    console.error(`[dedupe] could not read ~/.orbit/config.json: ${err.message}`);
    return [];
  }
}

function scoreRow(status, commit) {
  let score = 0;
  const c = String(commit || '').trim().toLowerCase();
  if (c && c !== 'none' && c !== 'pending' && c !== 'n/a' && c !== '-') score += 100;
  const s = String(status || '').toLowerCase();
  if (/✅|shipped|complete/.test(s)) score += 3;
  else if (/⚠|partial/.test(s)) score += 1;
  // ❌/failed → +0
  return score;
}

function dedupeIndex(content) {
  const lines = content.split('\n');
  // First pass: index every row line by label.
  const groups = new Map(); // label -> [{ i, status, commit, score }]
  lines.forEach((line, i) => {
    const m = line.match(ROW_RE);
    if (!m) return;
    const [, label, status, , commit] = m;
    const entry = { i, status, commit, score: scoreRow(status, commit) };
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(entry);
  });
  const removeIdx = new Set();
  const removedDetail = [];
  for (const [label, entries] of groups) {
    if (entries.length < 2) continue;
    // Keep the highest score; tie → keep the first (newest-first).
    let best = entries[0];
    for (const e of entries) if (e.score > best.score) best = e;
    for (const e of entries) {
      if (e.i !== best.i) {
        removeIdx.add(e.i);
        removedDetail.push({ label, line: lines[e.i].trim() });
      }
    }
  }
  if (!removeIdx.size) return { changed: false, content, removedDetail };
  const kept = lines.filter((_, i) => !removeIdx.has(i));
  return { changed: true, content: kept.join('\n'), removedDetail };
}

const targets = explicitPaths.length ? explicitPaths : logPathsFromConfig();
if (!targets.length) {
  console.error('[dedupe] no target logs found');
  process.exit(1);
}

let totalRemoved = 0;
let filesChanged = 0;
for (const path of targets) {
  let content;
  try { content = readFileSync(path, 'utf8'); } catch { continue; }
  if (!content.includes('Orbit Compact Log')) continue; // only compact indexes

  if (NORMALIZE) {
    const before = (content.match(/^\|\s*#[0-9]/gim) || []).length;
    const { changed, content: next, rowCount } = normalizeIndex(content);
    if (!changed) continue;
    filesChanged += 1;
    totalRemoved += Math.max(0, before - rowCount);
    console.log(`\n${path}`);
    console.log(`  normalize: ${before} row(s) -> ${rowCount} unique row(s), sorted newest-first, header + external section restored`);
    if (APPLY) {
      copyFileSync(path, `${path}.predupe-backup`);
      writeFileSync(path, next);
      console.log(`  ✓ wrote (backup: ${path}.predupe-backup)`);
    }
    continue;
  }

  const { changed, content: next, removedDetail } = dedupeIndex(content);
  if (!changed) continue;
  filesChanged += 1;
  totalRemoved += removedDetail.length;
  console.log(`\n${path}`);
  for (const r of removedDetail) console.log(`  - drop #${r.label}: ${r.line}`);
  if (APPLY) {
    copyFileSync(path, `${path}.predupe-backup`);
    writeFileSync(path, next);
    console.log(`  ✓ wrote (backup: ${path}.predupe-backup)`);
  }
}

console.log(`\n[dedupe] ${APPLY ? 'applied' : 'DRY RUN'}${NORMALIZE ? ' (normalize)' : ''} — ${totalRemoved} row(s) removed across ${filesChanged} file(s)`);
if (!APPLY && totalRemoved) console.log('[dedupe] re-run with --apply to write changes');
