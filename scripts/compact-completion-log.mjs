#!/usr/bin/env node
// scripts/compact-completion-log.mjs
//
// SAFE compaction / repair of COMPLETION_LOG.md across projects.
//
// Migrates a project's completion log to the compact index format (one line per
// entry in COMPLETION_LOG.md) with full ## PROMPT bodies in COMPLETION_LOG.archive.md.
//
// Unlike the old version, this MERGES the existing index and archive instead of
// overwriting the archive — so degraded "hybrid"/"split" logs (full blocks that
// leaked back into the index while the archive already holds history) are repaired
// without losing the archive. It asserts that zero prompt numbers are dropped, and
// backs every file up before writing.
//
// Usage:
//   node scripts/compact-completion-log.mjs                 # dry-run, default fleet
//   node scripts/compact-completion-log.mjs --apply         # write, default fleet
//   node scripts/compact-completion-log.mjs <path> [...]    # specific project dirs
//   node scripts/compact-completion-log.mjs --apply <path>  # write specific dirs
//   --force   re-compact even logs already in healthy compact form

import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { protectedWrite, __protectedWriteInternals } from '../src/protected-write.js';

const { withCompletionLogLock, completionEntryKeys } = __protectedWriteInternals;

const BACKUP_ROOT = 'C:/Sivants Projects/_completion-log-backups';

const FLEET = [
  'C:/Sivants Projects',
  'C:/Sivants Projects/BLC',
  'C:/Sivants Projects/cadenze-project',
  'C:/Sivants Projects/Chris Rupp Store/chrisruppofficial',
  'C:/Sivants Projects/StudioAnchor/Reach',
  'C:/Sivants Projects/HereForIt',
  'C:/Sivants Projects/HereForIt/tellsafe',
  'C:/Sivants Projects/Image Studio',
  'C:/Sivants Projects/Meridian Shift',
  'C:/Sivants Projects/Orbit',
  'C:/Sivants Projects/orbit-capture-sdk',
  'C:/Sivants Projects/orbit-mobile',
  'C:/Sivants Projects/sivants-api',
  'C:/Sivants Projects/sivants-icon-gen',
  'C:/Sivants Projects/sivants-web',
  'C:/Sivants Projects/StudioAnchor/Store',
  'C:/Sivants Projects/swingbase',
  'C:/Sivants Projects/tellsafe',
  'C:/Sivants Projects/wow-player',
];

const EXTERNAL_DELIMITER = '<!-- ORBIT_EXTERNAL_CHANGES_START -->';
const COMPACT_HEADER_LINE = '<!-- Orbit Compact Log — one line per entry, newest first -->';
const COMPACT_INDEX_HEADER =
  `${COMPACT_HEADER_LINE}\n` +
  `<!-- Full notes: COMPLETION_LOG.archive.md -->\n` +
  `<!-- Format: | #N | status | description | commit | date | -->\n\n`;
const EXTERNAL_TABLE_HEADER =
  `## External Changes\n` +
  `<!-- Commits that touched this project but were not queued via Orbit -->\n\n` +
  `| Commit | Description | Date | Source |\n` +
  `|--------|-------------|------|--------|\n`;
const HEADING_RE = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]*)\b/i;

