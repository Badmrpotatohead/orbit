// ============================================================
// Orbit — Completion Markdown (derived export)
// ============================================================
// Regenerates COMPLETION_LOG.md (and its archive's notes) FROM the git+DB
// projection. After #3283, the markdown is a DERIVED ARTIFACT, never the source
// of truth and never re-parsed back into the projection. Existing bookkeeping is
// reconciled monotonically so a temporarily incomplete projection cannot erase it.
//
// Two-file split (preserved exactly):
//   COMPLETION_LOG.md          — compact pipe-table, newest-first, one row per
//                                numbered prompt; the three header comments are
//                                emitted via COMPACT_INDEX_HEADER, preceded by any
//                                existing project identity marker.
//   COMPLETION_LOG.archive.md  — full notes. Legacy history ABOVE an owned
//                                sentinel is preserved untouched; the derived
//                                notes section BELOW it is reconciled each time
//                                (idempotent), so no historical note is lost.
//
// Resilience: because the compact log is rebuilt entirely from git+DB, a
// malformed hand-written line in the previous file cannot survive a regenerate
// and cannot corrupt any other row — the whole point of git-as-source.
// ============================================================

import {
  COMPACT_INDEX_HEADER,
  extractReconciledCompletionBlockMarkers,
  formatIndexRow,
  getCompletionArchivePath,
  readCompletionLog,
} from './completion-log.js';
import { statusToDisplay } from './completion-projection.js';
import { protectedWrite, __protectedWriteInternals } from './protected-write.js';

const { completionEntryKeys, withCompletionLogLock } = __protectedWriteInternals;

// Explicit single-family projection helper: this module rewrites one node's
// derived active/archive pair and must never fold sibling bytes into a write.
function readProjectionFile(filePath) {
  const archive = /\.archive\.md$/i.test(filePath);
  const mainPath = archive ? filePath.replace(/\.archive\.md$/i, '.md') : filePath;
  const source = readCompletionLog(mainPath, { scope: 'family', includeRotated: false }).sources[0];
  return (archive ? source?.archive.content : source?.active.content) || '';
}

// Marks the derived region of the archive. Everything ABOVE is legacy history
// (left untouched); everything BELOW is regenerated from the projection.
export const PROJECTION_NOTES_SENTINEL =
  '<!-- ORBIT_PROJECTION_NOTES — derived from git+DB projection; regenerated, do not edit below -->';

// Maximum number of rows the compact active log (COMPLETION_LOG.md) ever holds.
// The compact log is a DERIVED artifact (see header) — the projection cache, DB,
// and archive retain full history — so trimming the active index loses nothing
// readable, it just keeps the file that /queue/all re-parses on every poll small.
// Without this cap orbit's index grew to 3,100+ rows / 343KB and dominated the
// queue endpoint (perProjectLogs up to ~4.7s), freezing the dashboard.
export const COMPACT_LOG_MAX_ROWS = 500;

function atomicWriteText(filePath, content) {
  const before = readProjectionFile(filePath);
  if (before === String(content ?? '')) return false;
  protectedWrite({
    path: filePath,
    content,
    classification: 'completion_log',
    override: { reason: 'projection markdown regeneration' },
  });
  return true;
}

/** Only numbered, prompt-sourced entries become compact rows (manual commits
 * and per-number secondary commits stay in the projection/view, never the
 * historical one-row-per-#N compact log). */
function compactEntries(entries) {
  return (entries || []).filter(e => e && e.number
    && ['orbit-prompt', 'queue-stub', 'external-completion'].includes(e.source));
}

/**
 * Render the compact pipe-table (COMPLETION_LOG.md) from projection entries.
 * Byte-faithful: three header comments via COMPACT_INDEX_HEADER, rows via the
 * shared formatIndexRow (status fed as the emoji+label form it expects).
 * @param {Array<object>} entries projection entries (newest-first)
 * @returns {string}
 */
