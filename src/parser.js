// ============================================================
// Orbit — Parser
// ============================================================
// Parses COMPLETION_LOG.md to extract last completed prompt
// and session stats. Queue-based prompt tracking is handled
// by src/queue.js (SQLite) — no more ORCHESTRATOR.md parsing.
//
// Every hot path (status, completions) uses async I/O so the
// Node.js event loop is never blocked. Sync variants remain for
// non-Express contexts (CLI tools, one-off calls).

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { recordCompletionParse, completionParseCaller, recordGroupedCompletionHeaderWarning } from './completion-parse-telemetry.js';
import {
  COMPACT_HEADER_LINE,
  DEFAULT_COMPLETION_NOTES_LIMIT,
  iconToStatus,
  isCompactFormat,
  readCompletionLog,
  sanitizeCompletionNotes,
} from './completion-log.js';
import { reconcilePromptCollisionEntry } from './prompt-number-collision-ledger.js';
import { getFileLocksStatus } from './file-locks.js';
import {
  invalidateCompletionParseCacheOffThread,
  parseCompletionEntriesOffThread,
  parseCompletionLogSummaryOffThread,
} from './completion-projection-worker-client.js';

// ---------------------------------------------------------------------------
// Pure parsing helpers (no I/O — shared by sync and async variants)
// ---------------------------------------------------------------------------

/**
 * Normalize a raw date string from COMPLETION_LOG.md into a clean ISO string.
 * Handles:
 *   - ISO with trailing garbage: "2026-04-08T17:14:16.255Z 17:12 ET" → "2026-04-08T17:14:16.255Z"
 *   - Date-only: "2026-04-08" (returned as-is; sorts at midnight UTC)
 *   - Human-readable: "Tuesday, April 7, 2026 10:25 AM ET" → JS Date parse attempt, else null
 *   - null/empty → null
 */
function normalizeDateString(raw) {
  if (!raw) return null;
  const value = String(raw).trim();
  if (!value) return null;
  // Extract ISO datetime portion (YYYY-MM-DDTHH:MM:SS[.mmm][Z|±HH:MM])
  const isoMatch = value.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/);
  if (isoMatch) return isoMatch[0];
  // Date-only: YYYY-MM-DD
  const dateOnlyMatch = value.match(/^\d{4}-\d{2}-\d{2}$/);
  if (dateOnlyMatch) return value;
  // ISO-like date embedded in a longer string.
  const ymdMatch = value.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    const d = new Date(`${ymdMatch[1]}-${ymdMatch[2]}-${ymdMatch[3]}T12:00:00.000Z`);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  // Human-readable: try common month/day/year fragments first.
  const readableMatch = value.match(/([A-Za-z]+ \d{1,2},?\s+\d{4})/);
  if (readableMatch) {
    const d = new Date(readableMatch[1]);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  // Human-readable: try JS Date parse, strip non-standard timezone abbreviations first.
  const stripped = value.replace(/\s+[A-Z]{2,4}$/, ''); // remove "ET", "EST", "EDT", etc.
  const parsed = new Date(stripped);
  if (!isNaN(parsed.getTime())) return parsed.toISOString();
  return null; // unparseable → treat as missing
}

const HEADING_RE   = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]?)\s*(?:[\u{1F300}-\u{1FFFF}\u{2600}-\u{27FF}]\s*)*(?:[-—:]\s*)?(.*)/iu;
const COMMIT_RE    = /\b([0-9a-f]{7,40})\b/;
const DATE_RE      = /\b(\d{4}-\d{2}-\d{2})\b/;
const GROUPED_LEGACY_HEADER_RE = /\(\+\d+\s+more\)/i;

// Matches lines that look like prompt headings but failed HEADING_RE
const HEADING_LIKE_RE = /^#{1,4}\s*(?:PROMPT\s*)?#/i;

// Delimiter that separates main entries from the external git-import section.
// Everything at or after this line is ignored by all parse functions.
const EXTERNAL_DELIMITER = '<!-- ORBIT_EXTERNAL_CHANGES_START -->';
const LEADING_CORRUPT_PROMPT_PREFIX_RE = /^$/u;