function statusToIcon(status) {
  const s = String(status || '');
  if (s.includes('✅') || /shipped/i.test(s)) return '✅';
  if (s.includes('❌') || /failed/i.test(s)) return '❌';
  if (s.includes('⏭') || /skipped/i.test(s)) return '⏭';
  if (s.includes('⚠') || /partial|needs.?input/i.test(s)) return '⚠️';
  if (s.includes('🚫') || /cancelled/i.test(s)) return '🚫';
  return '❓';
}
function comparePromptNumbers(a, b) {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (na !== nb) return na - nb;
  const sa = String(a).replace(/^\d+/, ''), sb = String(b).replace(/^\d+/, '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function parseFile(content) {
  const lines = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks = [], compactRows = [], externalRows = [];
  let cur = null;
  const flush = () => { if (cur) { blocks.push(cur); cur = null; } };
  for (const line of lines) {
    const hm = line.match(HEADING_RE);
    if (hm) {
      flush();
      const after = line.replace(HEADING_RE, '').replace(/^\s*(?:[-—–:]\s*)?/, '').trim();
      cur = { number: hm[1].toLowerCase(), text: [line], status: '', commit: '', date: '', description: after };
      continue;
    }
    const cells = line.trim().startsWith('|') ? line.split('|').slice(1, -1).map(c => c.trim()) : null;
    if (cells && cells.length >= 4) {
      const first = cells[0];
      const idxNum = first.replace(/^#/, '');
      if (/^#\s*\d+[a-z]*$/i.test(first.replace(/\s+/g, '')) || (/^\d+[a-z]*$/i.test(idxNum) && cells.length >= 5)) {
        compactRows.push({ number: idxNum.toLowerCase(), status: cells[1] || '', description: cells[2] || '', commit: cells[3] || '', date: cells[4] || '' });
        continue;
      }
      if (/^[0-9a-f]{7,40}$/i.test(first)) {
        externalRows.push({ commit: first.toLowerCase(), description: cells[1] || '', date: cells[2] || '', source: cells[3] || '' });
        continue;
      }
      if (/^commit$/i.test(first) || /^-+$/.test(first)) continue;
    }
    if (line.trim() === EXTERNAL_DELIMITER) continue;
    if (line.includes('Orbit Compact Log') || line.includes('Full notes: COMPLETION_LOG.archive') || line.includes('Format: | #N')) continue;
    if (cur) {
      cur.text.push(line);
      const sm = line.match(/\*\*Status:\*\*\s*(.*)/i); if (sm) { cur.status = sm[1].trim(); continue; }
      const cm = line.match(/\*\*Commit:\*\*\s*(.*)/i); if (cm) { cur.commit = cm[1].trim(); continue; }
      const dm = line.match(/\*\*Date:\*\*\s*(.*)/i); if (dm) { cur.date = dm[1].trim(); continue; }
    }
  }
  flush();
  return { blocks, compactRows, externalRows };
}

function formatRow(e) {
  const icon = statusToIcon(e.status);
  let desc = String(e.description || '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  if (desc.length > 200) desc = desc.slice(0, 197) + '...';
  let commit = String(e.commit || '').replace(/\|/g, '/').trim();
  if (/^[0-9a-f]{7,40}$/i.test(commit)) commit = commit.slice(0, 8);
  if (!commit) commit = 'none';
  let date = String(e.date || '').replace(/\|/g, '/').trim();
  const iso = date.match(/^\d{4}-\d{2}-\d{2}/);
  if (iso) date = iso[0]; else if (date.length > 25) date = date.slice(0, 25);
  return `| #${e.number} | ${icon} | ${desc} | ${commit} | ${date} |`;
}
function cleanBlockText(b) {
  let t = b.text.join('\n').replace(/\n+$/, '').replace(/\n\s*---\s*$/, '');
  // Neutralize any literal external delimiter embedded in prose so it can't shadow
  // the real structural delimiter (readExternalEntries slices on the first match).
  t = t.replace(/<!--\s*ORBIT_EXTERNAL_CHANGES_START\s*-->/g, '`ORBIT_EXTERNAL_CHANGES_START`');
  return t.trim();
}
function blockToRowMeta(b) { return { number: b.number, status: b.status, description: b.description, commit: b.commit, date: b.date }; }

function isHealthyCompact(mainContent) {
  const first = (mainContent.replace(/^﻿/, '').split(/\r?\n/).find(l => l.trim() !== '') || '').trim();
  return first.includes('Orbit Compact Log') && !/^\*\*Notes:\*\*/m.test(mainContent);
}

function backup(dir, mainPath, archPath) {
  const safe = dir.replace(/^C:\//, '').replace(/[\\/:]/g, '__');
  const bdir = join(BACKUP_ROOT, safe);
  mkdirSync(bdir, { recursive: true });
  if (existsSync(mainPath)) copyFileSync(mainPath, join(bdir, 'COMPLETION_LOG.md.pre-recompact.bak'));
  if (existsSync(archPath)) copyFileSync(archPath, join(bdir, 'COMPLETION_LOG.archive.md.pre-recompact.bak'));
  return bdir;
}

function repairProject(dir, { apply, force }) {
  const mainPath = join(dir, 'COMPLETION_LOG.md');
  const archPath = join(dir, 'COMPLETION_LOG.archive.md');
  if (!existsSync(mainPath)) return { dir, skip: 'no log' };
  const mainContent = readFileSync(mainPath, 'utf8');
  const archContent = existsSync(archPath) ? readFileSync(archPath, 'utf8') : '';

  const main = parseFile(mainContent);
  const arch = parseFile(archContent);

  const totalEntries = new Set([
    ...main.blocks.map(b => b.number), ...main.compactRows.map(r => r.number),
    ...arch.blocks.map(b => b.number), ...arch.compactRows.map(r => r.number),
  ]);
  if (totalEntries.size === 0) return { dir, skip: 'empty' };
  if (!force && isHealthyCompact(mainContent)) return { dir, skip: 'already compact' };

  // Merge full blocks — archive canonical for dups; add main-unique.
  const blockByNum = new Map();
  for (const b of arch.blocks) if (!blockByNum.has(b.number)) blockByNum.set(b.number, b);
  let addedFromMain = 0;
  for (const b of main.blocks) if (!blockByNum.has(b.number)) { blockByNum.set(b.number, b); addedFromMain++; }

  const rowMetaByNum = new Map();
  for (const b of blockByNum.values()) rowMetaByNum.set(b.number, blockToRowMeta(b));
  for (const r of [...arch.compactRows, ...main.compactRows]) if (!rowMetaByNum.has(r.number)) rowMetaByNum.set(r.number, r);

  const extByCommit = new Map();
  for (const e of [...arch.externalRows, ...main.externalRows]) if (!extByCommit.has(e.commit)) extByCommit.set(e.commit, e);

  // Verify: nothing dropped.
  const indexNums = new Set(rowMetaByNum.keys());
  const missing = [...totalEntries].filter(n => !indexNums.has(n));
  if (missing.length) return { dir, fail: `${missing.length} entries would be lost`, missing: missing.slice(0, 10) };

  const orderedNums = [...rowMetaByNum.keys()].sort((a, b) => comparePromptNumbers(b, a));
  const indexOut = COMPACT_INDEX_HEADER + orderedNums.map(n => formatRow(rowMetaByNum.get(n))).join('\n') + '\n';
  const orderedBlocks = [...blockByNum.keys()].sort((a, b) => comparePromptNumbers(b, a));
  const archBlocksOut = orderedBlocks.map(n => cleanBlockText(blockByNum.get(n))).join('\n\n');
  const extOut = [...extByCommit.values()].map(e => `| ${e.commit} | ${e.description} | ${e.date} | ${e.source} |`).join('\n');
  const archOut = archBlocksOut + '\n\n' + EXTERNAL_DELIMITER + '\n' + EXTERNAL_TABLE_HEADER + (extOut ? extOut + '\n' : '');

  const result = {
    dir, ok: true, applied: apply,
    entries: rowMetaByNum.size,
    fullBlocks: blockByNum.size,
    addedFromMain,
    indexKB: +(Buffer.byteLength(indexOut, 'utf8') / 1024).toFixed(0),
    archiveKB: +(Buffer.byteLength(archOut, 'utf8') / 1024).toFixed(0),
    external: extByCommit.size,
  };

  if (apply) {
    const bdir = backup(dir, mainPath, archPath);
    withCompletionLogLock(mainPath, () => {
      const archiveKeys = completionEntryKeys(readFileSync(archPath, 'utf8'));
      const archiveCandidateKeys = completionEntryKeys(archOut);
      const archiveDropped = [...archiveKeys].filter(key => !archiveCandidateKeys.has(key));
      const mainKeys = completionEntryKeys(readFileSync(mainPath, 'utf8'));
      const mainCandidateKeys = completionEntryKeys(indexOut);
      const mainDropped = [...mainKeys].filter(key => !mainCandidateKeys.has(key));
      protectedWrite({
        path: archPath,
        content: archOut,
        classification: 'completion_log',
        allowedDroppedEntryKeys: archiveDropped,
        override: { reason: 'compact completion log archive under project lock' },
      });
      protectedWrite({
        path: mainPath,
        content: indexOut,
        classification: 'completion_log',
        allowedDroppedEntryKeys: mainDropped,
        override: { reason: 'compact completion log index under project lock' },
      });
    });
    // Re-verify the written index row count.
    const wrote = (readFileSync(mainPath, 'utf8').match(/^\|\s*#\d/gm) || []).length;
    if (wrote !== rowMetaByNum.size) { result.ok = false; result.fail = `wrote ${wrote} rows, expected ${rowMetaByNum.size}`; }
    result.backup = bdir;
  }
  return result;
}

function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const force = args.includes('--force');
  const paths = args.filter(a => !a.startsWith('--'));
  const targets = paths.length ? paths : FLEET;

  console.log(`${apply ? 'APPLY' : 'DRY-RUN'} — ${targets.length} project(s)${force ? ' (force)' : ''}\n`);
  const results = targets.map(d => { try { return repairProject(d, { apply, force }); } catch (e) { return { dir: d, fail: e.message }; } });

  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('project', 38), pad('result', 10), pad('entries', 8), 'detail');
  console.log('-'.repeat(90));
  for (const r of results) {
    const name = r.dir.replace('C:/Sivants Projects', '.');
    if (r.skip) { console.log(pad(name, 38), pad('skip', 10), pad('', 8), r.skip); continue; }
    if (r.fail) { console.log(pad(name, 38), pad('FAIL', 10), pad(r.entries ?? '', 8), r.fail + (r.missing ? ` [${r.missing.join(',')}]` : '')); continue; }
    const detail = `${r.fullBlocks} blocks (+${r.addedFromMain} from index), index ${r.indexKB}KB / archive ${r.archiveKB}KB, ${r.external} ext`;
    console.log(pad(name, 38), pad(r.applied ? 'WROTE' : 'ready', 10), pad(r.entries, 8), detail);
  }

  const fails = results.filter(r => r.fail);
  const changed = results.filter(r => r.ok);
  const skipped = results.filter(r => r.skip);
  console.log(`\n${changed.length} ${apply ? 'repaired' : 'would repair'}, ${skipped.length} skipped, ${fails.length} failed.`);
  if (!apply && changed.length) console.log('Re-run with --apply to write (backups go to ' + BACKUP_ROOT + ').');
  if (fails.length) process.exit(1);
}

main();
