#!/usr/bin/env node
// scripts/migrate-completion-log.mjs
//
// One-time structural migration of COMPLETION_LOG.md (#2381a).
// See:
//   - context/audits/audit-2375-completion-log-corruption.md
//   - src/completion-log.js  (isCompactFormat, COMPACT_HEADER_LINE)
//
// Goal: move all `## PROMPT #N` / `## #N` full blocks out of COMPLETION_LOG.md
// into COMPLETION_LOG.archive.md, then rebuild COMPLETION_LOG.md as a pure
// compact index. No code changes — once the data is clean, isCompactFormat()
// returns true and routing self-heals.
//
// Usage:
//   node scripts/migrate-completion-log.mjs               # DRY-RUN (no writes)
//   node scripts/migrate-completion-log.mjs --apply       # write both files

import { readFileSync, statSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isCompactFormat,
  COMPACT_HEADER_LINE,
  COMPACT_INDEX_HEADER,
  formatIndexRow,
  statusToIcon,
  cleanDescription,
} from '../src/completion-log.js';
import { protectedWrite, __protectedWriteInternals } from '../src/protected-write.js';

const { withCompletionLogLock } = __protectedWriteInternals;

const ROOT = process.cwd();
const MAIN_PATH = resolve(ROOT, 'COMPLETION_LOG.md');
const ARCHIVE_PATH = resolve(ROOT, 'COMPLETION_LOG.archive.md');

const APPLY = process.argv.includes('--apply');
const DRY = !APPLY;

const DELIM = '<!-- ORBIT_EXTERNAL_CHANGES_START -->';
const EXTERNAL_HEADER_BLOCK = [
  DELIM,
  '## External Changes',
  '<!-- Commits that touched this project but were not queued via Orbit -->',
  '',
  '| Commit | Description | Date | Source |',
  '|--------|-------------|------|--------|',
].join('\n');

// Tightened heading regex: require whitespace after leading #s so subsection
// markers like `### Pre-Flight Audit` and `### Notes` are NOT treated as
// prompt-entry headings.
const HEADING_RE = /^#{1,4}[ \t]+(?:PROMPT[ \t]+)?#[0-9A-Za-z]/i;
const ID_NUM_RE  = /^#{1,4}[ \t]+(?:PROMPT[ \t]+)?#([0-9]+[a-z]*)/i;
const ID_ANY_RE  = /^#{1,4}[ \t]+(?:PROMPT[ \t]+)?#([0-9A-Za-z][0-9A-Za-z_-]*)/i;

// Strict compact-row test: exactly 5 pipe cells, id is numeric (with optional letter suffix).
const COMPACT_ROW_RE  = /^\|\s*#\d+[a-z]*\s*\|[^\n]*\|[^\n]*\|[^\n]*\|[^\n]*\|\s*$/i;
// External commit-row test: starts with `| <7-40 hex chars> |`.
const EXTERNAL_ROW_RE = /^\|\s*[0-9a-f]{7,40}\s*\|/i;
const EXTERNAL_HEADER_RE     = /^\|\s*Commit\s*\|/i;
const EXTERNAL_SEPARATOR_RE  = /^\|[\s\-|]+\|\s*$/;
const EXTERNAL_SECTION_HDR_RE = /^##\s+External\s+Changes/i;

// 29 ids that the audit confirmed are already in the archive AND have a stray
// full block in main. Cross-check; the archive-id Set lookup catches the same
// thing, but we keep the explicit list as defence-in-depth.
const CATEGORY_A = new Set([
  '2051','2081','2082','2086','2087','2092','2104','2107','2108','2116',
  '2119','2134','2225','2233','2233a','2234','2235a','2246','2274','2277',
  '2292','2301','2309','2310','2315','2323','2332','2359','2371',
]);