function stripLeadingCorruptPromptPrefix(text) {
  const value = String(text || '');
  if (!value) return value;
  if (/^\s*[\[\]#\u2705\u274c\u26a0\u23ed]/u.test(value)) return value;
  if (/^\s*\p{Sc}\d/u.test(value)) return value;
  const boundary = value.search(/[#\[]/u);
  if (boundary <= 0) return value;
  const lead = value.slice(0, boundary);
  if (!/[\u00c0-\u00ff\u2010-\u201f\u20a0-\u20cf\u2190-\u21ff]/u.test(lead)) return value;
  return value.slice(boundary).replace(LEADING_CORRUPT_PROMPT_PREFIX_RE, '');
}

export const COMPLETION_TEXT_REPAIRS = Object.freeze([
  Object.freeze({ re: /Ã¢â‚¬â€|â€”|Ã¢â‚¬â€œ|â€“/g, to: '—' }),
  Object.freeze({ re: /Ã¢â€ â€™|â†’/g, to: '→' }),
  Object.freeze({ re: /Ã¢Å“â€¦|âœ…/g, to: '✅' }),
  Object.freeze({ re: /Ã¢ÂÅ’|âŒ/g, to: '❌' }),
  Object.freeze({ re: /Ã¢Å¡Â Ã¯Â¸Â|âš ï¸|âš /g, to: '⚠️' }),
  Object.freeze({ re: /Ã¢Å“â€œ|âœ“/g, to: '✓' }),
  Object.freeze({ re: /\u00c3\u00a2\u00c5\u201c\u00e2\u20ac\u00a6|\u00e2\u0153\u2026/g, to: '\u2705' }),
  Object.freeze({ re: /\u00c3\u00a2\u00c2\u009d\u00c5\u2019|\u00e2\u009d\u0152/g, to: '\u274c' }),
  Object.freeze({ re: /\u00c3\u00a2\u00e2\u201a\u00ac\u00e2\u20ac\u009d|\u00e2\u20ac\u201d/g, to: '\u2014' }),
  Object.freeze({ re: /\u00c3\u00a2\u00e2\u20ac\u00a0\u00e2\u20ac\u2122|\u00e2\u2020\u2019/g, to: '\u2192' }),
  Object.freeze({ re: /\u00c3\u00a2\u00c5\u00a1|\u00e2\u0161/g, to: '\u26a0\ufe0f' }),
]);

export function repairCompletionText(value) {
  let repaired = String(value || '');
  for (const { re, to } of COMPLETION_TEXT_REPAIRS) {
    re.lastIndex = 0;
    repaired = repaired.replace(re, to);
  }
  return stripLeadingCorruptPromptPrefix(repaired.trim());
}

function statusFromCompactIcon(icon) {
  const s = repairCompletionText(icon);
  if (s.includes('\u2705')) return '\u2705 Shipped';
  if (s.includes('\u274c')) return '\u274c Failed';
  if (s.includes('\u23ed')) return '\u23ed Skipped';
  if (s.includes('\u26a0')) return '\u26a0\ufe0f Partial';
  if (s.includes('✅')) return '✅ Shipped';
  if (s.includes('❌')) return '❌ Failed';
  if (s.includes('⏭')) return '⏭ Skipped';
  if (s.includes('⚠')) return '⚠️ Partial';
  if (s.includes('🚫')) return '🚫 Cancelled';
  return repairCompletionText(iconToStatus(String(icon || '').trim()));
}

export function dedupeCompletionEntries(entries) {
  const byKey = new Map();
  const holders = [];
  const cleanField = (value) => {
    const text = repairCompletionText(value || '');
    return text && !/[\r\n]/.test(text) && !/\*\*|^\+/.test(text);
  };
  const baseNumber = (value) => String(value || '').toLowerCase().replace(/[a-z]+$/, '');
  const normalizedDescription = (value) => repairCompletionText(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  const rank = (entry) => {
    const status = repairCompletionText(entry?.status || '');
    if (status.includes('\u2705') || /shipped/i.test(status)) return 4;
    if (status.includes('\u26a0') || /partial|needs.?input/i.test(status)) return 3;
    if (status.includes('\u23ed') || /skipped/i.test(status)) return 2;
    if (status.includes('\u274c') || /failed/i.test(status)) return 1;
    return 0;
  };
  const quality = (entry) => {
    let score = rank(entry) * 100;
    if (entry.notes && !entry.notesTruncated) score += 25;
    if (entry.notes && entry.notesTruncated) score += 10;
    if (entry.queueRowId != null) score += 12;
    if (cleanField(entry.status)) score += 10;
    else if (entry.status) score -= 25;
    if (cleanField(entry.commit)) score += 10;
    else if (entry.commit) score -= 25;
    if (entry.model) score += 4;
    if (String(entry.date || '').includes('T')) score += 2;
    if (entry.date) score += 1;
    return score;
  };
  const identityKeys = (entry) => {
    const keys = [];
    const number = String(entry.number || '').toLowerCase();
    if (entry.queueRowId != null) {
      const attemptId = String(entry.launchAttemptId || '').trim();
      const attemptFieldCount = Number(entry.launchAttemptIdFieldCount || 0);
      if (attemptId && attemptFieldCount === 1 && entry.launchAttemptIdConflict !== true) {
        const status = repairCompletionText(entry.status || '').trim().toLowerCase();
        const commit = repairCompletionText(entry.commit || '').trim().toLowerCase();
        keys.push(`attempt:${entry.queueRowId}:${attemptId}:${status}:${commit}`);
      }
      // Row-bound entries without one valid attempt field must remain visible
      // independently. Collapsing them by number/title could hide ambiguity.
      return keys;
    }

    if (number) keys.push(`number:${number}`);
    const base = baseNumber(number);
    const description = normalizedDescription(entry.description);
    if (base && description) keys.push(`title:${base}:${description}`);
    return keys;
  };
  const preferredNumber = (a, b) => {
    const aNum = String(a || '').toLowerCase();
    const bNum = String(b || '').toLowerCase();
    if (!aNum) return bNum;
    if (!bNum) return aNum;
    const aUnsuffixed = /^\d+$/.test(aNum);
    const bUnsuffixed = /^\d+$/.test(bNum);
    if (aUnsuffixed !== bUnsuffixed) return aUnsuffixed ? aNum : bNum;
    return comparePromptNumbers(aNum, bNum) <= 0 ? aNum : bNum;
  };
  for (const entry of entries) {
    const normalized = {
      ...entry,
      description: repairCompletionText(entry.description || ''),
      status: repairCompletionText(entry.status || ''),
      commit: repairCompletionText(entry.commit || ''),
      notes: entry.notes == null ? entry.notes : repairCompletionText(entry.notes),
    };
    const keys = identityKeys(normalized);
    let holder = keys.map(key => byKey.get(key)).find(Boolean);

    if (holder) {
      holder.number = preferredNumber(holder.number, normalized.number);
      if (quality(normalized) > quality(holder.entry)) holder.entry = normalized;
      for (const key of keys) byKey.set(key, holder);
      continue;
    }

    holder = { entry: normalized, number: String(normalized.number || '').toLowerCase() };
    for (const key of keys) byKey.set(key, holder);
    holders.push(holder);
  }
  return holders.map(holder => ({ ...holder.entry, number: holder.number || holder.entry.number }));
}

/**
 * Truncate content at the external delimiter so external git-import rows
 * are never counted as prompt entries, version numbers, or session stats.
 * @param {string} content
 * @returns {string}
 */
function getMainContent(content) {
  const idx = content.indexOf(EXTERNAL_DELIMITER);
  return idx === -1 ? content : content.slice(0, idx);
}

/**
 * Compare two prompt number strings for sorting.
 * "150" < "150a" < "150b" < "151"
 */
function comparePromptNumbers(a, b) {
  const numA = parseInt(a, 10);
  const numB = parseInt(b, 10);
  if (numA !== numB) return numA - numB;
  // Same numeric prefix — compare suffix ('' < 'a' < 'b' …)
  const suffA = a.replace(/^\d+/, '').toLowerCase();
  const suffB = b.replace(/^\d+/, '').toLowerCase();
  if (suffA < suffB) return -1;
  if (suffA > suffB) return 1;
  return 0;
}

/**
 * Parse a completion log string into { lastCompleted, count }.
 * Only matches markdown heading lines so commit hashes and inline
 * #refs are never misidentified as prompt numbers.
 * @param {string} content
 * @returns {{ lastCompleted: object|null, count: number }}
 */
function _parseCompletionContent(content) {
  const lines   = getMainContent(content).split('\n');
  const entries = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(HEADING_RE);
    if (!m) {
      // Warn on lines that look like headings but failed to parse
      if (HEADING_LIKE_RE.test(line)) {
        // freeform headings in completion logs are expected — suppress to avoid log spam
      }
      continue;
    }

    const label = m[1].toLowerCase();
    const num   = parseInt(label, 10);
    if (isNaN(num) || num < 1) continue;

    let description = m[2].trim()
      .replace(/\s*\(.*?\)\s*$/, '')
      .replace(/\s*\|.*$/,       '')
      .trim();

    const commitMatch = line.match(COMMIT_RE);
    const dateMatch   = line.match(DATE_RE);

    entries.push({
      number:      label,
      description: description || `Prompt ${label}`,
      commit:      commitMatch ? commitMatch[1] : null,
      completedAt: dateMatch   ? normalizeDateString(dateMatch[1]) : null,
    });
  }

  const lastCompleted = entries.length > 0
    ? entries.reduce((max, e) => comparePromptNumbers(e.number, max.number) > 0 ? e : max, entries[0])
    : null;

  return { lastCompleted, count: entries.length };
}

/**
 * Parse a completion log string into structured entries (newest first).
 * @param {string} content
 * @param {number} count  — 0 means all entries
 * @param {number} [number] — if set, return only the entry matching this prompt number
 * @returns {object[]}
 */
const BOILERPLATE_NOTES = [
  /^run completed\.?\s*$/i,
  /^see orbit\.log for full output\.?\s*$/i,
  /^run completed\.\s*see orbit\.log/i,
  /^done\.?\s*$/i,
  /^complete\.?\s*$/i,
  /^finished\.?\s*$/i,
  /^no notes\.?\s*$/i,
];

function _finalizeCompletionNotes(entry, notesLimit) {
  if (!entry) return entry;
  const rawNotes = String(entry.notes ?? '').trim();
  const boilerplateNotes =
    !rawNotes ||
    rawNotes.length < 20 ||
    BOILERPLATE_NOTES.some(re => re.test(rawNotes));

  entry.notes = rawNotes ? sanitizeCompletionNotes(rawNotes, { maxLength: notesLimit }) : '';
  if (Number.isFinite(notesLimit) && rawNotes.length > notesLimit) entry.notesTruncated = true;
  if (boilerplateNotes) {
    entry.lowQualityNotes = true;
    // #2922f: removed per-entry log - parsing a large completion log fired hundreds of
    // synchronous log writes per parse and froze the event loop. The flag is what matters.
  }
  return entry;
}

function _parseEntriesContent(content, count, number, options = {}) {
  const notesLimit = Number.isFinite(options.notesLimit) ? options.notesLimit : DEFAULT_COMPLETION_NOTES_LIMIT;
  // PERF: sanitizeCompletionNotes (run by _finalizeCompletionNotes) is the dominant
  // parse cost — ~11 regex passes per entry, profiled at ~43% of the process. The old
  // code sanitized EVERY entry inline during the scan, so a 3.6MB archive with thousands
  // of entries paid that cost in full even when the caller only wanted the top-N (or only
  // reads .date/.number). We now accumulate raw notes during the scan and defer sanitizing
  // until after the sort + slice, so only the entries actually returned are sanitized.
  const skipNotesSanitize = options.skipNotesSanitize === true;
  // Scan the FULL file (not just getMainContent) so that prompt entries
  // appended after the external-changes delimiter are never silently dropped.
  // The external section only contains table rows, which never match HEADING_RE,
  // so they are harmlessly ignored by the loop below.
  const lines   = content.split('\n');
  const entries = [];
  let current   = null;
  let inNotes   = false;   // true while accumulating multi-line notes
  let groupedWarningReported = false;

  // Push the in-progress entry WITHOUT sanitizing — sanitize happens post-slice.
  const closeCurrent = () => { if (current) { entries.push(current); current = null; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // External-changes delimiter — never a prompt entry; reset notes state and skip.
    if (line.trim() === EXTERNAL_DELIMITER) {
      inNotes = false;
      continue;
    }

    const m = line.match(HEADING_RE);
    if (m) {
      if (GROUPED_LEGACY_HEADER_RE.test(m[2] || '')) {
        if (!groupedWarningReported) {
          recordGroupedCompletionHeaderWarning({ filePath: options.filePath, revision: options.fileRevision, header: line.trim() });
          groupedWarningReported = true;
        }
        closeCurrent();
        inNotes = false;
        continue;
      }
      inNotes = false;
      closeCurrent();
      current = {
        number:      m[1].toLowerCase(),
        description: m[2].trim(),
        status:    null,
        needsInput: false,
        commit:    null,
        date:      null,
        timestamp: null,
        notes:     null,
        queueRowId: null,
        sourceNode: null,
        provenance: null,
        launchAttemptId: null,
        launchAttemptIdFieldCount: 0,
        launchAttemptIdConflict: false,
      };
      continue;
    }

    // Any Markdown heading that didn't match HEADING_RE (e.g. "## INCIDENT —") should
    // still close the current entry so its field lines don't corrupt the entry above it.
    if (/^#{1,4}\s/.test(line)) {
      if (current) {
        closeCurrent();
        inNotes = false;
      }
      if (HEADING_LIKE_RE.test(line)) {
        // freeform headings in completion logs are expected — suppress to avoid log spam
      }
      continue;
    }

    if (!current) continue;

    // A known field marker ends any ongoing notes block
    const statusM = line.match(/\*\*Status:\*\*\s*(.*)/);
    if (statusM) {
      inNotes = false;
      current.status = statusM[1].trim();
      if (current.status.includes('⚠️') && /needs\s*input/i.test(current.status)) current.needsInput = true;
      continue;
    }

    const commitM = line.match(/\*\*Commit:\*\*\s*(.*)/);
    if (commitM) { inNotes = false; current.commit = commitM[1].trim(); continue; }

    const dateM = line.match(/\*\*Date:\*\*\s*(.*)/);
    if (dateM) { inNotes = false; current.date = current.timestamp = normalizeDateString(dateM[1].trim()); continue; }

    const modelM = line.match(/\*\*Model:\*\*\s*(.*)/);
    if (modelM) { inNotes = false; current.model = modelM[1].trim(); continue; }

    const reportedModelM = line.match(/\*\*Reported model:\*\*\s*(.*)/i);
    if (reportedModelM) { inNotes = false; current.reportedModel = reportedModelM[1].trim(); continue; }

    const queueRowM = line.match(/\*\*Queue Row ID:\*\*\s*q?(\d+)/i);
    if (queueRowM) { inNotes = false; current.queueRowId = parseInt(queueRowM[1], 10); continue; }

    const sourceNodeM = line.match(/^\*\*Source Node:\*\*\s*([^\r\n]+)$/i);
    if (sourceNodeM) { inNotes = false; current.sourceNode = sourceNodeM[1].trim(); continue; }

    const provenanceM = line.match(/^\*\*Provenance:\*\*\s*([^\r\n]+)$/i);
    if (provenanceM) { inNotes = false; current.provenance = provenanceM[1].trim(); continue; }

    const launchAttemptM = !inNotes && line.match(/^\*\*Launch Attempt ID:\*\*\s*([^\r\n]*)$/i);
    if (launchAttemptM) {
      current.launchAttemptIdFieldCount += 1;
      if (current.launchAttemptIdFieldCount === 1) {
        current.launchAttemptId = launchAttemptM[1].trim() || null;
      } else {
        current.launchAttemptId = null;
        current.launchAttemptIdConflict = true;
      }
      continue;
    }

    const notesM = line.match(/\*\*Notes:\*\*\s*(.*)/);
    if (notesM) { current.notes = notesM[1].trim(); inNotes = true; continue; }

    // Continuation lines while inside a notes block — use --- separator as
    // terminator instead of blank lines so paragraph breaks are preserved
    if (inNotes) {
      if (line.trim() === '---') {
        inNotes = false;
      } else {
        current.notes += '\n' + line.trimEnd();
      }
      continue;
    }
  }

  closeCurrent();
  for (const entry of entries) {
    const identity = reconcilePromptCollisionEntry(entry);
    if (!identity) continue;
    entry.number = identity.number;
    entry.originalPromptNumber = identity.originalPromptNumber;
    entry.collisionReconciled = true;
    if (!entry.sourceNode) entry.sourceNode = identity.sourceNode;
  }
  // Sort by prompt number descending (newest first) — file order is not
  // guaranteed because entries may be appended out-of-order at the bottom.
  entries.sort((a, b) => comparePromptNumbers(b.number, a.number));

  // Narrow to the entries we'll actually return BEFORE sanitizing notes, so the
  // expensive sanitize runs on at most `count` entries instead of the whole file.
  let selected;
  if (number != null) {
    const needle = String(number).toLowerCase();
    selected = entries.filter(e => e.number === needle);
  } else {
    selected = count > 0 ? entries.slice(0, count) : entries;
  }
  if (!skipNotesSanitize) {
    for (const entry of selected) _finalizeCompletionNotes(entry, notesLimit);
  }
  return selected;
}

/**
 * Parse a compact-log file content into entries (no notes).
 * @param {string} content
 * @returns {object[]}
 */
function _parseCompactRows(content) {
  const lines = content.split('\n');
  const entries = [];
  // | #N | icon | description | commit | date |
  // Status text may include a verification summary (Reach #595/#596 use 58/86
  // characters). Keep every cell and the total line bounded for hostile logs.
  const ROW_RE = /^\|\s*#(\d+[a-z]?)\s*\|\s*([^|]{0,256})\s*\|\s*([^|]{0,300})\s*\|\s*([^|]{0,30})\s*\|\s*([^|]{0,40})\s*\|\s*$/i;

  for (const line of lines) {
    if (line.length > 800) continue;
    if (line.trim() === EXTERNAL_DELIMITER) break;
    if (HEADING_RE.test(line)) break;
    const m = line.match(ROW_RE);
    if (!m) continue;
    entries.push({
      number:      m[1].toLowerCase(),
      description: repairCompletionText(m[3] || ''),
      status:      statusFromCompactIcon(m[2] || ''),
      needsInput:  /needs.?input/i.test(m[2]) || (m[2] || '').trim() === '⚠️',
      commit:      repairCompletionText(m[4] || ''),
      date:        normalizeDateString(repairCompletionText(m[5] || '')),
      timestamp:   normalizeDateString(repairCompletionText(m[5] || '')),
      notes:       null,
      queueRowId:  null,
      sourceNode:  null,
      provenance:  null,
      launchAttemptId: null,
      launchAttemptIdFieldCount: 0,
      launchAttemptIdConflict: false,
    });
    const identity = reconcilePromptCollisionEntry(entries[entries.length - 1]);
    if (identity) {
      const entry = entries[entries.length - 1];
      entry.number = identity.number;
      entry.originalPromptNumber = identity.originalPromptNumber;
      entry.collisionReconciled = true;
      entry.sourceNode = identity.sourceNode;
    }
  }
  entries.sort((a, b) => comparePromptNumbers(b.number, a.number));
  return entries;
}

function _parseBothFormats(content, options = {}) {
  // options.limit (newest-N) lets the block parser sanitize only the top-N entries
  // instead of every entry in the file — see _parseEntriesContent. Compact rows carry
  // no notes (notesTruncated), so they're cheap and left unbounded.
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : 0;
  const blockEntries = _parseEntriesContent(content, limit, undefined, options);
  const compactRows  = _parseCompactRows(content).map(e => ({ ...e, notesTruncated: true }));
  return dedupeCompletionEntries([...blockEntries, ...compactRows]);
}

function _filterEntries(entries, count, number) {
  let filtered = entries;
  if (number != null) {
    const needle = String(number).toLowerCase();
    filtered = filtered.filter(e => e.number === needle);
  }
  return count > 0 ? filtered.slice(0, count) : filtered;
}

/**
 * Parse completion-log Markdown already held in memory. Canonical-branch
 * availability checks use this so `git show <ref>:<path>` can be evaluated
 * without projecting that content into the checked-out working tree.
 */
export function parseCompletionEntriesContent(content, count = 0, number, options = {}) {
  recordCompletionParse({ caller: options.caller || completionParseCaller('parse-content'), project: options.project,
    parser: 'markdown-content', filesParsed: 1, bytesParsed: Buffer.byteLength(String(content || '')) });
  const entries = _parseBothFormats(String(content || ''), {
    ...options,
    limit: count > 0 ? count : 0,
  });
  return _filterEntries(entries, count, number);
}

/**
 * Compute the count of rows in a compact-log content.
 * @param {string} content
 * @returns {{ lastCompleted: object|null, count: number }}
 */
function _parseCompactSummary(content) {
  const entries = _parseCompactRows(content);
  if (entries.length === 0) return { lastCompleted: null, count: 0 };
  // entries are already sorted newest-first
  const top = entries[0];
  return {
    lastCompleted: {
      number:      top.number,
      description: top.description || `Prompt ${top.number}`,
      commit:      top.commit && top.commit !== 'none' && top.commit !== '(pending)' ? top.commit : null,
      completedAt: top.date || null,
    },
    count: entries.length,
  };
}

/**
 * Compute status fields from a file's mtime.
 * @param {number} mtimeMs  — 0 if file absent
 * @returns {{ status: string, lastActivityMinutes: number }}
 */
const STALE_THRESHOLD_MINUTES = 7 * 24 * 60;

function _mtimeToStatus(mtimeMs) {
  if (mtimeMs === 0) return { status: 'waiting', lastActivityMinutes: -1 };

  const now        = Date.now();
  const minutesAgo = Math.round((now - mtimeMs) / 60_000);

  if ((now - mtimeMs) < 2 * 60_000) return { status: 'idle',  lastActivityMinutes: minutesAgo };
  if (minutesAgo >= STALE_THRESHOLD_MINUTES) return { status: 'stale', lastActivityMinutes: minutesAgo };
  return                                   { status: 'idle',  lastActivityMinutes: minutesAgo };
}

// ---------------------------------------------------------------------------
// Async API  (use these in Express routes — never blocks the event loop)
// ---------------------------------------------------------------------------

/**
 * Async parse — reads completion log and all archives on libuv's thread pool.
 * @param {string} filePath
 * @returns {Promise<{ lastCompleted: object|null, count: number }>}
 */
// HOTPATH-001 — `/status` runs for every registered project every few seconds.
// It needs the current compact index, not historical completion bodies, so it
// must never stat or parse an archive family. Active logs keep their newest
// entries at the head; 128 KiB comfortably covers the compact index while
// bounding a cold status poll to one small active-file read.
const STATUS_LOG_HEAD_BYTES = 128 * 1024;
const _completionLogSummaryCache = new Map(); // filePath -> { statSig, summary }

async function readActiveCompletionLogHead(filePath) {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(STATUS_LOG_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

function readActiveCompletionLogHeadSync(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(STATUS_LOG_HEAD_BYTES);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function summarizeActiveCompletionLog(content) {
  return _parseBothFormats(content, { limit: 0 }).reduce((result, entry) => {
    if (!result.lastCompleted || comparePromptNumbers(entry.number, result.lastCompleted.number) > 0) {
      result.lastCompleted = {
        number: entry.number,
        description: entry.description || `Prompt ${entry.number}`,
        commit: entry.commit && !/^(?:none|\(pending\))$/i.test(entry.commit) ? entry.commit : null,
        completedAt: entry.timestamp || entry.date || null,
      };
    }
    result.count += 1;
    return result;
  }, { lastCompleted: null, count: 0 });
}

export async function parseCompletionLogAsync(filePath) {
  return parseCompletionLogSummaryOffThread(filePath);
}

/** Worker-only compact status parser. */
export function parseCompletionLogSummaryInWorker(filePath) {
  try {
    const activeStat = statSync(filePath);
    const statSig = `${activeStat.mtimeMs}:${activeStat.size}`;
    const cached = _completionLogSummaryCache.get(filePath);
    if (cached && cached.statSig === statSig) {
      recordCompletionParse({ caller: 'parse-summary', parser: 'summary', path: filePath, revision: statSig, cache: 'hit' });
      return structuredClone(cached.summary);
    }
    const content = readActiveCompletionLogHeadSync(filePath);
    recordCompletionParse({ caller: 'parse-summary', parser: 'summary', path: filePath, revision: statSig,
      reason: cached ? 'revision-changed' : 'cold-worker', filesParsed: 1, bytesParsed: Buffer.byteLength(content) });
    const summary = summarizeActiveCompletionLog(content);
    _completionLogSummaryCache.set(filePath, { statSig, summary });
    return structuredClone(summary);
  } catch {
    return { lastCompleted: null, count: 0 };
  }
}

/**
 * Async status inference — uses non-blocking stat().
 * @param {string} completionLogPath
 * @returns {Promise<{ status: string, lastActivityMinutes: number }>}
 */
export async function inferStatusAsync(completionLogPath) {
  try {
    return _mtimeToStatus(Number((await stat(completionLogPath)).mtimeMs) || 0);
  } catch {
    return _mtimeToStatus(0);
  }
}

/**
 * Async full status — reads log and stat in parallel.
 * @param {string} completionLogPath
 * @param {string} projectName
 * @returns {Promise<object>}
 */
export async function buildStatusAsync(completionLogPath, projectName) {
  const [{ lastCompleted, count }, { status, lastActivityMinutes }] = await Promise.all([
    parseCompletionLogAsync(completionLogPath),
    inferStatusAsync(completionLogPath),
  ]);
  return {
    timestamp:                      new Date().toISOString(),
    project:                        projectName,
    current_prompt:                 null,   // overlaid by server from queue
    last_completed:                 lastCompleted,
    code_status:                    status,
    last_activity_minutes:          lastActivityMinutes,
    flags:                          [],
    prompts_completed_this_session: count,
  };
}

/**
 * Resolve the project start date (YYYY-MM-DD string).
 * Priority: completion log oldest entry → folder birthtime.
 * Does NOT persist to config — caller is responsible for that.
 * @param {string} projectPath — absolute path to project root
 * @param {string} completionLogRelPath — relative path to completion log
 * @returns {Promise<string>} YYYY-MM-DD
 */
export async function resolveStartDate(projectPath, completionLogRelPath) {
  const logPath = join(projectPath, completionLogRelPath);
  try {
    const entries = await parseMergedCompletionEntries(logPath, 0, undefined, { skipNotesSanitize: true });
    const dates = entries.map(entry => String(entry.date || entry.timestamp || '').slice(0, 10))
      .filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date));
    if (dates.length > 0) {
      // Sort ascending to find oldest
      dates.sort();
      return dates[0];
    }
  } catch { /* log absent or unreadable — fall through */ }

  // Fall back to folder creation time
  try {
    const s = await stat(projectPath);
    const birth = s.birthtime || s.mtime;
    return birth.toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/**
 * Async status for one project.
 * @param {string} slug
 * @param {object} projectConfig
 * @returns {Promise<object>}
 */
export async function buildStatusForProjectAsync(slug, projectConfig) {
  const logPath = join(projectConfig.path, projectConfig.completion_log);
  const status  = await buildStatusAsync(logPath, projectConfig.display_name || slug);
  // #2293a — surface active file locks in the status payload (orbit_status).
  let locks = { fileLocks: 0, fileLocksDetail: [] };
  try { locks = getFileLocksStatus(slug); } catch { /* file-locks optional */ }
  return {
    slug,
    currentSlug: projectConfig.currentSlug || slug,
    projectId: projectConfig.authority?.projectId || null,
    ...status,
    conflictStatus:  projectConfig.conflictStatus ?? 'clean',
    project_status: projectConfig.status   || 'active',
    progress:       projectConfig.progress ?? 0,
    path:           projectConfig.path,
    created_at:     projectConfig.created_at || null,
    fileLocks:       locks.fileLocks,
    fileLocksDetail: locks.fileLocksDetail,
  };
}

/**
 * Async status for all projects — I/O runs in parallel.
 * @param {Record<string, object>} projects
 * @returns {Promise<object[]>}
 */
export async function buildAllStatusesAsync(projects) {
  return Promise.all(
    Object.entries(projects).map(([slug, pc]) => buildStatusForProjectAsync(slug, pc)),
  );
}

/**
 * Async structured entries (newest first).
 * Transparently reads across archives if count > active_log_size.
 * @param {string} filePath
 * @param {number} [count=0] — 0 means all entries
 * @param {string|number} [number] — specific prompt number to find
 * @returns {Promise<object[]>}
 */
/**
 * Parse only the active COMPLETION_LOG.md file (no archive).
 * Returns deduped entries from the active log in file order (not sorted).
 * Used by the split active/archive cache in _getCompletionEntries.
 */
export async function parseActiveOnly(filePath, options = {}) {
  return parseMergedCompletionEntries(filePath, options.limit || 0, undefined, options);
}

/**
 * Parse only the archive (COMPLETION_LOG.archive.md plus rotated archives).
 * Returns deduped entries from all archive files in file order (not sorted).
 * Used by the split active/archive cache in _getCompletionEntries.
 */
export async function parseArchiveOnly(filePath, options = {}) {
  const legacyPath = String(filePath).replace(/\.archive\.md$/i, '.md');
  return parseMergedCompletionEntries(legacyPath, options.limit || 0, undefined, options);
}

/**
 * Compare two prompt number strings for sorting. Re-exported so callers like
 * server.js _getCompletionEntries can sort merged active+archive entries.
 */
export function compareEntryNumbers(a, b) {
  return comparePromptNumbers(a, b);
}

// ---------------------------------------------------------------------------
// Completion-entry parse cache
// ---------------------------------------------------------------------------
// parseCompletionEntries[Async] re-reads, re-parses, and re-runs the 11-pass
// sanitizeCompletionNotes on every entry, on every call. Dashboard endpoints
// poll completion data several times per 5s, so an unchanged log is fully
// re-parsed constantly — a main-process CPU profile attributed ~43% of the
// process to this path (stripInline alone 33%).
//
// The cache holds ONE slot per (filePath, options): the slot value is
// { statSig, entries }, where statSig is the on-disk state (mtimeMs + size) of
// every file the parse reads — the main log plus every archive. A lookup
// compares the live statSig to the stored one; a mismatch re-parses and
// OVERWRITES the same slot. The file stats are a COMPARISON FIELD, never part
// of the map key — keying on them would leak, because every completion-log
// write would add a new permanent entry holding a full parsed array. PURE
// WRAPPER: it never alters parse output. A hit (and the miss that populates
// it) returns a structuredClone, because _filterEntries can hand the array
// back by reference and callers must never receive the cached copy.
//
// Bounded by project count × option-variants (a handful) — no eviction needed.
// Raw family entries are shared across counts, number filters and note display
// options. Bounded heads have their own slot. Revisions replace a slot; explicit
// invalidation releases its entries, retaining only the reason until next read.
const _completionEntriesCache = new Map(); // cacheId -> { statSig, entries }
const _mergedCompletionEntriesCache = new Map(); // legacy filePath -> { statSig, entries }
const _completionEntriesCacheInvalidationListeners = new Set();

/** Register a main-process listener for completion-log cache invalidation. */
export function onCompletionEntriesCacheInvalidated(listener) {
  if (typeof listener !== 'function') return () => {};
  _completionEntriesCacheInvalidationListeners.add(listener);
  return () => _completionEntriesCacheInvalidationListeners.delete(listener);
}

function _notifyCompletionEntriesCacheInvalidated(filePath) {
  if (!isMainThread) return;
  for (const listener of _completionEntriesCacheInvalidationListeners) {
    try { listener(filePath); } catch { /* cache observers are best-effort */ }
  }
}

function _completionCacheId(filePath, options) {
  let optSig = '{}';
  try { optSig = JSON.stringify(options || {}); } catch { optSig = 'unstringifiable'; }
  return `${filePath}|opts=${optSig}`;
}

function _familyCacheId(filePath, options, headBytes) {
  // These options affect telemetry or the cloned result, never the raw AST.
  const { caller, project, cache, skipNotesSanitize, notesLimit, headBytes: ignored, ...parseOptions } = options;
  return _completionCacheId(filePath, Object.fromEntries(Object.entries({ ...parseOptions, headBytes }).sort(([a], [b]) => a.localeCompare(b))));
}

function _invalidateFamilySlots(matches) {
  for (const [key, slot] of _mergedCompletionEntriesCache) {
    if (matches(key)) _mergedCompletionEntriesCache.set(key, { statSig: slot.statSig, invalidated: true });
  }
}

export function invalidateCompletionEntriesCache(filePath, options) {
  if (!filePath) {
    _completionEntriesCache.clear();
    _completionLogSummaryCache.clear();
    _notifyCompletionEntriesCacheInvalidated(null);
    if (isMainThread) void invalidateCompletionParseCacheOffThread(null).catch(() => {});
    return;
  }
  if (options === undefined) {
    const prefix = `${filePath}|opts=`;
    for (const key of [..._completionEntriesCache.keys()]) {
      if (key.startsWith(prefix)) _completionEntriesCache.delete(key);
    }
    _completionLogSummaryCache.delete(filePath);
    _notifyCompletionEntriesCacheInvalidated(filePath);
    if (isMainThread) void invalidateCompletionParseCacheOffThread(filePath).catch(() => {});
    return;
  }
  _completionEntriesCache.delete(_completionCacheId(filePath, options));
  _completionLogSummaryCache.delete(filePath);
  _notifyCompletionEntriesCacheInvalidated(filePath);
  if (isMainThread) void invalidateCompletionParseCacheOffThread(filePath).catch(() => {});
}

export function invalidateMergedCompletionEntriesCache(projectPath) {
  if (!projectPath) {
    _invalidateFamilySlots(() => true);
    _completionLogSummaryCache.clear();
    _notifyCompletionEntriesCacheInvalidated(null);
    if (isMainThread) void invalidateCompletionParseCacheOffThread(null).catch(() => {});
    return;
  }
  _invalidateFamilySlots(key => dirname(key.split('|opts=')[0]) === projectPath);
  for (const key of [..._completionLogSummaryCache.keys()]) {
    if (dirname(key) === projectPath) _completionLogSummaryCache.delete(key);
  }
  _notifyCompletionEntriesCacheInvalidated(projectPath);
  if (isMainThread) void invalidateCompletionParseCacheOffThread(projectPath).catch(() => {});
}

function _completionTimestamp(entry) {
  const parsed = Date.parse(entry?.timestamp || entry?.date || '');
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

/**
 * Newest completion first, by recorded completion time; prompt number and
 * source node only break ties. Prompt numbers are not chronological (numbering
 * jumps put months-old rows above today's work), so "most recent" ranks here.
 */
export function compareEntriesNewestFirst(a, b) {
  const aTimestamp = _completionTimestamp(a);
  const bTimestamp = _completionTimestamp(b);
  if (aTimestamp !== bTimestamp) return bTimestamp > aTimestamp ? 1 : -1;
  const byNumber = comparePromptNumbers(String(b.number || ''), String(a.number || ''));
  if (byNumber !== 0) return byNumber;
  return String(a.sourceNode || '').localeCompare(String(b.sourceNode || ''));
}

function _sortMergedCompletionEntries(entries) {
  return entries.sort(compareEntriesNewestFirst);
}

function _dedupeMergedCompletionEntries(entries) {
  const byNodePrompt = new Map();
  for (const entry of _sortMergedCompletionEntries(entries)) {
    const sourceNode = String(entry.sourceNode || 'legacy').trim() || 'legacy';
    const number = String(entry.number || '').trim().toLowerCase();
    const key = `${sourceNode.toLowerCase()}\0${number}`;
    const candidate = { ...entry, sourceNode };
    const existing = byNodePrompt.get(key);
    if (!existing) {
      byNodePrompt.set(key, candidate);
      continue;
    }
    // Same node + prompt can exist in its compact index, detailed archive, and
    // preserved legacy history. Keep one record, preferring the detailed body.
    if ((!existing.notes && candidate.notes) || (existing.notesTruncated && !candidate.notesTruncated)) {
      byNodePrompt.set(key, candidate);
    }
  }
  return _sortMergedCompletionEntries([...byNodePrompt.values()]);
}

/**
 * Read the configured shared log family, merge active/archive/rotated entries by
 * timestamp, and dedupe identical (sourceNode, promptNumber) identities.
 * The existing worker cache retains raw entries, never the merged projection.
 */
export async function parseMergedCompletionEntries(legacyFilePath, count = 0, number, options = {}) {
  return parseCompletionEntriesOffThread(legacyFilePath, count, number, options);
}

/**
 * Worker-only parser. It deliberately performs byte reads, signatures, and
 * Markdown parsing synchronously because this function is only invoked by the
 * completion worker; Express callers use parseMergedCompletionEntries().
 */
export function parseCompletionEntriesInWorker(legacyFilePath, count = 0, number, options = {}) {
  // `headBytes` bounds the read to the newest region of the active log and its
  // archive. It is a distinct cache variant from the full family.
  const headBytes = Number.isFinite(options.headBytes) && options.headBytes > 0 ? Math.floor(options.headBytes) : 0;
  const readOptions = { freshArchives: true, ...(headBytes ? { headBytes, includeRotated: false } : {}) };
  const metadata = readCompletionLog(legacyFilePath, { ...readOptions, includeContent: false });
  const statSig = metadata.signature;
  const useCache = options.cache !== false;
  const cacheId = _familyCacheId(legacyFilePath, options, headBytes);
  const cached = useCache ? _mergedCompletionEntriesCache.get(cacheId) : null;
  let entries;
  if (cached && !cached.invalidated && cached.statSig === statSig) {
    recordCompletionParse({ caller: options.caller || 'parse-family', project: options.project, path: legacyFilePath,
      parser: headBytes ? 'markdown-head' : 'markdown-family', revision: statSig, cache: 'hit' });
    entries = cached.entries;
  } else {
    const parseOptions = { ...options, skipNotesSanitize: true };
    const snapshot = readCompletionLog(legacyFilePath, readOptions);
    recordCompletionParse({ caller: options.caller || 'parse-family', project: options.project, path: legacyFilePath,
      parser: headBytes ? 'markdown-head' : 'markdown-family', revision: snapshot.signature,
      reason: !useCache ? 'ineligible-options' : cached?.invalidated ? 'invalidated' : cached ? 'revision-changed'
        : [..._mergedCompletionEntriesCache.keys()].some(key => key.startsWith(`${legacyFilePath}|opts=`)) ? 'cold-options' : 'cold-worker',
      filesParsed: snapshot.files.filter(file => file.content != null).length,
      bytesParsed: snapshot.files.reduce((sum, file) => sum + (file.content == null ? 0 : Buffer.byteLength(file.content)), 0) });
    try {
      const perSource = snapshot.sources.map((source) => {
        const blockEntries = [];
        const compactEntries = [];
        for (const file of source.files) {
          const content = file.content;
          if (content == null) continue;
          blockEntries.push(..._parseEntriesContent(content, 0, undefined, {
            ...parseOptions, filePath: file.path, fileRevision: `${file.mtimeMs}:${file.size}`,
          }));
          compactEntries.push(..._parseCompactRows(content));
          file.content = null;
        }
        // When a full body exists anywhere in this source family, its compact row
        // is only an index projection. Drop that row before attribution; otherwise
        // an unattributed legacy row could become a false third identity beside
        // two real pre-lease node collisions sharing the prompt number.
        const blockNumbers = new Set(blockEntries.map(entry => String(entry.number).toLowerCase()));
        const sourceEntries = blockEntries.concat(
          compactEntries.filter(entry => !blockNumbers.has(String(entry.number).toLowerCase())),
        );
        return sourceEntries.map(entry => ({
          ...entry,
          description: repairCompletionText(entry.description || ''),
          status: repairCompletionText(entry.status || ''),
          commit: repairCompletionText(entry.commit || ''),
          notes: entry.notes == null ? entry.notes : repairCompletionText(entry.notes),
          sourceNode: String(entry.sourceNode || source.sourceNode).trim() || source.sourceNode,
        })).map(entry => {
          const identity = reconcilePromptCollisionEntry(entry);
          if (!identity) return entry;
          return {
            ...entry,
            number: identity.number,
            originalPromptNumber: identity.originalPromptNumber,
            collisionReconciled: true,
            sourceNode: identity.sourceNode,
          };
        });
      });
      entries = _dedupeMergedCompletionEntries(perSource.flat());
      if (useCache) _mergedCompletionEntriesCache.set(cacheId, { statSig: snapshot.signature, entries });
    } finally {
      snapshot.content = null;
      for (const file of snapshot.files || []) file.content = null;
    }
  }

  let selected = entries;
  if (number != null) {
    const needle = String(number).toLowerCase();
    selected = selected.filter(entry => String(entry.number).toLowerCase() === needle);
  }
  if (count > 0) selected = selected.slice(0, count);
  const result = structuredClone(selected);
  if (options.skipNotesSanitize !== true) {
    const notesLimit = Number.isFinite(options.notesLimit) ? options.notesLimit : DEFAULT_COMPLETION_NOTES_LIMIT;
    for (const entry of result) _finalizeCompletionNotes(entry, notesLimit);
  }
  return result;
}

export async function parseCompletionEntriesAsync(filePath, count = 0, number, options = {}) {
  return parseMergedCompletionEntries(filePath, count, number, options);
}

// ---------------------------------------------------------------------------
// Sync API  (kept for non-Express callers; do not call from route handlers)
// ---------------------------------------------------------------------------

/** @deprecated Use parseCompletionLogAsync in Express routes. */
export function parseCompletionLog(filePath) {
  try {
    const content = readActiveCompletionLogHeadSync(filePath);
    recordCompletionParse({ caller: 'parse-summary-sync', parser: 'summary', path: filePath,
      filesParsed: 1, bytesParsed: Buffer.byteLength(content) });
    return summarizeActiveCompletionLog(content);
  } catch {
    return { lastCompleted: null, count: 0 };
  }
}

/** @deprecated Use inferStatusAsync in Express routes. */
export function inferStatus(completionLogPath) {
  try {
    return _mtimeToStatus(Number(statSync(completionLogPath).mtimeMs) || 0);
  } catch {
    return _mtimeToStatus(0);
  }
}

/** @deprecated Use buildStatusAsync in Express routes. */
export function buildStatus(completionLogPath, projectName) {
  const { lastCompleted, count } = parseCompletionLog(completionLogPath);
  const { status, lastActivityMinutes } = inferStatus(completionLogPath);
  return {
    timestamp:                      new Date().toISOString(),
    project:                        projectName,
    current_prompt:                 null,
    last_completed:                 lastCompleted,
    code_status:                    status,
    last_activity_minutes:          lastActivityMinutes,
    flags:                          [],
    prompts_completed_this_session: count,
  };
}

/** @deprecated Use buildStatusForProjectAsync in Express routes. */
export function buildStatusForProject(slug, projectConfig) {
  const logPath = join(projectConfig.path, projectConfig.completion_log);
  const status  = buildStatus(logPath, projectConfig.display_name || slug);
  return {
    slug,
    ...status,
    conflictStatus:  projectConfig.conflictStatus ?? 'clean',
    project_status: projectConfig.status   || 'active',
    progress:       projectConfig.progress ?? 0,
    path:           projectConfig.path,
  };
}

/** @deprecated Use buildAllStatusesAsync in Express routes. */
export function buildAllStatuses(projects) {
  return Object.entries(projects).map(([slug, pc]) => buildStatusForProject(slug, pc));
}

/** @deprecated Use parseCompletionEntriesAsync in Express routes. */
export function parseCompletionEntries(filePath, count = 0, number, options = {}) {
  return parseCompletionEntriesInWorker(filePath, count, number, options);
}

// ---------------------------------------------------------------------------
// Formatting (pure — no I/O)
// ---------------------------------------------------------------------------

/**
 * Format the status object as readable markdown.
 * @param {object} status
 * @returns {string}
 */
export function formatStatusMarkdown(status) {
  const lines = [];
  lines.push(`# Orbit — ${status.project}`);
  lines.push('');
  lines.push(`**Status:** ${status.code_status}`);

  if (status.last_activity_minutes >= 0) {
    lines.push(`**Last activity:** ${status.last_activity_minutes} minute${status.last_activity_minutes === 1 ? '' : 's'} ago`);
  }

  lines.push('');

  if (status.current_prompt) {
    lines.push(`## Current Prompt`);
    lines.push(`**#${status.current_prompt.number}** — ${status.current_prompt.description}`);
    if (status.current_prompt.status) lines.push(`_Queue state: ${status.current_prompt.status}_`);
    if (status.current_prompt.waitingReason) lines.push(`_${status.current_prompt.waitingReason}_`);
    lines.push('');
  } else {
    lines.push(`## Current Prompt`);
    lines.push('_No pending prompts in queue_');
    lines.push('');
  }

  if (Array.isArray(status.waiting_prompts) && status.waiting_prompts.length > 0) {
    lines.push('## Waiting Prompts');
    for (const prompt of status.waiting_prompts) {
      lines.push(`- **#${prompt.number}** — ${prompt.description}${prompt.waitingReason ? ` — ${prompt.waitingReason}` : ''}`);
    }
    lines.push('');
  }

  if (status.last_completed) {
    lines.push(`## Last Completed`);
    let completedLine = `**#${status.last_completed.number}** — ${status.last_completed.description}`;
    if (status.last_completed.commit) completedLine += ` (\`${status.last_completed.commit}\`)`;
    lines.push(completedLine);
    if (status.last_completed.completedAt) lines.push(`_Completed: ${status.last_completed.completedAt}_`);
    lines.push('');
  }

  lines.push(`**Prompts completed this session:** ${status.prompts_completed_this_session}`);
  lines.push('');
  lines.push(`_Updated: ${status.timestamp}_`);

  return lines.join('\n');
}