export function renderCompactLog(entries, { existingContent = '' } = {}) {
  const projectMarkers = Array.from(new Set(
    String(existingContent || '').match(/<!--\s*project:\s*[^>]+-->/gi) || [],
  ));
  const reconciliationMarkers = extractReconciledCompletionBlockMarkers(existingContent);
  let out = (projectMarkers.length ? `${projectMarkers.join('\n')}\n` : '') + COMPACT_INDEX_HEADER;
  if (reconciliationMarkers.length) out += `${reconciliationMarkers.sort().join('\n')}\n`;
  const renderedNumbers = new Set();
  // Newest-first, so the first COMPACT_LOG_MAX_ROWS are the most recent. Older
  // entries remain fully available in the archive notes section + projection cache.
  for (const e of compactEntries(entries).slice(0, COMPACT_LOG_MAX_ROWS)) {
    renderedNumbers.add(String(e.number).trim().toLowerCase());
    out += formatIndexRow({
      number: e.number,
      description: e.description,
      status: statusToDisplay(e.completionSemantics === 'external' ? 'external' : (e.notShippedKind || e.status)),
      // Preserve the authoritative identity. Short hashes are presentation
      // conveniences, not stable completion-record keys.
      commit: e.commit || e.shortCommit || '',
      date: e.date || '',
    });
  }
  // A projection can be temporarily incomplete while git/DB state converges. The
  // compact log is append-only bookkeeping, so never interpret absence from one
  // projection pass as permission to delete a row already on disk. A later
  // projection may update/reorder that number, but only explicit archive rotation
  // may remove it from the active file.
  for (const line of String(existingContent || '').split(/\r?\n/)) {
    const match = line.match(/^\|\s*#([^|\s]+)\s*\|/);
    if (!match) continue;
    const number = String(match[1]).trim().toLowerCase();
    if (renderedNumbers.has(number)) continue;
    renderedNumbers.add(number);
    out += `${line}\n`;
  }
  return out;
}

/** A full ## block for one note-bearing entry, matching the archive style. */
function renderNoteBlock(e) {
  const lines = [
    `## #${e.number} — ${String(e.description || '').replace(/\s+/g, ' ').trim()}`,
    `**Status:** ${statusToDisplay(e.completionSemantics === 'external' ? 'external' : (e.notShippedKind || e.status)) || '❓ Unverified'}`,
    `**Commit:** ${e.commit || e.shortCommit || 'none'}`,
    `**Date:** ${e.date || ''}`,
  ];
  if (e.model) lines.push(`**Model:** ${e.model}`);
  if (e.completionSemantics) lines.push(`**Completion semantics:** ${e.completionSemantics}`);
  lines.push(`**Notes:** ${String(e.notes).replace(/\r?\n+/g, ' ').trim()}`);
  return lines.join('\n');
}

/**
 * Render the derived notes section (sentinel + one ## block per note-bearing
 * entry, newest-first). Notes come ONLY from the projection's DB notes field.
 * @param {Array<object>} entries
 * @returns {string}
 */
export function renderProjectionNotesSection(entries) {
  const withNotes = (entries || []).filter(e => e && e.number && e.notes && String(e.notes).trim());
  const blocks = withNotes.map(renderNoteBlock).join('\n\n');
  return `${PROJECTION_NOTES_SENTINEL}\n\n${blocks}${blocks ? '\n' : ''}`;
}

export function reconcileProjectionNotesSection(entries, existingSection = '') {
  const rendered = renderProjectionNotesSection(entries);
  const blocks = [];
  const renderedNumbers = new Set(
    (entries || [])
      .filter(e => e && e.number && e.notes && String(e.notes).trim())
      .map(e => String(e.number).trim().toLowerCase()),
  );
  const oldBlocks = String(existingSection || '').match(/^##\s+#([^\s—]+)[\s\S]*?(?=^##\s+#|(?![\s\S]))/gm) || [];
  for (const block of oldBlocks) {
    const match = block.match(/^##\s+#([^\s—]+)/);
    const number = match ? String(match[1]).trim().toLowerCase() : '';
    if (!number || renderedNumbers.has(number)) continue;
    renderedNumbers.add(number);
    blocks.push(block.trim());
  }
  // Trim only individual blocks, never the growing archive. Preserve the
  // original trailing whitespace when there are no retained blocks to append.
  if (!blocks.length) return rendered;
  return [rendered.trimEnd(), ...blocks].join('\n\n') + '\n';
}

/**
 * Regenerate the markdown export from a projection. Writes the compact main log
 * (fully derived) and upserts the derived notes section into the archive while
 * preserving all legacy archive content above the sentinel.
 *
 * @param {object} args
 * @param {Array<object>} args.entries  projection entries (newest-first)
 * @param {string} args.mainPath        COMPLETION_LOG.md path
 * @param {string} [args.archivePath]   defaults to getCompletionArchivePath(mainPath)
 * @returns {{ mainPath, archivePath, rows, notes }}
 */
export function regenerateCompletionMarkdown({ entries, mainPath, archivePath } = {}) {
  if (!mainPath) throw new Error('regenerateCompletionMarkdown: mainPath required');
  const archive = archivePath || getCompletionArchivePath(mainPath);

  const currentMain = readProjectionFile(mainPath);
  // Projection data updates known rows, while existing rows absent from a
  // temporarily incomplete projection remain intact (append-only invariant).
  const mainWritten = atomicWriteText(mainPath, renderCompactLog(entries, { existingContent: currentMain }));

  // ── Archive — preserve legacy (above sentinel), regenerate derived section ──
  let legacy = '';
  let existingSection = '';
  try {
    const cur = readProjectionFile(archive);
    const idx = cur.indexOf(PROJECTION_NOTES_SENTINEL);
    legacy = (idx >= 0 ? cur.slice(0, idx) : cur).replace(/\s+$/, '');
    existingSection = idx >= 0 ? cur.slice(idx) : '';
  } catch { legacy = ''; }
  const section = reconcileProjectionNotesSection(entries, existingSection);
  const archiveOut = (legacy ? `${legacy}\n\n` : '') + section + '\n';
  const archiveWritten = atomicWriteText(archive, archiveOut);

  return {
    mainPath,
    archivePath: archive,
    rows: compactEntries(entries).length,
    notes: (entries || []).filter(e => e && e.number && e.notes && String(e.notes).trim()).length,
    mainWritten,
    archiveWritten,
  };
}

/**
 * Trim an EXISTING compact COMPLETION_LOG.md down to its newest `keepRows` rows
 * in place, without needing a projection rebuild. The authoritative writer
 * (renderCompactLog) already caps fresh output, but logs that bloated before the
 * cap shipped — orbit's grew to 3,100+ rows — need a one-time trim so the next
 * /queue/all poll stops re-parsing them. Lossless: every trimmed row's full block
 * already lives in COMPLETION_LOG.archive.md, which compact-mode reads consult.
 *
 * Operates only on compact-format files; legacy full-format logs are left to the
 * existing slice-archiver. Preserves the newest rows verbatim (no re-derivation)
 * and rebuilds the canonical three-line header.
 *
 * @param {string} mainPath COMPLETION_LOG.md path
 * @param {object} [opts]
 * @param {number} [opts.maxRows]  trim only when row count exceeds this
 * @param {number} [opts.keepRows] number of newest rows to retain
 * @returns {{ trimmed: boolean, reason?: string, before?: number, after?: number }}
 */
export function enforceCompactIndexCap(mainPath, { maxRows = COMPACT_LOG_MAX_ROWS, keepRows = COMPACT_LOG_MAX_ROWS, dryRun = false } = {}) {
  return withCompletionLogLock(mainPath, () => {
    const content = readProjectionFile(mainPath);
    if (!content) return { trimmed: false, reason: 'absent' };
    // Compact format only — must hold the sentinel and have no full **Notes:** blocks.
    if (!content.includes('Orbit Compact Log') || /^\*\*Notes:\*\*/m.test(content)) {
      return { trimmed: false, reason: 'not-compact' };
    }
    const lines = content.split(/\r?\n/);
    const rowLines = lines.filter(l => /^\|\s*#/.test(l));
    if (rowLines.length <= maxRows) return { trimmed: false, reason: 'under-cap', before: rowLines.length };
    // Rows are newest-first; keep the first keepRows verbatim. Move every dropped
    // row into the archive in this same locked operation before allowing the
    // active index to shrink.
    const kept = rowLines.slice(0, keepRows);
    const dropped = rowLines.slice(keepRows);
    const archivePath = getCompletionArchivePath(mainPath);
    const archiveContent = readProjectionFile(archivePath);
    const archivedFullKeys = new Set(Array.from(completionEntryKeys(archiveContent)).filter(key => !key.startsWith('row:')));
    const movedBlocks = [];
    const droppedNumbers = [];
    for (const row of dropped) {
      const cells = row.split('|').slice(1, -1).map(cell => cell.trim());
      const number = (cells[0] || '').replace(/^#/, '').trim();
      if (!number) continue;
      droppedNumbers.push(number);
      if (archivedFullKeys.has(number.toLowerCase())) continue;
      const description = cells[2] || 'Archived compact completion';
      const status = cells[1] || '✅ Shipped';
      const commit = cells[3] || 'none';
      const date = cells[4] || '';
      movedBlocks.push([
        `## #${number} — ${description}`,
        `**Status:** ${status}`,
        `**Commit:** ${commit}`,
        `**Date:** ${date}`,
        '**Notes:** Preserved when the active compact completion index was capped.',
        '',
      ].join('\n'));
    }
    if (dryRun) {
      return {
        trimmed: true,
        dryRun: true,
        before: rowLines.length,
        after: kept.length,
        droppedNumbers,
        archiveBlocksToAdd: movedBlocks.length,
      };
    }
    if (movedBlocks.length) {
      const separator = archiveContent && !archiveContent.endsWith('\n') ? '\n\n' : (archiveContent ? '\n' : '');
      protectedWrite({
        path: archivePath,
        content: `${archiveContent}${separator}${movedBlocks.join('\n')}`,
        classification: 'completion_log',
        override: { reason: 'move compact rows to archive before active-index cap' },
      });
    }
    const out = COMPACT_INDEX_HEADER + kept.join('\n') + '\n';
    const result = protectedWrite({
      path: mainPath,
      content: out,
      classification: 'completion_log',
      allowedDroppedEntryKeys: droppedNumbers,
      override: { reason: 'cap active compact completion index after archive move' },
    });
    return { trimmed: !result.unchanged, before: rowLines.length, after: kept.length };
  });
}