// Single-layer mojibake decode. Uses explicit \u escapes because the source
// file's encoding of curly quotes vs ASCII quotes is unreliable and the
// in-file mojibake uses U+201D (`”`), not U+0022 (`"`).
//   â€"  = U+00E2 U+20AC U+201D  (UTF-8 of em-dash misread as CP1252)
//   â€™  = U+00E2 U+20AC U+2122  (right single quote)
//   â€œ  = U+00E2 U+20AC U+0153  (left double quote)
//   âœ…  = U+00E2 U+0153 U+2026  (✅ check mark)
//   â€   = U+00E2 U+20AC         (catch-all closing quote leftover)
// The catch-all MUST come last so it does not eat the more specific patterns.
// Also handle the partial-decode `€"` (U+20AC U+201D) that results from an
// earlier write stripping the leading `â`.
const MOJIBAKE_REPLACEMENTS = [
  ['â€”', '—'],   // em-dash mojibake → —
  ['â€™', "'"],        // right single quote mojibake → '
  ['â€œ', '"'],        // left double quote mojibake → "
  ['âœ…', '✅'],   // checkmark mojibake → ✅
  ['€”',        '—'],  // partial-decoded em-dash `€"` → —
  ['â€',        '"'],       // catch-all closing quote → "
];

function decodeMojibake(input) {
  let s = String(input ?? '');
  for (const [from, to] of MOJIBAKE_REPLACEMENTS) s = s.split(from).join(to);
  return s;
}

function lines(s) {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

function abort(msg) {
  console.error(`\n*** ABORT: ${msg}`);
  process.exit(2);
}

function extractHeadingId(line) {
  const num = line.match(ID_NUM_RE);
  if (num) return { id: num[1].toLowerCase(), kind: 'numeric' };
  const any = line.match(ID_ANY_RE);
  if (any) return { id: any[1].toLowerCase(), kind: 'irregular' };
  return { id: null, kind: 'unparsed' };
}

function parseCompactRowCells(line) {
  const cells = line.split('|').slice(1, -1).map(c => c.trim());
  if (cells.length < 5) return null;
  const idMatch = cells[0].match(/^#(\d+[a-z]*)$/i);
  if (!idMatch) return null;
  return {
    number: idMatch[1].toLowerCase(),
    status: cells[1],
    description: cells[2],
    commit: cells[3],
    date: cells[4],
  };
}

function descriptionFromHeading(headLine) {
  const m = headLine.match(/^#{1,4}[ \t]+(?:PROMPT[ \t]+)?#[0-9A-Za-z][0-9A-Za-z_-]*\s*[-—–:]?\s*(.*)$/);
  return m ? m[1].trim() : '';
}

function extractFullBlockMetadata(blockText) {
  const head = blockText.split('\n', 1)[0];
  const idInfo = extractHeadingId(head);
  if (!idInfo.id) return null;
  const statusM = blockText.match(/\*\*Status:\*\*\s*([^\n]*)/i);
  const commitM = blockText.match(/\*\*Commit:\*\*\s*([^\n]*)/i);
  const dateM   = blockText.match(/\*\*Date:\*\*\s*([^\n]*)/i);
  return {
    number: idInfo.id,
    kind: idInfo.kind,
    description: cleanDescription(decodeMojibake(descriptionFromHeading(head))),
    status: statusM ? statusM[1].trim() : '',
    commit: commitM ? commitM[1].trim() : '',
    date:   dateM   ? dateM[1].trim()   : '',
  };
}

// Newest-first comparator: numeric ids ranked above irregular; within numeric,
// higher number first; within same number, non-empty suffix before empty (so
// 2364b > 2364a > 2364), then by suffix descending.
function cmpDescNewestFirst(a, b) {
  const aNum = /^\d/.test(a), bNum = /^\d/.test(b);
  if (aNum && !bNum) return -1;
  if (!aNum && bNum) return 1;
  if (!aNum && !bNum) return a < b ? 1 : a > b ? -1 : 0;
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (na !== nb) return nb - na;
  const sa = a.replace(/^\d+/, '').toLowerCase();
  const sb = b.replace(/^\d+/, '').toLowerCase();
  if (sa === sb) return 0;
  if (sa === '') return 1;
  if (sb === '') return -1;
  return sa > sb ? -1 : 1;
}

function statusLabelForSynthetic(rawStatus) {
  const icon = statusToIcon(rawStatus);
  if (icon === '✅') return '✅ Shipped';
  if (icon === '⚠️') return '⚠️ Partial';
  if (icon === '❌') return '❌ Failed';
  if (icon === '⏭') return '⏭ Skipped';
  if (icon === '🚫') return '🚫 Cancelled';
  return rawStatus || '✅ Shipped';
}

function findArchiveBlockText(id, archiveText) {
  // Find first heading line for this id and slice to next heading or EOF.
  const idRe = id.replace(/[-]/g, '\\-');
  const re = new RegExp(
    `(^#{1,4}[ \\t]+(?:PROMPT[ \\t]+)?#${idRe}(?![A-Za-z0-9])[\\s\\S]*?)(?=\\n#{1,4}[ \\t]+(?:PROMPT[ \\t]+)?#|$)`,
    'im'
  );
  const m = archiveText.match(re);
  return m ? m[1] : null;
}

async function main() {
  console.log('=== migrate-completion-log (#2381a) ===');
  console.log('mode:', APPLY ? 'APPLY — will write files' : 'DRY-RUN — no writes');

  // ---- Pre-flight ----
  if (!existsSync(MAIN_PATH))    abort(`missing ${MAIN_PATH}`);
  if (!existsSync(ARCHIVE_PATH)) abort(`missing ${ARCHIVE_PATH}`);

  // 1) Queue-churn detector: mtime should be stable across a short window.
  const churn0 = statSync(MAIN_PATH).mtimeMs;
  await new Promise(r => setTimeout(r, 3500));
  const churn1 = statSync(MAIN_PATH).mtimeMs;
  if (churn0 !== churn1) {
    abort(`COMPLETION_LOG.md mtime changed during 3.5s pre-flight (${churn0} → ${churn1}). Another writer is active.`);
  }

  // 2) Read content + record the precise mtime at read-time so we can detect
  //    any concurrent write that lands between now and our atomic rename.
  const mainContent    = readFileSync(MAIN_PATH, 'utf8');
  const mainReadMtime  = statSync(MAIN_PATH).mtimeMs;
  const archiveContent = readFileSync(ARCHIVE_PATH, 'utf8');
  const archiveReadMtime = statSync(ARCHIVE_PATH).mtimeMs;
  console.log(`main:    ${mainContent.length.toLocaleString()} chars (mtime ${new Date(mainReadMtime).toISOString()})`);
  console.log(`archive: ${archiveContent.length.toLocaleString()} chars (mtime ${new Date(archiveReadMtime).toISOString()})`);

  // ---- Build archive id index ----
  const archiveNumeric   = new Set();
  const archiveIrregular = new Set();
  for (const ln of lines(archiveContent)) {
    if (!HEADING_RE.test(ln)) continue;
    const info = extractHeadingId(ln);
    if (info.kind === 'numeric')   archiveNumeric.add(info.id);
    if (info.kind === 'irregular') archiveIrregular.add(info.id);
  }
  console.log(`archive distinct numeric ids: ${archiveNumeric.size} | irregular: ${[...archiveIrregular].join(',') || '(none)'}`);

  // DEBUG: cross-check archive numeric count with a plain scan
  {
    const probe = new Set();
    for (const ln of String(archiveContent).replace(/\r\n/g, '\n').split('\n')) {
      const m = ln.match(ID_NUM_RE);
      if (m) probe.add(m[1].toLowerCase());
    }
    console.log(`  DEBUG inline-scan numeric: ${probe.size}`);
    const missing = [...probe].filter(x => !archiveNumeric.has(x));
    if (missing.length) console.log('  DEBUG ids in inline-scan but NOT in archiveNumeric:', missing.slice(0, 20).join(','));
    const extra = [...archiveNumeric].filter(x => !probe.has(x));
    if (extra.length) console.log('  DEBUG ids in archiveNumeric but NOT in inline-scan:', extra.slice(0, 20).join(','));
  }

  // ---- Walk main, classifying every line ----
  const mLines = lines(mainContent);
  const fullBlocks   = [];
  const compactRows  = [];
  const externalRows = [];
  const unknownLines = [];
  let i = 0;
  while (i < mLines.length) {
    const ln = mLines[i];
    const trim = ln.trim();

    if (trim === '' || trim === '---') { i++; continue; }
    if (trim.startsWith('<!--') && trim.endsWith('-->')) { i++; continue; }
    if (trim === DELIM)                   { i++; continue; }
    if (EXTERNAL_SECTION_HDR_RE.test(ln)) { i++; continue; }
    if (EXTERNAL_HEADER_RE.test(ln))      { i++; continue; }
    if (EXTERNAL_SEPARATOR_RE.test(ln))   { i++; continue; }
    if (EXTERNAL_ROW_RE.test(ln))         { externalRows.push(ln); i++; continue; }

    if (COMPACT_ROW_RE.test(ln)) {
      const parsed = parseCompactRowCells(ln);
      if (parsed) {
        // Peek ahead for glued **Model:** / **Notes:** / etc. that some
        // historical writes appended directly under a compact row.
        let j = i + 1;
        const glued = [];
        while (j < mLines.length) {
          const nx = mLines[j], nxTrim = nx.trim();
          if (HEADING_RE.test(nx) || COMPACT_ROW_RE.test(nx) || nxTrim === DELIM ||
              EXTERNAL_ROW_RE.test(nx) || EXTERNAL_HEADER_RE.test(nx) ||
              EXTERNAL_SEPARATOR_RE.test(nx) || EXTERNAL_SECTION_HDR_RE.test(nx)) break;
          if (/^\*\*(Notes|Model|Files changed|Status|Date|Commit|Runner|Queue Row ID):\*\*/i.test(nx)) {
            glued.push(nx); j++; continue;
          }
          if (nxTrim === '' || nxTrim === '---' || (nxTrim.startsWith('<!--') && nxTrim.endsWith('-->'))) {
            j++; continue;
          }
          // Looks like trailing body content for the prior row — capture it as glued.
          glued.push(nx); j++;
        }
        compactRows.push({
          ...parsed,
          startLine: i + 1,
          glued,
          gluedHasNotes: glued.some(l => /^\*\*Notes:\*\*/i.test(l)),
        });
        i = j; continue;
      }
    }

    if (HEADING_RE.test(ln)) {
      const startI = i;
      let j = i + 1;
      while (j < mLines.length) {
        const nx = mLines[j], nxTrim = nx.trim();
        if (HEADING_RE.test(nx) || COMPACT_ROW_RE.test(nx)) break;
        if (nxTrim === DELIM ||
            EXTERNAL_SECTION_HDR_RE.test(nx) ||
            EXTERNAL_HEADER_RE.test(nx) ||
            EXTERNAL_SEPARATOR_RE.test(nx) ||
            EXTERNAL_ROW_RE.test(nx)) break;
        j++;
      }
      // trim trailing blank lines and `---` from the captured block
      let endExcl = j;
      while (endExcl > startI + 1 &&
             (mLines[endExcl - 1].trim() === '' || mLines[endExcl - 1].trim() === '---')) {
        endExcl--;
      }
      const blockText = mLines.slice(startI, endExcl).join('\n');
      const meta = extractFullBlockMetadata(blockText) || {};
      fullBlocks.push({ startLine: startI + 1, text: blockText, ...meta });
      i = j; continue;
    }

    unknownLines.push({ i: i + 1, text: ln });
    i++;
  }

  console.log('\n--- parse results ---');
  console.log(`full blocks: ${fullBlocks.length}`);
  console.log(`compact rows: ${compactRows.length}`);
  console.log(`external table rows: ${externalRows.length}`);
  console.log(`compact rows with glued **Notes:**: ${compactRows.filter(r => r.gluedHasNotes).length}`);
  console.log(`unknown lines: ${unknownLines.length}`);
  if (unknownLines.length) {
    for (const u of unknownLines.slice(0, 10)) {
      console.log(`  L${u.i}: ${JSON.stringify(u.text.slice(0, 100))}`);
    }
  }

  // ---- Sanity ----
  if (fullBlocks.length < 480 || fullBlocks.length > 600) {
    abort(`full block count ${fullBlocks.length} outside sane window [480,600] — parser likely broken`);
  }
  const unparsed = fullBlocks.filter(b => !b.number);
  if (unparsed.length) {
    for (const u of unparsed.slice(0, 10)) console.log(`  UNPARSED L${u.startLine}: ${JSON.stringify(u.text.split('\n',1)[0].slice(0,90))}`);
    abort(`${unparsed.length} full block(s) without parseable id`);
  }

  // ---- Dedupe within-main; keep LAST occurrence (later = usually more recent) ----
  const blocksById = new Map();
  for (const b of fullBlocks) blocksById.set(b.number, b);
  const distinctBlocks = [...blocksById.values()];
  console.log(`distinct full-block ids (intra-main dedup): ${distinctBlocks.length}  (dropped ${fullBlocks.length - distinctBlocks.length} duplicates)`);

  // ---- Partition into migrate / skip-in-archive / skip-Category-A ----
  const migrateBlocks  = [];
  const skipInArchive  = [];
  const skipCategoryA  = [];
  for (const b of distinctBlocks) {
    if (b.kind === 'numeric') {
      if (archiveNumeric.has(b.number)) { skipInArchive.push(b.number); continue; }
      if (CATEGORY_A.has(b.number))     { skipCategoryA.push(b.number); continue; }
      migrateBlocks.push(b);
    } else {
      if (archiveIrregular.has(b.number)) { skipInArchive.push(b.number); continue; }
      migrateBlocks.push(b);
    }
  }
  console.log(`migrate: ${migrateBlocks.length}  |  skip (in archive): ${skipInArchive.length}  |  skip (Category A): ${skipCategoryA.length}`);

  // Cross-check Category A list against archive — should be a no-op
  const categoryANotInArchive = [...CATEGORY_A].filter(id => !archiveNumeric.has(id));
  if (categoryANotInArchive.length) {
    console.log('  ⚠ Category A ids NOT actually in archive:', categoryANotInArchive.join(','));
  }

  // ---- Glued-notes safety: synthesize blocks for rows whose id has no archive home ----
  const finalNumericIds   = new Set([...archiveNumeric,   ...migrateBlocks.filter(b => b.kind === 'numeric').map(b => b.number)]);
  const finalIrregularIds = new Set([...archiveIrregular, ...migrateBlocks.filter(b => b.kind === 'irregular').map(b => b.number)]);
  const finalAllArchive   = new Set([...finalNumericIds, ...finalIrregularIds]);

  const syntheticBlocks = [];
  for (const r of compactRows) {
    if (!r.gluedHasNotes) continue;
    if (finalAllArchive.has(r.number)) continue; // notes already in archive
    const desc = cleanDescription(decodeMojibake(r.description));
    const statusLabel = statusLabelForSynthetic(r.status);
    const dateField = r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date)
      ? `${r.date}T00:00:00.000Z` : r.date;
    const commitField = r.commit && r.commit.toLowerCase() !== 'none' ? r.commit : 'pending';
    const head = `## PROMPT #${r.number} — ${desc}`;
    const body = [
      `**Status:** ${statusLabel}`,
      `**Date:** ${dateField}`,
      `**Commit:** ${commitField}`,
      decodeMojibake(r.glued.join('\n')) || '**Notes:** (recovered from compact row glued metadata)',
      '',
      '---',
      '',
    ].join('\n');
    syntheticBlocks.push({ id: r.number, text: `${head}\n${body}` });
    finalNumericIds.add(r.number);
    finalAllArchive.add(r.number);
  }
  console.log(`synthesized full blocks for orphan glued-notes rows: ${syntheticBlocks.length}`);

  // ---- Build new archive: prepend (migrated + synthesized, newest-first) ----
  function buildBlockTextNormalized(b) {
    let text = decodeMojibake(b.text);
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
    if (!/\n---\s*$/.test(text)) text = text.replace(/\s+$/, '') + '\n\n---\n';
    return text;
  }
  const sortedMigrate = [...migrateBlocks].sort((x, y) => cmpDescNewestFirst(x.number, y.number));
  const sortedSynth   = [...syntheticBlocks].sort((x, y) => cmpDescNewestFirst(x.id, y.id));
  const prependParts = [];
  for (const b of sortedMigrate) prependParts.push(buildBlockTextNormalized(b));
  for (const b of sortedSynth)   prependParts.push(b.text);
  const prependedText = prependParts.join('\n');
  const newArchiveContent = prependedText + (prependedText.endsWith('\n') ? '' : '\n') + '\n' + archiveContent;

  // Verify archive numeric delta
  const newArchiveNumeric = new Set();
  for (const ln of lines(newArchiveContent)) {
    if (!HEADING_RE.test(ln)) continue;
    const info = extractHeadingId(ln);
    if (info.kind === 'numeric') newArchiveNumeric.add(info.id);
  }
  const archiveDelta = newArchiveNumeric.size - archiveNumeric.size;
  console.log('\n--- new archive ---');
  console.log(`distinct numeric ids: ${newArchiveNumeric.size}  (delta +${archiveDelta})`);
  // DEBUG: separately count headings in prependedText
  {
    let prepHeadings = 0, prepIds = new Set();
    for (const ln of lines(prependedText)) {
      if (!HEADING_RE.test(ln)) continue;
      prepHeadings++;
      const info = extractHeadingId(ln);
      if (info.kind === 'numeric') prepIds.add(info.id);
    }
    console.log(`  DEBUG prepend heading lines: ${prepHeadings}, distinct numeric ids in prepend: ${prepIds.size}`);
    if (syntheticBlocks.length) {
      console.log(`  DEBUG first synth heading line: ${JSON.stringify(syntheticBlocks[0].text.split('\n', 1)[0].slice(0, 100))}`);
      const synthIdsFound = syntheticBlocks.filter(s => prepIds.has(s.id));
      console.log(`  DEBUG synth ids found in prepend scan: ${synthIdsFound.length} of ${syntheticBlocks.length}`);
      console.log(`  DEBUG synth ids: ${syntheticBlocks.map(s => s.id).join(', ')}`);
      // Check overlap with migrateBlocks numeric ids
      const migrateNumericSet = new Set(migrateBlocks.filter(b => b.kind === 'numeric').map(b => b.number));
      const synthInMigrate = syntheticBlocks.filter(s => migrateNumericSet.has(s.id));
      console.log(`  DEBUG synth ids ALSO in migrate set: ${synthInMigrate.length} -> ${synthInMigrate.map(s => s.id).join(', ')}`);
      const migrateNoKind = migrateBlocks.filter(b => b.kind !== 'numeric' && b.kind !== 'irregular');
      console.log(`  DEBUG migrate blocks with unexpected kind: ${migrateNoKind.length}`);
      const migrateKindCounts = migrateBlocks.reduce((a, b) => { a[b.kind || 'undef'] = (a[b.kind || 'undef'] || 0) + 1; return a; }, {});
      console.log(`  DEBUG migrate kind breakdown:`, migrateKindCounts);
    }
  }
  console.log(`(audit anchored at +456 on a 2026-05-22 snapshot; the file kept growing while routing was broken so the real delta is higher)`);
  if (archiveDelta < 400 || archiveDelta > 550) {
    abort(`archive numeric delta ${archiveDelta} outside sane window [400,550]`);
  }

  // ---- Build new compact index ----
  // Final index ids = (every distinct id present anywhere in new archive) ∪ (every distinct compact-row id in current main).
  const finalAllInArchive = new Set();
  for (const ln of lines(newArchiveContent)) {
    if (!HEADING_RE.test(ln)) continue;
    const info = extractHeadingId(ln);
    if (info.id) finalAllInArchive.add(info.id);
  }
  // First (=newest by file order, since file is newest-first-ish) compact row per id wins.
  const compactRowByIdFirst = new Map();
  for (const r of compactRows) if (!compactRowByIdFirst.has(r.number)) compactRowByIdFirst.set(r.number, r);

  const finalIndexIds = new Set([...finalAllInArchive, ...compactRowByIdFirst.keys()]);

  const distinctBlockMetaById = new Map();
  for (const b of distinctBlocks) distinctBlockMetaById.set(b.number, b);
  for (const s of syntheticBlocks) {
    if (!distinctBlockMetaById.has(s.id)) {
      const m = extractFullBlockMetadata(s.text);
      if (m) distinctBlockMetaById.set(s.id, m);
    }
  }

  let preserved = 0, synthesized = 0;
  const indexEntries = [];
  for (const id of finalIndexIds) {
    let meta = null;
    if (compactRowByIdFirst.has(id)) {
      const r = compactRowByIdFirst.get(id);
      meta = {
        number: id,
        status: r.status,
        description: cleanDescription(decodeMojibake(r.description)),
        commit: r.commit,
        date: r.date,
      };
      preserved++;
    } else if (distinctBlockMetaById.has(id)) {
      const b = distinctBlockMetaById.get(id);
      meta = { number: id, status: b.status, description: b.description, commit: b.commit, date: b.date };
      synthesized++;
    } else {
      const txt = findArchiveBlockText(id, newArchiveContent);
      const m = txt ? extractFullBlockMetadata(txt) : null;
      if (!m) continue;
      meta = { number: id, status: m.status, description: m.description, commit: m.commit, date: m.date };
      synthesized++;
    }
    indexEntries.push(meta);
  }
  console.log('\n--- new compact index ---');
  console.log(`distinct ids: ${indexEntries.length}  |  preserved-from-compact-row: ${preserved}  |  synthesized-from-block: ${synthesized}`);

  indexEntries.sort((a, b) => cmpDescNewestFirst(a.number, b.number));
  const indexRowsText = indexEntries.map(formatIndexRow).join('').replace(/\n+$/, '\n');

  // External section (deduplicate by commit+desc+date, preserve first occurrence)
  const seenExt = new Set();
  const dedupedExt = [];
  for (const r of externalRows) {
    const key = r.trim();
    if (seenExt.has(key)) continue;
    seenExt.add(key);
    dedupedExt.push(r);
  }
  console.log(`external rows: ${externalRows.length} raw → ${dedupedExt.length} deduped`);

  let externalSection = '';
  if (dedupedExt.length) {
    externalSection = '\n' + EXTERNAL_HEADER_BLOCK + '\n' + dedupedExt.join('\n') + '\n';
  }

  const newMainContent = COMPACT_INDEX_HEADER + indexRowsText + externalSection;

  // ---- Verify new main invariants ----
  console.log('\n--- new main ---');
  console.log(`size: ${newMainContent.length.toLocaleString()} bytes  (was ${mainContent.length.toLocaleString()})`);
  const newMainLines = lines(newMainContent);
  const line1 = newMainLines[0];
  const headingCount = newMainLines.filter(l => HEADING_RE.test(l)).length;
  const notesCount   = (newMainContent.match(/^\*\*Notes:\*\*/gm) || []).length;
  const externalHashHeadingCount = newMainLines.filter(l => /^##\s*#/.test(l)).length;
  const promptHashHeadingCount   = newMainLines.filter(l => /^##\s+PROMPT\s+#/i.test(l)).length;
  console.log(`line 1 === COMPACT_HEADER_LINE: ${line1 === COMPACT_HEADER_LINE}`);
  console.log(`prompt-style headings (^## (PROMPT )?#): ${headingCount}`);
  console.log(`literal "^## #...": ${externalHashHeadingCount}  |  "^## PROMPT #...": ${promptHashHeadingCount}`);
  console.log(`**Notes:** lines: ${notesCount}`);
  console.log(`isCompactFormat(new main): ${isCompactFormat(newMainContent)}`);

  if (line1 !== COMPACT_HEADER_LINE) abort('line 1 does not match COMPACT_HEADER_LINE');
  if (headingCount !== 0)            abort(`new main has ${headingCount} prompt headings — must be 0`);
  if (notesCount !== 0)              abort(`new main has ${notesCount} **Notes:** lines — must be 0`);
  if (!isCompactFormat(newMainContent)) abort('isCompactFormat(new main) returned false');

  // ---- Data-loss check ----
  let lost = 0;
  for (const b of distinctBlocks) {
    if (!finalAllInArchive.has(b.number)) {
      console.log(`  LOST id #${b.number} (was L${b.startLine}) — not in final archive`);
      lost++;
    }
  }
  console.log(`\n--- data-loss check ---`);
  console.log(`full-block ids NOT in final archive: ${lost}`);
  if (lost > 0) abort('data loss detected: some full-block ids missing from final archive');

  let lostGlued = 0;
  for (const r of compactRows) {
    if (!r.gluedHasNotes) continue;
    if (!finalAllInArchive.has(r.number)) {
      console.log(`  LOST glued-notes id #${r.number} (L${r.startLine})`);
      lostGlued++;
    }
  }
  console.log(`glued-notes ids without archive home: ${lostGlued}`);
  if (lostGlued > 0) abort('data loss detected: glued-notes id without archive home');

  // ---- Write (or stop in dry-run) ----
  if (DRY) {
    console.log('\n=== DRY RUN COMPLETE — no files written. Re-run with --apply to write. ===');
    return;
  }

  console.log('\n=== WRITING ===');

  // Pre-write mtime re-check: if either file was touched while we computed,
  // abort rather than overwrite a concurrent writer.
  if (statSync(MAIN_PATH).mtimeMs !== mainReadMtime) {
    abort(`COMPLETION_LOG.md was modified during compute — aborting before write. Re-run when queue is quiet.`);
  }
  if (statSync(ARCHIVE_PATH).mtimeMs !== archiveReadMtime) {
    abort(`COMPLETION_LOG.archive.md was modified during compute — aborting before write. Re-run when queue is quiet.`);
  }

  const reReadArchive = newArchiveContent;
  const reReadNumeric = new Set(
    [...reReadArchive.matchAll(/^#{1,4}[ \t]+(?:PROMPT[ \t]+)?#([0-9]+[a-z]*)/gim)]
      .map(m => m[1].toLowerCase())
  ).size;
  if (reReadNumeric !== newArchiveNumeric.size) {
    abort(`written archive numeric count ${reReadNumeric} != computed ${newArchiveNumeric.size}`);
  }
  const reReadMain = newMainContent;
  if (lines(reReadMain)[0] !== COMPACT_HEADER_LINE)        abort('written main: line 1 mismatch');
  if (!isCompactFormat(reReadMain))                         abort('written main: isCompactFormat returned false');
  if (lines(reReadMain).some(l => HEADING_RE.test(l)))      abort('written main: heading lines present');
  if (/^\*\*Notes:\*\*/m.test(reReadMain))                  abort('written main: **Notes:** lines present');
  withCompletionLogLock(MAIN_PATH, () => {
    protectedWrite({
      path: ARCHIVE_PATH,
      content: newArchiveContent,
      classification: 'completion_log',
      override: { reason: 'migrate full completion entries into archive' },
    });
    protectedWrite({
      path: MAIN_PATH,
      content: newMainContent,
      classification: 'completion_log',
      allowedDroppedEntryKeys: distinctBlocks.map(block => block.number),
      override: { reason: 'rebuild compact completion-log index' },
    });
  });
  console.log(`main written:    ${MAIN_PATH}     (${reReadMain.length.toLocaleString()} chars)`);

  console.log('\n=== MIGRATION COMPLETE ===');
}

main().catch(err => {
  console.error('migration failed:', err && err.stack || err);
  process.exit(1);
});
