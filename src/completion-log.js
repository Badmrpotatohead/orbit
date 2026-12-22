// ============================================================
// Orbit — Completion Log Utility
// ============================================================
// Centralizes all reads and writes to COMPLETION_LOG.md.
// Separates main Orbit-queued entries from external git imports.
//
// File structure:
//   [main log entries — real Orbit-queued prompts]
//   <!-- ORBIT_EXTERNAL_CHANGES_START -->
//   ## External Changes
//   <!-- Commits that touched this project but were not queued via Orbit -->
//   | Commit | Description | Date | Source |
//   |--------|-------------|------|--------|
//   | abc1234 | Some commit | 2026-04-10 | orbit |
//
// The delimiter line is the sole separator. Everything above it is the
// main log. Everything at or below it is the external section.

import { createHash } from 'node:crypto';
import { recordCompletionParse } from './completion-parse-telemetry.js';
import { readFileSync, existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { log } from './logger.js';
import { mutate as protectedMutate, protectedAppend, protectedWrite, __protectedWriteInternals } from './protected-write.js';
import { redactVaultSecrets } from './vault-redaction.js';
import { detectCompletionReportTemplateResidue, isCompletionReportTemplateResidue } from './completion-report-integrity.js';
// The required-key set is defined once, in the dependency-free module the
// agent-side delivery helper also imports, so the parser and every rejection
// reason that names a missing key cannot drift apart (#7576).
import { REQUIRED_REPORT_KEYS, completionDimensionReportError } from './run-report-file.js';
import { completionLogCommitFromVerdict, enforceCompletionLogWriteStatus } from './completion-log-truth.js';
import { completionVerdictForRow } from './completion-verdict-authority.js';

export function detectCompletionReportTemplateLeak(value, report = {}) {
  const result = detectCompletionReportTemplateResidue(value, report);
  return { templateLeak: result.templateResidue, reasons: result.reasons };
}

export function isCompletionReportTemplateLeak(value, report = {}) {
  return isCompletionReportTemplateResidue(value, report);
}

export const EXTERNAL_DELIMITER = '<!-- ORBIT_EXTERNAL_CHANGES_START -->';
export const COMPLETION_ARCHIVE_FILES_TTL_MS = 30_000;
const PARTIAL_PARSE_LOG_WINDOW_MS = 60_000;
const _archiveFilesCache = new Map(); // projectPath -> { checkedAt, files }
const _partialParseLogState = new Map(); // signature -> { windowStart, suppressedCount }
let _archiveFilesReaddirCount = 0;
let _partialParseLogSink = log;
let _partialParseLogNow = () => Date.now();
const { withCompletionLogLock } = __protectedWriteInternals;

const EXTERNAL_TABLE_HEADER =
  `## External Changes\n` +
  `<!-- Commits that touched this project but were not queued via Orbit -->\n\n` +
  `| Commit | Description | Date | Source |\n` +
  `|--------|-------------|------|--------|\n`;

// Strip mojibake garbage before a prompt number or [Project] prefix.
// The helper below decides when stripping is safe; this regex only trims the
// leading junk slice once that decision has been made.
const LEADING_DESCRIPTION_PREFIX_RE = /^[^\[#]*/u;
const LEADING_DESCRIPTION_PREFIX_MARKER_RE = /[\u00c0-\u00ff\u2010-\u201f\u20a0-\u20cf\u2190-\u21ff]/u;

export const COMPACT_HEADER_LINE = '<!-- Orbit Compact Log — one line per entry, newest first -->';
export const COMPACT_INDEX_HEADER =
  `${COMPACT_HEADER_LINE}\n` +
  `<!-- Full notes: COMPLETION_LOG.archive.md -->\n` +
  `<!-- Format: | #N | status | description | commit | date | -->\n\n`;
export const RECONCILED_COMPLETION_BLOCK_MARKER = 'ORBIT_RECONCILED_COMPLETION_BLOCK';
export const SELF_HEAL_CONVERGENCE_ALARM_THRESHOLD = 3;
const RECONCILED_COMPLETION_BLOCK_RE =
  /<!--\s*ORBIT_RECONCILED_COMPLETION_BLOCK\s+id=([a-f0-9]{24})\s+prompt=#([^\s]+)\s+commit=([^\s]+)\s*-->/gi;
const _selfHealConvergenceState = new Map();
const MAX_LEADING_COMPACT_COMMENT_LINES = 8;

function normalizeCompletionWriteText(value) {
  return redactVaultSecrets(value)
    // #3834 — force LF line endings. Writing CRLF on Windows makes the file
    // look dirty to `git pull --rebase` (a CRLF-only diff) even though
    // `git status --porcelain` misses it, which fails the pre-pull and blocks
    // the queue on every ship. Normalize before any other cleanup.
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .normalize('NFC')
    .replace(/âœ…/g, '✅')
    .replace(/âš ï¸/g, '⚠️')
    .replace(/âŒ/g, '❌')
    .replace(/ðŸš«/g, '🚫')
    .replace(/â€”/g, '—')
    .replace(/â€“/g, '–')
    .replace(/â€¦/g, '…')
    .replace(/â†’/g, '→')
    .replace(/â€"/g, '—');
}

/**
 * Detect whether a completion log file is in the compact (index-only) format.
 * @param {string} content
 * @returns {boolean}
 */
export function isCompactFormat(content) {
  if (typeof content !== 'string') return false;
  const normalized = content.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  const hasFullNotesBlocks = /^\*\*Notes:\*\*/m.test(normalized);
  if (findLeadingCompactSentinelIndex(lines) !== -1) {
    return !hasFullNotesBlocks;
  }
  const scanLimit = Math.min(lines.length, 200);
  for (let i = 0; i < scanLimit; i++) {
    if (String(lines[i] || '').includes('Orbit Compact Log')) {
      if (!hasFullNotesBlocks) {
        log(`[completion-log] WARNING: Compact sentinel found at line ${i + 1} instead of line 1 — file may be corrupted`);
        return true;
      }
      return false;
    }
  }
  return false;
}

/**
 * Authoritative compact check: true when the compact sentinel follows only a
 * bounded run of leading HTML metadata comments (for example, `<!-- project: -->`).
 * Unlike isCompactFormat (which flips to false the moment any leaked **Notes:**
 * block appears), this reflects the file's *intent* so the writer can self-heal
 * a hybrid instead of permanently degrading to full-append.
 * @param {string} content
 * @returns {boolean}
 */
export function hasCompactSentinelAtTop(content) {
  if (typeof content !== 'string') return false;
  const lines = content.replace(/^﻿/, '').split(/\r?\n/);
  return findLeadingCompactSentinelIndex(lines) !== -1;
}

/**
 * Return the compact sentinel index when it is preceded exclusively by a small
 * number of leading HTML comments and blank lines. Project headers are written
 * before the compact sentinel for every project, so they are valid metadata —
 * not a degraded compact log.
 * @param {string[]} lines
 * @returns {number}
 */
function findLeadingCompactSentinelIndex(lines) {
  let leadingCommentLines = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = String(lines[i] || '').replace(/^\uFEFF/, '').trim();
    if (trimmed === '') continue;
    if (trimmed.includes('Orbit Compact Log')) return i;
    if (!/^<!--[\s\S]*-->$/.test(trimmed) || ++leadingCommentLines > MAX_LEADING_COMPACT_COMMENT_LINES) {
      return -1;
    }
  }
  return -1;
}

function invalidateCompletionEntriesCacheAfterWrite(logPath) {
  // Belt-and-braces: the accounting cache already re-validates against the
  // family's stat signature, but a writer that knows it touched this log should
  // never leave a memoized copy behind.
  invalidateCompletionLogAccountingContent(logPath);
  void import('./parser.js')
    .then(({ invalidateCompletionEntriesCache, invalidateMergedCompletionEntriesCache }) => {
      if (typeof invalidateCompletionEntriesCache === 'function') {
        invalidateCompletionEntriesCache(logPath);
      }
      if (typeof invalidateMergedCompletionEntriesCache === 'function') {
        invalidateMergedCompletionEntriesCache(dirname(logPath));
      }
    })
    .catch(() => {});
}

/**
 * Compute the archive path for a given COMPLETION_LOG.md path.
 * @param {string} logPath
 * @returns {string}
 */
export function getCompletionArchivePath(logPath) {
  if (/COMPLETION_LOG\.md$/i.test(logPath)) {
    return logPath.replace(/COMPLETION_LOG\.md$/i, 'COMPLETION_LOG.archive.md');
  }
  if (/COMPLETION_LOG\.[^.]+\.md$/i.test(logPath)) {
    return logPath.replace(/\.md$/i, '.archive.md');
  }
  return logPath.replace(/\.md$/i, '.archive.md');
}

/** Build the compact header with the archive belonging to this exact node. */
export function compactIndexHeaderFor(logPath) {
  return `${COMPACT_HEADER_LINE}\n`
    + `<!-- Full notes: ${basename(getCompletionArchivePath(logPath))} -->\n`
    + `<!-- Format: | #N | status | description | commit | date | -->\n\n`;
}

/**
 * The sole byte-level accessor for completion-log files.
 *
 * Per-node completion logs are retired. `merged` remains accepted as a
 * compatibility spelling, but both scopes read only the configured shared
 * completion-log family.
 *
 * @param {string} legacyLogPath configured legacy COMPLETION_LOG.md path
 * @param {{ scope?: 'merged'|'family', includeContent?: boolean, includeRotated?: boolean }} options
 */
// Bounded callers read only the newest region of a log file. Entries are
// written newest-first, so the head holds the most recent ones; the text is cut
// back to the last complete `## ` entry so a block split by the byte limit is
// never parsed as though it were whole.
function readCompletionLogHead(path, headBytes) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(headBytes);
    const bytesRead = readSync(fd, buffer, 0, headBytes, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const blockBoundary = text.lastIndexOf('\n## ');
    return blockBoundary > 0 ? text.slice(0, blockBoundary) : text.slice(0, Math.max(0, text.lastIndexOf('\n')));
  } finally {
    closeSync(fd);
  }
}

export function readCompletionLog(legacyLogPath, {
  scope = 'merged',
  includeContent = true,
  includeRotated = true,
  headBytes = 0,
  freshArchives = false,
} = {}) {
  if (scope !== 'merged' && scope !== 'family') {
    throw new TypeError(`readCompletionLog: unsupported scope '${scope}'`);
  }
  const rootPath = String(legacyLogPath || '');
  if (!rootPath) throw new TypeError('readCompletionLog: legacyLogPath is required');
  const sourceSpecs = [{ path: rootPath, sourceNode: 'legacy' }];

  const sources = sourceSpecs.map((source) => {
    const archivePath = getCompletionArchivePath(source.path);
    const rotatedPaths = includeRotated
      ? getArchiveFilesForLogPath(source.path, { fresh: freshArchives }).map(file => join(dirname(source.path), file))
      : [];
    const paths = [source.path, archivePath, ...rotatedPaths];
    const files = paths.map((path, index) => {
      let fileStat = null;
      let content = null;
      try { fileStat = statSync(path); } catch { /* absent */ }
      if (includeContent && fileStat) {
        // COMPLETION_LOG_DIRECT_READ_ACCESSOR — coverage permits this one site only.
        try { content = headBytes > 0 && fileStat.size > headBytes ? readCompletionLogHead(path, headBytes) : readFileSync(path, 'utf8'); } catch { content = null; }
      }
      return {
        path,
        kind: index === 0 ? 'active' : index === 1 ? 'archive' : 'rotated',
        exists: Boolean(fileStat),
        mtimeMs: fileStat?.mtimeMs ?? null,
        size: fileStat?.size ?? null,
        content,
      };
    });
    return {
      path: source.path,
      sourceNode: source.sourceNode,
      files,
      active: files[0],
      archive: files[1],
      rotated: files.slice(2),
    };
  });
  const files = sources.flatMap(source => source.files);
  return {
    legacyLogPath: rootPath,
    scope,
    sources,
    files,
    existingFiles: files.filter(file => file.exists),
    content: includeContent
      ? files.filter(file => file.content != null).map(file => file.content).join('\n')
      : null,
    signature: files
      .map(file => `${file.path}:${file.mtimeMs ?? 'absent'}:${file.size ?? 'absent'}`)
      .sort()
      .join(','),
  };
}

// ── Completion-log accounting read (whole family, signature-cached) ──────────
// Accounting asks "was this prompt EVER written to the operator record?". Orbit
// rotates older entries out of COMPLETION_LOG.md into COMPLETION_LOG.archive.md
// (and, once large enough, numbered COMPLETION_LOG.NNN.md files), so an
// active-only read scores every archived prompt as a missing entry. That is what
// minted thousands of false [high] completion_log_missing_entry flags.
//
// The archive dwarfs the active log (megabytes vs kilobytes) and this read runs
// at startup and on every 5-minute sweep for every project, so the merged text
// is memoized against the family's cheap stat signature (path:mtime:size for
// each file). A hit costs one stat per family file and zero byte reads.
/**
 * Merged active + archive + rotated completion-log text for accounting checks.
 * Use this — never `readCompletionLog(...).sources[0].active.content` — whenever
 * the question is whether a prompt number was ever recorded.
 * @param {string} logPath configured COMPLETION_LOG.md path
 * @returns {string}
 */
export function readCompletionLogAccountingContent(logPath) {
  const key = String(logPath || '');
  if (!key) return '';
  // Accounting is a cold/background path. Holding every project's full active,
  // archive, and rotated body traded a small read saving for hundreds of MB of
  // permanent heap. Read once for the caller and release with that call.
  const snapshot = readCompletionLog(key, { scope: 'family', includeRotated: true });
  return snapshot.content || '';
}

/** Drop memoized accounting text (all families, or just one log path). */
export function invalidateCompletionLogAccountingContent(logPath) {
  // Retained for callers; accounting bodies are no longer cached.
}

/**
 * Map a status string from a completion entry to a single-character icon.
 * @param {string} status
 * @returns {string}
 */
export function statusToIcon(status) {
  const s = String(status || '');
  if (s.includes('✅') || /shipped/i.test(s)) return '✅';
  if (s.includes('❌') || /failed/i.test(s)) return '❌';
  if (s.includes('⏭') || /skipped/i.test(s)) return '⏭';
  if (s.includes('⚠') || /partial|needs.?input/i.test(s)) return '⚠️';
  if (s.includes('🚫') || /cancelled/i.test(s)) return '🚫';
  if (s.includes('🔗') || /external/i.test(s)) return '🔗';
  return '❓';
}

/**
 * Map a single-character icon back to a status label compatible with the
 * existing parser output (so callers see the same shape for both formats).
 * @param {string} icon
 * @returns {string}
 */
export function iconToStatus(icon) {
  const s = String(icon || '');
  if (s.includes('✅')) return '✅ Shipped';
  if (s.includes('❌')) return '❌ Failed';
  if (s.includes('⏭')) return '⏭ Skipped';
  if (s.includes('⚠')) return '⚠️ Partial';
  if (s.includes('🚫')) return '🚫 Cancelled';
  return '❓ Unknown';
}

/**
 * Extract the metadata needed for an index row from a full ## PROMPT entry block.
 * @param {string} entry — full entry text (newline-separated)
 * @returns {{ number: string, description: string, status: string, commit: string, date: string } | null}
 */
/**
 * Clean a completion-log description so leading dash prefixes and known
 * mojibake variants do not leak into metadata or compact index rows.
 * @param {string|null|undefined} text
 * @returns {string}
 */
function stripLeadingDescriptionPrefix(text) {
  const value = String(text || '');
  if (!value) return value;
  if (/^\s*[\[\]#\u2705\u274c\u26a0\u23ed]/u.test(value)) return value;
  if (/^\s*\p{Sc}\d/u.test(value)) return value;
  const boundary = value.search(/[#\[]/u);
  if (boundary <= 0) return value;
  const lead = value.slice(0, boundary);
  if (!LEADING_DESCRIPTION_PREFIX_MARKER_RE.test(lead)) return value;
  return value.slice(boundary).replace(LEADING_DESCRIPTION_PREFIX_RE, '');
}

export function cleanDescription(text) {
  if (text == null) return '';
  let value = String(text).replace(/^\uFEFF/, '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!value) return '';
  let next = value;
  while (true) {
    const cleaned = stripLeadingDescriptionPrefix(next);
    if (cleaned === next) break;
    next = cleaned.trimStart();
    if (!next) return '';
  }
  return next;
}

export function extractEntryMetadata(entry) {
  if (!entry || typeof entry !== 'string') return null;
  const headM = entry.match(/^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)[^\S\r\n]*(?:[-\u2013\u2014:]|\u00e2\u20ac[\u0093-\u009d])?[^\S\r\n]*([^\n]*)/im);
  if (!headM) return null;
  const notesStart = entry.search(/^\*\*Notes:\*\*/im);
  const metadataPrefix = notesStart >= 0 ? entry.slice(0, notesStart) : entry;
  const statusM = entry.match(/\*\*Status:\*\*\s*([^\n]*)/i);
  const commitM = entry.match(/\*\*Commit:\*\*\s*([^\n]*)/i);
  const dateM   = entry.match(/\*\*Date:\*\*\s*([^\n]*)/i);
  const modelM  = entry.match(/\*\*Model:\*\*\s*([^\n]*)/i);
  const reportedModelM = entry.match(/\*\*Reported model:\*\*\s*([^\n]*)/i);
  const queueRowM = entry.match(/\*\*Queue Row ID:\*\*\s*q?(\d+)\b/i);
  const sourceNodeM = entry.match(/^\*\*Source Node:\*\*\s*([^\r\n]+)$/im);
  const provenanceM = entry.match(/^\*\*Provenance:\*\*\s*([^\r\n]+)$/im);
  const launchAttemptFields = Array.from(
    metadataPrefix.matchAll(/^\*\*Launch Attempt ID:\*\*\s*([^\r\n]*)$/gim),
  );
  const launchAttemptId = launchAttemptFields.length === 1
    ? String(launchAttemptFields[0][1] || '').trim() || null
    : null;
  const notesM  = entry.match(/\*\*Notes:\*\*\s*([\s\S]*?)(?:\n\s*---\s*(?:\n|$)|\n#{1,4}\s|\n<!-- ORBIT_EXTERNAL_CHANGES_START -->|$)/i);
  const routedModel = modelM ? modelM[1].trim() : '';
  const reportedModel = reportedModelM ? reportedModelM[1].trim() : '';
  return {
    number: headM[1].toLowerCase(),
    description: cleanDescription(headM[2]),
    status: statusM ? statusM[1].trim() : '',
    commit: commitM ? commitM[1].trim() : '',
    date:   dateM   ? dateM[1].trim()   : '',
    model:  reportedModel || routedModel,
    routedModel,
    reportedModel,
    queueRowId: queueRowM ? Number(queueRowM[1]) : null,
    sourceNode: sourceNodeM ? sourceNodeM[1].trim() : null,
    provenance: provenanceM ? provenanceM[1].trim() : null,
    launchAttemptId,
    launchAttemptIdFieldCount: launchAttemptFields.length,
    launchAttemptIdConflict: launchAttemptFields.length > 1,
    notes:  notesM  ? notesM[1].trim()   : '',
  };
}

function completionBlockIdentity(blockText) {
  const normalizedText = normalizeCompletionWriteText(String(blockText || '')).trim();
  const meta = extractEntryMetadata(normalizedText);
  if (!meta?.number) return {
    id: createHash('sha256').update(normalizedText).digest('hex').slice(0, 24),
    number: 'unknown',
    commit: 'unknown',
    meta: null,
  };
  const number = String(meta.number).trim().toLowerCase();
  const commit = String(meta.commit || '').trim().toLowerCase() || 'unknown';
  const identitySource = commit === 'unknown'
    ? `${number}\0${normalizedText}`
    : `${number}\0${commit}`;
  return {
    id: createHash('sha256').update(identitySource).digest('hex').slice(0, 24),
    number,
    commit,
    meta,
  };
}

export function completionBlocksWithIdentity(content) {
  recordCompletionParse({ caller: 'completion-block-identities', parser: 'block-identities',
    filesParsed: 1, bytesParsed: Buffer.byteLength(String(content || '')) });
  const source = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const headingRe = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)\b[^\n]*$/gim;
  const headings = Array.from(source.matchAll(headingRe));
  return headings.map((heading, index) => {
    const end = headings[index + 1]?.index ?? source.length;
    const blockText = source.slice(heading.index, end).replace(/^\n+|\n+$/g, '');
    return { blockText, ...completionBlockIdentity(blockText) };
  });
}

function reconciliationMarker(identity) {
  const prompt = String(identity.number || 'unknown').replace(/\s+/g, '_');
  const commit = String(identity.commit || 'unknown').replace(/\s+/g, '_');
  return `<!-- ${RECONCILED_COMPLETION_BLOCK_MARKER} id=${identity.id} prompt=#${prompt} commit=${commit} -->`;
}

export function extractReconciledCompletionBlockMarkers(content) {
  const markers = new Map();
  for (const match of String(content || '').matchAll(RECONCILED_COMPLETION_BLOCK_RE)) {
    const id = String(match[1]).toLowerCase();
    markers.set(id, reconciliationMarker({
      id,
      number: String(match[2]).toLowerCase(),
      commit: String(match[3]).toLowerCase(),
    }));
  }
  return [...markers.values()];
}

/**
 * Add the durable queue-row identity to one unambiguous full completion entry.
 * This is shared by the forward writer and the verdict-authority reconciler so
 * legacy prompt-number matches become exact queue-row matches on the next read.
 * Existing or ambiguous identities are never overwritten.
 *
 * @param {string} content
 * @param {string|number} promptIdentifier
 * @param {string|number} queueRowId
 * @returns {{ content: string, changed: boolean, found: boolean, conflict: boolean, existingQueueRowId?: number|null }}
 */
export function patchCompletionEntryQueueRowId(content, promptIdentifier, queueRowId) {
  const source = String(content ?? '');
  const promptLabel = String(promptIdentifier ?? '').replace(/^#/, '').trim().toLowerCase();
  const rawRowId = String(queueRowId ?? '').trim().replace(/^q/i, '');
  const rowId = /^\d+$/.test(rawRowId) ? Number(rawRowId) : null;
  if (!/^\d+(?:[a-z]+)?(?:~\d+)?$/i.test(promptLabel)
      || !Number.isSafeInteger(rowId) || rowId <= 0) {
    return { content: source, changed: false, found: false, conflict: false };
  }

  const headingRe = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)(?![a-z\d~])[^\n]*(?:\n|$)/gim;
  const headings = Array.from(source.matchAll(headingRe));
  const matches = headings.filter(match => String(match[1] || '').toLowerCase() === promptLabel);
  if (matches.length !== 1) {
    return {
      content: source,
      changed: false,
      found: matches.length > 0,
      conflict: matches.length > 1,
    };
  }

  const match = matches[0];
  const start = match.index;
  const nextHeading = headings.find(candidate => candidate.index > start);
  const externalDelimiterIndex = source.indexOf(EXTERNAL_DELIMITER, start);
  const endCandidates = [source.length];
  if (nextHeading) endCandidates.push(nextHeading.index);
  if (externalDelimiterIndex >= 0) endCandidates.push(externalDelimiterIndex);
  const end = Math.min(...endCandidates);
  const block = source.slice(start, end);
  const existing = block.match(/^\*\*Queue Row ID:\*\*\s*q?(\d+)\b/im);
  if (existing) {
    const existingQueueRowId = Number(existing[1]);
    return {
      content: source,
      changed: false,
      found: true,
      conflict: existingQueueRowId !== rowId,
      existingQueueRowId,
    };
  }

  const lineBreak = block.includes('\r\n') ? '\r\n' : '\n';
  const field = `**Queue Row ID:** q${rowId}`;
  let patchedBlock = block;
  const filesChangedRe = /(^\*\*Files changed:\*\*[^\r\n]*)/im;
  const beforeMetadataRe = /^(\*\*(?:Runner|Model|Notes):\*\*)/im;
  const headingLineRe = /^(#{1,4}\s*(?:PROMPT\s*)?#\d+(?:[a-z]+)?(?:~\d+)?[^\r\n]*)/im;
  if (filesChangedRe.test(patchedBlock)) {
    patchedBlock = patchedBlock.replace(filesChangedRe, `$1${lineBreak}${field}`);
  } else if (beforeMetadataRe.test(patchedBlock)) {
    patchedBlock = patchedBlock.replace(beforeMetadataRe, `${field}${lineBreak}$1`);
  } else if (headingLineRe.test(patchedBlock)) {
    patchedBlock = patchedBlock.replace(headingLineRe, `$1${lineBreak}${field}`);
  } else {
    return { content: source, changed: false, found: false, conflict: false };
  }

  return {
    content: source.slice(0, start) + patchedBlock + source.slice(end),
    changed: true,
    found: true,
    conflict: false,
    existingQueueRowId: null,
  };
}

/**
 * Format an index row for the compact log.
 * @param {{ number: string, description: string, status: string, commit: string, date: string }} meta
 * @returns {string} — single line including trailing newline
 */
export function formatIndexRow(meta) {
  const number = String(meta?.number || '').replace(/\|/g, '/').trim();
  const rawStatus = String(meta?.status || '');
  const icon   = statusToIcon(rawStatus)
    .replace(/\u00e2\u0153\u2026|\u00c3\u00a2\u00c5\u201c\u00e2\u20ac\u00a6/g, '\u2705')
    .replace(/\u00e2\u009d\u0152|\u00c3\u00a2\u00c2\u009d\u00c5\u2019/g, '\u274c')
    .replace(/\u00e2\u0161|\u00c3\u00a2\u00c5\u00a1/g, '\u26a0\ufe0f')
    .replace(/\u00e2\u009d\u201c/g, '\u2753');
  const status = /no commit expected/i.test(rawStatus)
    ? `${icon} Completed — no commit expected`
    : /superseded/i.test(rawStatus)
      ? `${icon} Superseded`
      : /external/i.test(rawStatus)
        ? `${icon} External completion`
        : icon;
  let desc     = cleanDescription(meta?.description).replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  if (desc.length > 200) desc = desc.slice(0, 197) + '...';
  let commit   = String(meta?.commit || '').replace(/\|/g, '/').trim();
  // Completion records are stable identities, not decorative links. Preserve a
  // full hash exactly; callers may still pass a legacy short hash when that is
  // the only evidence available.
  if (!commit) commit = 'none';
  let date     = String(meta?.date || '').replace(/\|/g, '/').trim();
  // Keep the FULL timestamp (date + time), not just YYYY-MM-DD. The dashboard
  // computes relative time ("16m ago") from this column; truncating to a bare date
  // made it parse as midnight, which by late evening reads as >24h ago — so some
  // rows showed "16m ago" and others fell back to a bare "Jun 1". Keeping the time
  // makes every entry format consistently. Bound only pathological values.
  if (date.length > 40) date = date.slice(0, 40);
  return `| #${number} | ${status} | ${desc} | ${commit} | ${date} |\n`;
}

export function normalizeCompletionStatusLabel(status) {
  const raw = String(status || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return '';
  if (lower === 'shipped' || lower.includes('✅') || /shipped/i.test(raw)) return '✅ Shipped';
  if (lower === 'partial' || lower.includes('⚠') || /partial|needs.?input/i.test(raw)) return '⚠️ Partial';
  if (lower === 'failed' || lower.includes('❌') || /failed/i.test(raw)) return '❌ Failed';
  if (lower === 'cancelled' || lower.includes('🚫') || /cancelled/i.test(raw)) return '🚫 Cancelled';
  return raw;
}

function completionEntryHeadingRegex(label) {
  const escaped = String(label || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^([#]{1,4}\\s*(?:PROMPT\\s*)?#${escaped}(?![a-z\\d~])\\s*(?:[-—–:]\\s*)?)([^\\r\\n]*)`, 'im');
}

function normalizeCompletionLogText(content, lineEnding = '\n') {
  const normalized = String(content || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+$/g, '\n');
  return lineEnding === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized;
}

function updateCompletionEntryBlock(block, updates = {}) {
  const lines = String(block || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (updates.newNumber !== undefined) {
    if (lines.length > 0) {
      lines[0] = String(lines[0]).replace(completionEntryHeadingRegex(updates.label || updates.number), (match, prefix, oldDescription) => {
        const desc = updates.description !== undefined ? cleanDescription(updates.description).replace(/\|/g, '/').replace(/\s+/g, ' ').trim() : oldDescription;
        const newPrefix = prefix.replace(new RegExp(`#${String(updates.label || updates.number).replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}(?![a-z\\d~])`, 'i'), `#${updates.newNumber}`);
        return `${newPrefix}${desc}`;
      });
    }
  } else if (updates.description !== undefined) {
    const description = cleanDescription(updates.description).replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
    if (lines.length > 0) {
      lines[0] = String(lines[0]).replace(completionEntryHeadingRegex(updates.number || updates.label), (match, prefix) => `${prefix}${description}`);
    }
  }
  if (updates.status !== undefined) {
    const status = normalizeCompletionStatusLabel(updates.status);
    const statusIdx = lines.findIndex(line => /^\*\*Status:\*\*/i.test(line));
    if (statusIdx >= 0) {
      lines[statusIdx] = `**Status:** ${status}`;
    }
  }
  if (updates.commit !== undefined) {
    const commit = String(updates.commit || '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
    const commitIdx = lines.findIndex(line => /^\*\*Commit:\*\*/i.test(line));
    if (commitIdx >= 0) {
      lines[commitIdx] = `**Commit:** ${commit}`;
    }
  }
  if (updates.filesChanged !== undefined) {
    const files = Array.isArray(updates.filesChanged) ? updates.filesChanged.join(', ') : 'none';
    const filesIdx = lines.findIndex(line => /^\*\*Files changed:\*\*/i.test(line));
    if (filesIdx >= 0) lines[filesIdx] = `**Files changed:** ${files || 'none'}`;
  }
  if (updates.notes !== undefined) {
    const notes = String(updates.notes || '');
    const marker = '**Notes:**';
    const notesIdx = lines.findIndex(line => /^\*\*Notes:\*\*/i.test(line));
    if (notesIdx >= 0) {
      const sepIdx = lines.slice(notesIdx + 1).findIndex(line => line.trim() === '---');
      if (sepIdx >= 0) {
        const tail = lines.slice(notesIdx + 1 + sepIdx);
        lines.splice(notesIdx, lines.length - notesIdx, `${marker} ${notes}`, ...tail);
      } else {
        lines.splice(notesIdx, lines.length - notesIdx, `${marker} ${notes}`);
      }
    }
  }
  return lines.join('\n');
}

function normalizeCompletionModelForComparison(value) {
  let normalized = String(value || '').trim().toLowerCase();
  normalized = normalized.replace(/^(?:google|openai)\//, '');
  normalized = normalized.replace(/(?:^|[\s\-_/()])(?:medium|high|low|default|preview)(?=$|[\s\-_/()])/g, ' ');
  return normalized.replace(/[\s\-()]/g, '');
}

function completionModelFields(block) {
  const lines = String(block || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const modelIdx = lines.findIndex(line => /^\*\*Model:\*\*/i.test(line));
  const reportedIdx = lines.findIndex(line => /^\*\*Reported model:\*\*/i.test(line));
  const modelValue = modelIdx >= 0 ? lines[modelIdx].replace(/^\*\*Model:\*\*\s*/i, '').trim() : null;
  const reportedValue = reportedIdx >= 0 ? lines[reportedIdx].replace(/^\*\*Reported model:\*\*\s*/i, '').trim() : null;
  return { lines, modelIdx, reportedIdx, modelValue, reportedValue };
}

export function patchCompletionEntryAuthoritativeModel(block, routedModel) {
  const routed = String(routedModel || '').trim();
  if (!routed) {
    return {
      block: String(block || ''),
      changed: false,
      reportedModelAdded: false,
      modelCorrected: false,
      oldModel: null,
      reportedModel: null,
      divergent: false,
    };
  }

  // Capture the agent-reported value before mutating **Model:**. On re-finalize
  // passes, the preserved field is the original agent report.
  const original = completionModelFields(block);
  const oldModel = original.modelValue || null;
  const reportedModel = original.reportedValue || oldModel;
  const hadReportedModel = original.reportedIdx >= 0;
  const routedNormalized = normalizeCompletionModelForComparison(routed);
  const reportedNormalized = reportedModel ? normalizeCompletionModelForComparison(reportedModel) : '';
  const divergent = !!reportedModel && reportedNormalized !== routedNormalized;

  const lines = [...original.lines];
  let changed = false;
  let modelCorrected = false;

  if (original.modelIdx >= 0) {
    const nextLine = `**Model:** ${routed}`;
    if (lines[original.modelIdx] !== nextLine) {
      lines[original.modelIdx] = nextLine;
      changed = true;
      modelCorrected = oldModel !== routed;
    }
  } else {
    const runnerIdx = lines.findIndex(line => /^\*\*Runner:\*\*/i.test(line));
    const filesIdx = lines.findIndex(line => /^\*\*Files changed:\*\*/i.test(line));
    const notesIdx = lines.findIndex(line => /^\*\*Notes:\*\*/i.test(line));
    const insertAt = runnerIdx >= 0 ? runnerIdx + 1 : filesIdx >= 0 ? filesIdx + 1 : notesIdx >= 0 ? notesIdx : lines.length;
    lines.splice(insertAt, 0, `**Model:** ${routed}`);
    changed = true;
  }

  let reportedModelAdded = false;
  if (divergent && !hadReportedModel) {
    const fieldsAfterModel = completionModelFields(lines.join('\n'));
    const insertAt = fieldsAfterModel.modelIdx >= 0 ? fieldsAfterModel.modelIdx + 1 : lines.length;
    lines.splice(insertAt, 0, `**Reported model:** ${reportedModel}`);
    changed = true;
    reportedModelAdded = true;
  }

  return {
    block: lines.join('\n'),
    changed,
    reportedModelAdded,
    modelCorrected,
    oldModel,
    reportedModel: reportedModel || null,
    divergent,
    routedModel: routed,
  };
}

export function patchCompletionLogAuthoritativeModel(content, label, routedModel) {
  const source = String(content || '');
  const lineEnding = source.includes('\r\n') ? '\r\n' : '\n';
  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const needle = String(label || '').trim().replace(/^#/, '').toLowerCase();
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingStartRe = new RegExp(`^#{1,4}\\s*(?:PROMPT\\s*)?#${escaped}(?![a-z\\d~])\\b`, 'i');
  const nextPromptHeadingRe = /^#{1,4}\s*(?:PROMPT\s*)?#\d+(?:[a-z]+)?(?:~\d+)?\b/i;
  const lines = normalized.split('\n');
  const out = [];
  let found = 0;
  let result = null;

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (headingStartRe.test(line)) {
      const start = i;
      i += 1;
      while (i < lines.length && !nextPromptHeadingRe.test(lines[i]) && lines[i].trim() !== EXTERNAL_DELIMITER) {
        i += 1;
      }
      const block = lines.slice(start, i).join('\n');
      result = patchCompletionEntryAuthoritativeModel(block, routedModel);
      found += 1;
      out.push(result.block);
      continue;
    }
    out.push(line);
    i += 1;
  }

  if (!found || !result || !result.changed) {
    return { content: source, changed: false, found, ...(result || {}) };
  }
  let next = out.join('\n');
  next = normalizeCompletionLogText(next, lineEnding);
  if (!next.endsWith(lineEnding)) next += lineEnding;
  return { ...result, content: next, changed: next !== source, found };
}

export function splitCompletionTableRow(line) {
  const text = String(line || '');
  if (!text.trim().startsWith('|')) return null;
  const cells = text.split('|').slice(1, -1).map(cell => cell.trim());
  if (cells.length < 5) return null;
  const number = cells[0].replace(/^#/, '').trim().toLowerCase();
  if (!/^\d+(?:[a-z]+)?(?:~\d+)?$/i.test(number)) return null;
  return {
    number,
    status: cells[1],
    description: cells[2],
    commit: cells[3],
    date: cells[4],
  };
}

function formatCompletionTableRow(meta) {
  return formatIndexRow(meta).trimEnd();
}

function mutateCompletionLogTableRows(content, label, { deleteEntry = false, updates = {} } = {}) {
  const source = String(content || '');
  const lineEnding = source.includes('\r\n') ? '\r\n' : '\n';
  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const needle = String(label || '').trim().replace(/^#/, '').toLowerCase();
  let found = 0;
  const out = [];

  for (const line of lines) {
    const meta = splitCompletionTableRow(line);
    if (meta && meta.number === needle) {
      found += 1;
      if (!deleteEntry) {
        out.push(formatCompletionTableRow({
          ...meta,
          number: updates.newNumber !== undefined ? updates.newNumber : meta.number,
          description: updates.description !== undefined ? updates.description : meta.description,
          status: updates.status !== undefined ? normalizeCompletionStatusLabel(updates.status) : meta.status,
          commit: updates.commit !== undefined ? updates.commit : meta.commit,
        }));
      }
      continue;
    }
    out.push(line);
  }

  if (!found) {
    return { content: source, changed: false, found: 0 };
  }
  let next = out.join('\n');
  next = normalizeCompletionLogText(next, lineEnding);
  if (!next.endsWith(lineEnding)) next += lineEnding;
  return { content: next, changed: next !== source, found };
}

export function mutateCompletionLogContent(content, label, { deleteEntry = false, updates = {}, compactIndex = false } = {}) {
  const source = String(content || '');
  const lineEnding = source.includes('\r\n') ? '\r\n' : '\n';
  let found = 0;
  let next = source;
  if (compactIndex) {
    return mutateCompletionLogTableRows(content, label, { deleteEntry, updates });
  } else {
    const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    const headingStartRe = new RegExp(`^#{1,4}\\s*(?:PROMPT\\s*)?#${String(label || '').replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}(?![a-z\\d~])\\b`, 'i');
    const nextPromptHeadingRe = /^#{1,4}\s*(?:PROMPT\s*)?#\d+(?:[a-z]+)?(?:~\d+)?\b/i;
    const out = [];
    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      if (headingStartRe.test(line)) {
        const start = i;
        i += 1;
        while (i < lines.length && !nextPromptHeadingRe.test(lines[i]) && lines[i].trim() !== EXTERNAL_DELIMITER) {
          i += 1;
        }
        const block = lines.slice(start, i).join('\n');
        found += 1;
        if (!deleteEntry) {
          out.push(updateCompletionEntryBlock(block, { ...updates, label }));
        }
        continue;
      }
      out.push(line);
      i += 1;
    }
    next = out.join('\n');
  }
  if (!found) {
    return { content: source, changed: false, found: 0 };
  }
  next = normalizeCompletionLogText(next, lineEnding);
  if (!next.endsWith(lineEnding)) next += lineEnding;
  return { content: next, changed: next !== source, found };
}

/**
 * Update a completion entry in COMPLETION_LOG.md and, when present, its archive counterpart.
 * Returns a summary describing which files were changed.
 *
 * @param {string} logPath
 * @param {string} label
 * @param {{ description?: string, status?: string, commit?: string, filesChanged?: string[], notes?: string }} updates
 */
function updateCompletionLogEntryUnlocked(logPath, label, updates = {}) {
  const mainPath = logPath;
  const archivePath = getCompletionArchivePath(logPath);
  let mainContent = '';
  let archiveContent = '';
  // Explicit single-family mutation: update only the supplied node's projection.
  const snapshot = readCompletionLog(mainPath, { scope: 'family', includeRotated: false });
  mainContent = snapshot.sources[0]?.active.content ?? '';
  if (!snapshot.sources[0]?.active.exists) throw new Error(`COMPLETION_LOG.md not found at ${mainPath}`);
  const compact = isCompactFormat(mainContent);
  archiveContent = snapshot.sources[0]?.archive.content ?? '';

  const normalizedUpdates = {
    ...updates,
    description: updates.description !== undefined ? cleanDescription(updates.description) : updates.description,
  };

  const nextMain = mutateCompletionLogContent(mainContent, label, { updates: normalizedUpdates, compactIndex: compact });
  const nextArchive = archiveContent ? mutateCompletionLogContent(archiveContent, label, { updates: normalizedUpdates }) : { content: archiveContent, changed: false, found: 0 };

  if (!nextMain.changed && !nextArchive.changed) {
    return { changed: false, foundInMain: nextMain.found > 0, foundInArchive: nextArchive.found > 0, compact };
  }

  if (nextMain.changed) {
    protectedWrite({
      path: mainPath,
      content: nextMain.content,
      classification: 'completion_log',
      override: { reason: `update completion entry #${label}` },
    });
  }
  if (nextArchive.changed) {
    protectedWrite({
      path: archivePath,
      content: nextArchive.content,
      classification: 'completion_log',
      override: { reason: `update archived completion entry #${label}` },
    });
  }

  return {
    changed: true,
    foundInMain: nextMain.found > 0,
    foundInArchive: nextArchive.found > 0,
    compact,
  };
}

export function updateCompletionLogEntry(logPath, label, updates = {}) {
  return withCompletionLogLock(logPath, () => updateCompletionLogEntryUnlocked(logPath, label, updates));
}

/**
 * Update an existing completion-log row and archive block in place from
 * completionVerdictForRow — the single outcome authority.
 *
 * Safe and idempotent:
 * - Replaces only the existing row for this prompt; never adds new rows or reorders.
 * - Leaves date, description, and position intact.
 * - Requires a verified commit from completionVerdictForRow before writing ✅.
 * - Never upgrades a failed, partial, cancelled, or superseded run.
 * - Returns { changed: false } if the recorded row already matches authority or cannot be resolved.
 *
 * @param {string} logPath - path to COMPLETION_LOG.md
 * @param {object} row - queue prompt row object
 * @returns {{ changed: boolean, foundInMain: boolean, foundInArchive: boolean, status?: string, commit?: string, reason?: string }}
 */
export function correctCompletionRowFromAuthority(logPath, row) {
  if (!logPath || !row || typeof row !== 'object') {
    return { changed: false, reason: 'missing_args' };
  }
  const promptNumber = row.prompt_number || row.promptNumber;
  if (!promptNumber || String(promptNumber).trim() === '') {
    return { changed: false, reason: 'missing_prompt_number' };
  }
  const label = String(promptNumber).trim().replace(/^#/, '');
  const outcome = completionVerdictForRow(row);
  if (!outcome || !outcome.verdict) {
    return { changed: false, reason: 'unresolvable_verdict' };
  }

  const verifiedCommit = completionLogCommitFromVerdict(outcome)
    || row.commit_verified_hash
    || row.commitVerifiedHash
    || null;

  let targetStatus;
  let targetCommit;

  if (outcome.verdict === 'shipped') {
    if (!verifiedCommit) {
      return { changed: false, reason: 'shipped_without_verified_commit' };
    }
    targetStatus = '✅ Shipped';
    targetCommit = verifiedCommit;
  } else if (outcome.verdict === 'partial') {
    targetStatus = '⚠️ Partial';
    targetCommit = verifiedCommit || 'none';
  } else if (outcome.verdict === 'failed') {
    targetStatus = '❌ Failed';
    targetCommit = verifiedCommit || 'none';
  } else if (outcome.verdict === 'cancelled') {
    targetStatus = '🚫 Cancelled';
    targetCommit = verifiedCommit || 'none';
  } else if (outcome.verdict === 'superseded') {
    targetStatus = '⚠️ Superseded';
    targetCommit = verifiedCommit || 'none';
  } else {
    return { changed: false, reason: `unsupported_verdict_${outcome.verdict}` };
  }

  const result = updateCompletionLogEntry(logPath, label, {
    status: targetStatus,
    commit: targetCommit,
  });

  return {
    ...result,
    status: targetStatus,
    commit: targetCommit,
  };
}


/**
 * Delete a completion entry from COMPLETION_LOG.md and, when present, its archive counterpart.
 *
 * @param {string} logPath
 * @param {string} label
 */
function deleteCompletionLogEntryUnlocked(logPath, label) {
  const mainPath = logPath;
  const archivePath = getCompletionArchivePath(logPath);
  let mainContent = '';
  let archiveContent = '';
  // Explicit single-family mutation: delete only from the supplied node's projection.
  const snapshot = readCompletionLog(mainPath, { scope: 'family', includeRotated: false });
  mainContent = snapshot.sources[0]?.active.content ?? '';
  if (!snapshot.sources[0]?.active.exists) throw new Error(`COMPLETION_LOG.md not found at ${mainPath}`);
  const compact = isCompactFormat(mainContent);
  archiveContent = snapshot.sources[0]?.archive.content ?? '';

  const nextMain = mutateCompletionLogContent(mainContent, label, { deleteEntry: true, compactIndex: compact });
  const nextArchive = archiveContent ? mutateCompletionLogContent(archiveContent, label, { deleteEntry: true }) : { content: archiveContent, changed: false, found: 0 };

  if (!nextMain.changed && !nextArchive.changed) {
    return { changed: false, foundInMain: nextMain.found > 0, foundInArchive: nextArchive.found > 0, compact };
  }

  if (nextMain.changed) {
    protectedWrite({
      path: mainPath,
      content: nextMain.content,
      classification: 'completion_log',
      preserveEntryHeaders: false,
      override: { reason: `delete completion entry #${label}` },
    });
  }
  if (nextArchive.changed) {
    protectedWrite({
      path: archivePath,
      content: nextArchive.content,
      classification: 'completion_log',
      preserveEntryHeaders: false,
      override: { reason: `delete archived completion entry #${label}` },
    });
  }

  return {
    changed: true,
    foundInMain: nextMain.found > 0,
    foundInArchive: nextArchive.found > 0,
    compact,
  };
}

export function deleteCompletionLogEntry(logPath, label) {
  return withCompletionLogLock(logPath, () => deleteCompletionLogEntryUnlocked(logPath, label));
}

/**
 * Insert an index row at the top of the compact log (newest first).
 * Falls through to writing the full header if the file is missing or malformed.
 * @param {string} indexPath
 * @param {string} row — formatted row (with trailing newline)
 */
function insertCompactIndexRow(indexPath, row) {
  const cleanRow = normalizeCompletionWriteText(row);
  protectedMutate(indexPath, (content) => {
    if (!content) return COMPACT_INDEX_HEADER + cleanRow;
    let lines = content.split('\n');
    // A prompt has at most ONE index row. If a row for this EXACT label already
    // exists (a re-finalization, or the parked safety-net racing the process-exit
    // finalizer), drop the stale row(s) before inserting the new one so the index
    // never accumulates duplicates like "#2890" appearing twice. Exact-label match:
    // "#289" must not strike "#2890", and "#2885" must not strike "#2885a".
    const _newLabel = cleanRow.match(/^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/i);
    if (_newLabel) {
      const _dupRe = new RegExp(`^\\|\\s*#${_newLabel[1]}\\s*\\|`, 'i');
      lines = lines.filter(line => !_dupRe.test(line));
    }
    // Find first existing pipe row — insert directly above it
    let insertAt = lines.findIndex(line => /^\|\s*#\d+/i.test(line));
    if (insertAt === -1) {
      // No rows yet — insert after the last header comment (consecutive HTML comments)
      let lastHeader = -1;
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t.startsWith('<!--') && t.endsWith('-->')) lastHeader = i;
        else if (t === '') continue;
        else break;
      }
      insertAt = lastHeader === -1 ? 0 : lastHeader + 1;
      // Skip a single blank line that typically separates header from rows
      if (lines[insertAt] !== undefined && lines[insertAt].trim() === '') insertAt += 1;
    }
    const newLines = [...lines.slice(0, insertAt), cleanRow.replace(/\n$/, ''), ...lines.slice(insertAt)];
    return newLines.join('\n');
  }, {
    classification: 'completion_log',
    override: { reason: 'insert compact index row at top (newest first)' },
  });
}

/**
 * Append a full ## PROMPT entry to COMPLETION_LOG.archive.md, keeping any
 * external delimiter section at the bottom.
 * @param {string} archivePath
 * @param {string} entry — full entry text
 */
function appendArchiveEntry(archivePath, entry) {
  const archiveEntry = normalizeCompletionWriteText(entry).replace(/^\n+/, '');
  const identity = completionBlockIdentity(archiveEntry);
  const result = protectedMutate(archivePath, (rawContent) => {
    // #3834 — normalize any pre-existing CRLF so the whole archive stays LF, not
    // just the newly appended entry.
    const content = rawContent ? rawContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : rawContent;
    if (identity.meta && completionBlocksWithIdentity(content).some(block => block.id === identity.id)) {
      return content;
    }
    if (!content) return archiveEntry;
    const firstEntryIdx = content.search(/^## PROMPT #/m);
    if (firstEntryIdx >= 0) {
      const before = content.slice(0, firstEntryIdx);
      const after = content.slice(firstEntryIdx);
      const separator = before && !before.endsWith('\n') ? '\n' : '';
      return before + separator + archiveEntry + (archiveEntry.endsWith('\n') ? '' : '\n') + after;
    }
    const delimIdx = content.indexOf(EXTERNAL_DELIMITER);
    if (delimIdx === -1) return `${content}${archiveEntry}`;
    const before = content.slice(0, delimIdx);
    const after  = content.slice(delimIdx);
    const separator = before.endsWith('\n') ? '' : '\n';
    return before + separator + archiveEntry + '\n' + after;
  }, {
    classification: 'completion_log',
    override: { reason: 'insert completion entry before external delimiter (archive)' },
  });
  return {
    changed: result?.unchanged !== true,
    identity,
  };
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

/**
 * Read the main section of COMPLETION_LOG.md (everything above the delimiter).
 * Returns empty string if file doesn't exist.
 * @param {string} logPath — absolute path to COMPLETION_LOG.md
 * @returns {string}
 */
export function readMainContent(logPath) {
  try {
    const snapshot = readCompletionLog(logPath);
    const contents = [];
    for (const source of snapshot.sources) {
      // Preserve the legacy contract per family: compact active files are only
      // indexes, so their archive supplies the full blocks. Non-compact active
      // files remain authoritative. Rotations extend either family with older
      // history without re-introducing compact index rows.
      const primary = isCompactFormat(source.active.content || '')
        ? source.archive.content
        : source.active.content;
      for (const content of [primary, ...source.rotated.map(file => file.content)]) {
        if (content == null) continue;
        const delimIdx = content.indexOf(EXTERNAL_DELIMITER);
        contents.push(delimIdx === -1 ? content : content.slice(0, delimIdx));
      }
    }
    return contents.join('\n');
  } catch {
    return '';
  }
}

/**
 * Read external section rows from COMPLETION_LOG.md.
 * Returns array of { commit, description, date, source }.
 * Returns [] if file doesn't exist or has no external section.
 * @param {string} logPath — absolute path to COMPLETION_LOG.md
 * @returns {Array<{commit: string, description: string, date: string, source: string}>}
 */
// HOTPATH-005 — cache external entries keyed on the mtime+size signature of
// the active log + archive. `/completions/:project` called this on every
// request; in compact mode that re-read the 3.0 MB archive unconditionally.
// A cache hit performs ZERO file reads (only cheap statSync); a miss occurs
// once per active-log / archive change.
const _externalEntriesCache = new Map(); // logPath -> { statSig, rows }

export function readExternalEntries(logPath) {
  let statSig = null;
  try {
    statSig = readCompletionLog(logPath, { includeContent: false }).signature;
    const cached = _externalEntriesCache.get(logPath);
    if (cached && cached.statSig === statSig) {
      return structuredClone(cached.rows);
    }
  } catch { /* stat failed — fall through to an uncached read */ }
  const store = (rows) => {
    if (statSig != null) _externalEntriesCache.set(logPath, { statSig, rows });
    return structuredClone(rows);
  };
  try {
    const rows = [];

    // Match table rows: | commit | description | date | source |
    // Commit is 7-40 hex chars. Skip header rows (containing "Commit" or "---").
    const tableRowRe = /^\|\s*([0-9a-f]{7,40})\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|/gm;
    for (const file of readCompletionLog(logPath).existingFiles) {
      const delimIdx = file.content.indexOf(EXTERNAL_DELIMITER);
      if (delimIdx === -1) continue;
      const section = file.content.slice(delimIdx + EXTERNAL_DELIMITER.length);
      let m;
      while ((m = tableRowRe.exec(section)) !== null) {
        rows.push({
          commit:      m[1].trim(),
          description: m[2].trim(),
          date:        m[3].trim(),
          source:      m[4].trim(),
        });
      }
    }
    return store(rows);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Cleanup helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Write helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Archival logic
// ---------------------------------------------------------------------------

/**
 * Returns all COMPLETION_LOG.NNN.md archive files in a project, sorted by number.
 * @param {string} projectPath
 * @returns {string[]} — filenames (not full paths)
 */
export function getArchiveFiles(projectPath) {
  return getArchiveFilesForLogPath(join(projectPath, 'COMPLETION_LOG.md'));
}

export function getArchiveFilesForLogPath(logPath, { fresh = false } = {}) {
  const projectPath = dirname(logPath);
  const stem = basename(logPath).replace(/\.md$/i, '');
  const cacheKey = `${projectPath}\0${stem}`;
  const now = Date.now();
  const cached = _archiveFilesCache.get(cacheKey);
  if (!fresh && cached && (now - cached.checkedAt) < COMPLETION_ARCHIVE_FILES_TTL_MS) {
    return cached.files.slice();
  }

  try {
    _archiveFilesReaddirCount++;
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const archiveRe = new RegExp(`^${escapedStem}\\.\\d{3}\\.md$`, 'i');
    const files = readdirSync(projectPath)
      .filter(f => archiveRe.test(f))
      .sort((a, b) => a.localeCompare(b));
    _archiveFilesCache.set(cacheKey, { checkedAt: now, files });
    return files.slice();
  } catch {
    _archiveFilesCache.set(cacheKey, { checkedAt: now, files: [] });
    return [];
  }
}

export function __resetArchiveFilesCacheForTest(projectPath) {
  if (projectPath) {
    for (const key of [..._archiveFilesCache.keys()]) {
      if (key === projectPath || key.startsWith(`${projectPath}\0`)) _archiveFilesCache.delete(key);
    }
  } else _archiveFilesCache.clear();
  _archiveFilesReaddirCount = 0;
}

export function __getArchiveFilesReaddirCountForTest() {
  return _archiveFilesReaddirCount;
}

/**
 * Check if COMPLETION_LOG.md exceeds threshold and move oldest entries to archive.
 * @param {string} projectPath
 * @param {number} threshold
 * @param {number} sliceSize
 */
function archiveCompletionLogIfNeededUnlocked(logPath, threshold = 1500, sliceSize = 500) {
  const projectPath = dirname(logPath);
  // Explicit single-family compaction: never compact sibling node projections.
  const snapshot = readCompletionLog(logPath, { scope: 'family', includeRotated: false });
  const fullContent = snapshot.sources[0]?.active.content;
  if (fullContent == null) return;

  // Compact format owns its own size story: the index file stays small (~one
  // line per entry) and full notes already live in COMPLETION_LOG.archive.md.
  // Skip the legacy slice-and-archive path so we don't churn either file.
  if (isCompactFormat(fullContent)) return;

  const delimIdx = fullContent.indexOf(EXTERNAL_DELIMITER);
  const mainContent = delimIdx === -1 ? fullContent : fullContent.slice(0, delimIdx);
  const externalContent = delimIdx === -1 ? '' : fullContent.slice(delimIdx);

  const lines = mainContent.split('\n');
  const entryIndices = [];
  const HEADING_RE = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)\s*[-—:]\s*(.*)/i;

  for (let i = 0; i < lines.length; i++) {
    if (HEADING_RE.test(lines[i])) {
      entryIndices.push(i);
    }
  }

  if (entryIndices.length < threshold) return;

  log(`[completion-log] ${basename(projectPath)}: log exceeds ${threshold} entries (${entryIndices.length}) — archiving ${sliceSize} oldest`);

  // Slicing: we move the OLDEST sliceSize entries.
  // In a standard log, these are the FIRST sliceSize entries found in the file.
  // Header is everything before entryIndices[0].
  const headerLines = lines.slice(0, entryIndices[0]);
  const archiveLines = lines.slice(entryIndices[0], entryIndices[sliceSize]);
  const remainingLines = lines.slice(entryIndices[sliceSize]);

  // Extract metadata for archive header
  let firstEntry = '?', lastEntry = '?';
  let firstDate = '?', lastDate = '?';

  const archivedContent = archiveLines.join('\n');
  const archivedEntryMatches = Array.from(archivedContent.matchAll(/^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)/gim));
  if (archivedEntryMatches.length > 0) {
    firstEntry = archivedEntryMatches[0][1];
    lastEntry  = archivedEntryMatches[archivedEntryMatches.length - 1][1];
  }

  const dateMatches = Array.from(archivedContent.matchAll(/\*\*Date:\*\*\s*(.*)/gi));
  if (dateMatches.length > 0) {
    firstDate = dateMatches[0][1].split('T')[0];
    lastDate  = dateMatches[dateMatches.length - 1][1].split('T')[0];
  }

  // Determine next archive number
  const existingArchives = getArchiveFilesForLogPath(logPath);
  let nextNum = 1;
  if (existingArchives.length > 0) {
    const lastArchive = existingArchives[existingArchives.length - 1];
    const match = lastArchive.match(/\.(\d{3})\./);
    if (match) nextNum = parseInt(match[1], 10) + 1;
  }
  const archiveStem = basename(logPath).replace(/\.md$/i, '');
  const archiveName = `${archiveStem}.${String(nextNum).padStart(3, '0')}.md`;
  const archivePath = join(projectPath, archiveName);

  const archiveHeader = [
    `# Completion Log Archive ${nextNum}`,
    `# Entries from #${firstEntry} to #${lastEntry}`,
    `# Date range: ${firstDate} to ${lastDate}`,
    `# Archived: ${new Date().toISOString()}`,
    '',
    ''
  ].join('\n');

  // The project lock is held by the public wrapper, so this numbered rotation
  // archive is created only after the active log was freshly read.
  protectedWrite({
    path: archivePath,
    content: (archiveHeader + archivedContent).replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
    classification: 'completion_log',
    preserveEntryHeaders: false,
    override: { reason: 'create numbered completion-log rotation archive' },
  });
  _archiveFilesCache.delete(`${projectPath}\0${archiveStem}`);

  // Protected rewrite for updated active log
  const newMainContent = headerLines.join('\n') + remainingLines.join('\n');
  protectedWrite({
    path: logPath,
    content: newMainContent + externalContent,
    classification: 'completion_log',
    allowedDroppedEntryKeys: archivedEntryMatches.map(match => match[1]),
    override: { reason: 'archive old completion entries while preserving external section' },
  });

  log(`[completion-log] ${basename(projectPath)}: created ${archiveName}, active log reduced to ${entryIndices.length - sliceSize} entries`);
}

export function archiveCompletionLogIfNeeded(projectPath, threshold = 1500, sliceSize = 500) {
  const logPath = join(projectPath, 'COMPLETION_LOG.md');
  return withCompletionLogLock(logPath, () =>
    archiveCompletionLogIfNeededUnlocked(logPath, threshold, sliceSize));
}

export function archiveCompletionLogFileIfNeeded(logPath, threshold = 1500, sliceSize = 500) {
  return withCompletionLogLock(logPath, () =>
    archiveCompletionLogIfNeededUnlocked(logPath, threshold, sliceSize));
}

// ---------------------------------------------------------------------------
// Entry validation
// ---------------------------------------------------------------------------

const VALID_STATUSES = new Set(['✅ Shipped', '⚠️ Partial', '❌ Failed', '⏭ Skipped', '🚫 Cancelled']);
const VALID_STATUS_NORMALIZED = new Set([
  ...[...VALID_STATUSES].map(status => normalizeStatusForValidation(status)),
  'canceled',
  'completed',
  'done',
  'success',
  'error',
  'needs input',
  'needs-input',
  'needs_input',
]);
export const DEFAULT_COMPLETION_NOTES_LIMIT = 8000;
export const COMPACT_COMPLETION_NOTES_LIMIT = 500;
export const STRUCTURED_COMPLETION_NOTES_LIMIT = 2000;
const COMPLETION_NOTES_FALLBACK = 'Run completed. See orbit.log for full output.';
const COMPLETION_NOTES_SESSION_LOG_RE = /\b(?:Run completed\.?\s*)?See\s+orbit\.log\b/i;
const RAW_OUTPUT_JSON_KEYS = new Set([
  'output',
  'raw_output',
  'aggregated_output',
  'stdout',
  'stderr',
  'trace',
  'stack',
]);

function normalizeStatusForValidation(status) {
  return String(status || '')
    .replace(/^[\u{1F300}-\u{1FFFF}\u{2600}-\u{27FF}✅❌⚠️⏭🚫\s]+/u, '')
    .trim()
    .toLowerCase();
}

function stripTerminalEscapes(value) {
  return String(value ?? '')
    .replace(/\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[PX^_][\s\S]*?\x1b\\)/g, '')
    .replace(/\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[PX^_][\s\S]*?\u001b\\)/g, '')
    .replace(/\\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][\s\S]*?(?:\\x07|\\x1b\\)|[PX^_][\s\S]*?\\x1b\\)/gi, '')
    .replace(/\\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][\s\S]*?(?:\\u0007|\\u001b\\)|[PX^_][\s\S]*?\\u001b\\)/gi, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function truncateCompletionReportField(value, maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT) {
  const text = String(value ?? '').trim();
  if (!Number.isFinite(maxLength) || maxLength <= 0 || text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function completionReportFallback(rawOutput, maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT) {
  return truncateCompletionReportField(
    '[Agent did not produce a structured completion report]',
    maxLength,
  );
}

function trimCompletionReportChrome(value) {
  const lines = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  while (lines.length) {
    const line = lines[lines.length - 1].trim();
    if (
      !line
      || /^\u203a\s+/.test(line)
      || /^\S+\s+(?:low|medium|high)\s+\u00b7\s*$/i.test(line)
      || /^\[[0-?]*[ -/]*[@-~]\s*$/.test(line)
    ) {
      lines.pop();
      continue;
    }
    break;
  }
  return lines.join('\n').trim();
}

const COMPLETION_REPORT_PTY_ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[DENOM78]/g;
const COMPLETION_REPORT_PTY_C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function isCompletionReportPtyChromeLine(line) {
  // Codex prefixes every PTY line with a clock.  Treat the remainder exactly
  // like a clean terminal line so a timestamped redraw is never retained as
  // report content.
  const text = String(line || '')
    .replace(/^(?:\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\](?:\s+\[[A-Za-z]+\])*\s*)+/, '')
    .trim();
  if (!text) return false;
  return (
    /^[•*.-]?\s*Running\s+\d+\s+PreToolUse\s+hooks?\b/i.test(text)
    || /^[•*.-]?\s*Starting\s+MCP\s+servers\b/i.test(text)
    || /\besc\s+to\s+interrupt\b/i.test(text)
    || /^[•*.-]?\s*Worked\s+for\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins|minutes)\b/i.test(text)
    || /^\u203a\s+/.test(text)
    || /^gpt-[\w.-]+(?:\s+[\w.-]+)*\s+\u00b7(?:\s+.*)?$/i.test(text)
    || /^\[[0-?]*[ -/]*[@-~]\s*$/.test(text)
  );
}

function filterCompletionReportPtyChrome(value) {
  return String(value || '')
    .replace(COMPLETION_REPORT_PTY_ANSI_RE, '')
    .replace(COMPLETION_REPORT_PTY_C0_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter(line => !isCompletionReportPtyChromeLine(line))
    .join('\n');
}

function editDistance(a, b) {
  const left = String(a || '').toUpperCase();
  const right = String(b || '').toUpperCase();
  const prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const curr = [i];
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1] + 1,
        prev[j] + 1,
        prev[j - 1] + cost,
      );
    }
    prev.splice(0, prev.length, ...curr);
  }
  return prev[right.length];
}

function normalizeCompletionReportKey(key) {
  const exact = String(key || '').trim().toUpperCase();
  if (['IMPLEMENTATION', 'MISSING_SCOPE', 'VERIFICATION_STATUS'].includes(exact)) return exact;
  const normalized = String(key || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  const aliases = {
    STATU: 'STATUS',
    STATE: 'STATUS',
    SUMARY: 'SUMMARY',
    SUMMRY: 'SUMMARY',
    FILE: 'FILES',
    FILEPATHS: 'FILES',
    COMMITHASH: 'COMMIT',
    COMIT: 'COMMIT',
    NOTE: 'NOTES',
    CAVEATS: 'NOTES',
    TOKEN: 'TOKENS',
    TOKS: 'TOKENS',
    TOKENCOUNT: 'TOKENS',
  };
  if (aliases[normalized]) return aliases[normalized];
  const allowed = ['STATUS', 'SUMMARY', 'FILES', 'COMMIT', 'TESTS', 'NOTES', 'IMPLEMENTATION', 'MISSING_SCOPE', 'VERIFICATION_STATUS', 'VERIFICATION', 'TOKENS'];
  if (allowed.includes(normalized)) return normalized;
  const nearest = allowed
    .map(candidate => ({ candidate, distance: editDistance(normalized, candidate) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return nearest && nearest.distance <= 2 ? nearest.candidate : null;
}

export function parseCompletionReportTokens(value) {
  const raw = String(value || '').trim();
  if (!raw || /unknown/i.test(raw)) {
    return { inputTokens: null, outputTokens: null };
  }
  const normalizeTokenNumber = (text) => {
    const cleaned = String(text || '').replace(/,/g, '').trim();
    if (!cleaned) return null;
    const multiplier = /k\b/i.test(cleaned) ? 1000 : /m\b/i.test(cleaned) ? 1000000 : 1;
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? Math.round(n * multiplier) : null;
  };
  const inputMatch = raw.match(/([\d,.]+)\s*([km])?\s*(?:in|input|prompt)\b/i);
  const outputMatch = raw.match(/([\d,.]+)\s*([km])?\s*(?:out|output|completion|candidate)\b/i);
  const numbers = Array.from(raw.matchAll(/([\d,.]+)\s*([km])?/gi)).map(match => normalizeTokenNumber(`${match[1]}${match[2] || ''}`));
  const inputTokens = inputMatch ? normalizeTokenNumber(`${inputMatch[1]}${inputMatch[2] || ''}`) : (numbers[0] ?? null);
  const outputTokens = outputMatch ? normalizeTokenNumber(`${outputMatch[1]}${outputMatch[2] || ''}`) : (numbers[1] ?? null);
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
  };
}

function extractCompletionReportBlock(rawOutput) {
  // Strip terminal control codes FIRST. TUI agents (antigravity, Codex, Gemini in
  // PTY mode) render the <completion_report> block wrapped in cursor/erase/color
  // codes ([K, [202C, SGR, OSC titles). Without stripping, the open/close tags are
  // fragmented and the block is never found — so the agent's real report is lost
  // and the entry falls back to "[Agent did not produce a structured completion
  // report]" even when the agent emitted a perfect report (Orbit #2908 on
  // antigravity). Non-TUI/headless output has no control codes, so this is a no-op
  // there. Every parseCompletionReport caller benefits, not just the PTY ones.
  const text = filterCompletionReportPtyChrome(rawOutput);
  const openTag = '<completion_report';
  const closeTag = '</completion_report>';
  const sliceBlock = (candidate) => {
    const filteredCandidate = filterCompletionReportPtyChrome(candidate);
    const lower = filteredCandidate.toLowerCase();
    let searchFrom = 0;
    let latestComplete = null;
    let latestPartial = null;
    while (searchFrom < lower.length) {
      const openIdx = lower.indexOf(openTag, searchFrom);
      if (openIdx === -1) break;
      const openEnd = filteredCandidate.indexOf('>', openIdx);
      if (openEnd === -1) {
        latestPartial = { found: true, partial: true, content: filteredCandidate.slice(openIdx + openTag.length) };
        break;
      }
      const closeIdx = lower.indexOf(closeTag, openEnd + 1);
      if (closeIdx === -1) {
        latestPartial = { found: true, partial: true, content: filteredCandidate.slice(openEnd + 1) };
        searchFrom = openEnd + 1;
        continue;
      }
      latestComplete = { found: true, partial: false, content: filteredCandidate.slice(openEnd + 1, closeIdx) };
      searchFrom = closeIdx + closeTag.length;
    }
    // The contract requires the agent to conclude with its report. PTY scrollback
    // can contain an earlier copy of the prompt's example template, so the last
    // complete block is the only one that can represent the final agent answer.
    return latestComplete || latestPartial;
  };

  const seen = new Set();
  const queue = [];
  const enqueue = (value) => {
    if (typeof value !== 'string' || !value || seen.has(value)) return;
    seen.add(value);
    queue.push(value);
  };
  const visit = (value) => {
    if (!value) return;
    if (typeof value === 'string') {
      enqueue(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value === 'object') {
      for (const nested of Object.values(value)) visit(nested);
    }
  };
  const tryParseJson = (candidate) => {
    const trimmed = String(candidate || '').trim();
    if (!trimmed) return null;
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  };

  // A candidate can only yield a report if the tag name appears in its raw
  // text: the tag is ASCII letters/underscore, which standard JSON encoders
  // never escape, so a nested occurrence is verbatim in the enclosing line.
  // Multi-MB PTY/JSONL transcripts without a report were costing ~900ms of
  // JSON.parse per settle (stall-trigger profile 2026-08-28) — skip them.
  const mayContainReport = /completion_report/i;
  if (!mayContainReport.test(text)) return { found: false, partial: false, content: '' };
  const directParsed = tryParseJson(text);
  if (directParsed) visit(directParsed);
  for (const line of text.split('\n')) {
    if (!mayContainReport.test(line)) continue;
    const parsed = tryParseJson(line);
    if (parsed) visit(parsed);
  }
  // JSONL output may contain the prompt payload before the assistant response.
  // Search newest nested strings first so an echoed template cannot outrank the
  // later report emitted by the agent.
  for (let i = queue.length - 1; i >= 0; i--) {
    const candidate = queue[i];
    const nested = sliceBlock(candidate);
    if (nested) return nested;
  }
  const direct = sliceBlock(text);
  if (direct) return direct;
  return { found: false, partial: false, content: '' };
}

function completionParseLogSignature({ block, usedFuzzyKey, missingKeys, templateLeak }) {
  const missing = missingKeys.length > 0 ? missingKeys.join(',') : 'none';
  const leak = templateLeak.templateLeak ? templateLeak.reasons.join('|') : 'none';
  return `malformed_tag=${block.partial};fuzzy_key=${usedFuzzyKey};missing=${missing};template_leak=${leak}`;
}

function emitPartialCompletionParseLog(message) {
  try {
    _partialParseLogSink(message);
  } catch {
    /* logging is best-effort only */
  }
}

function logPartialCompletionParse({ block, usedFuzzyKey, missingKeys, templateLeak }) {
  const now = _partialParseLogNow();
  const signature = completionParseLogSignature({ block, usedFuzzyKey, missingKeys, templateLeak });
  const state = _partialParseLogState.get(signature);
  if (!state || now - state.windowStart >= PARTIAL_PARSE_LOG_WINDOW_MS) {
    if (state && state.suppressedCount > 0) {
      emitPartialCompletionParseLog(`[completion-log] suppressed ${state.suppressedCount} similar partial-parse logs for signature=${signature}`);
    }
    _partialParseLogState.set(signature, { windowStart: now, suppressedCount: 0 });
    emitPartialCompletionParseLog(`[completion-log] partial completion_report parse: malformed_tag=${block.partial} fuzzy_key=${usedFuzzyKey} missing=${missingKeys.join(',') || 'none'} template_leak=${templateLeak.templateLeak ? templateLeak.reasons.join('|') : 'none'}`);
    return;
  }
  state.suppressedCount += 1;
}

export function parseCompletionReport(rawOutput, { notesLimit = STRUCTURED_COMPLETION_NOTES_LIMIT } = {}) {
  const block = extractCompletionReportBlock(rawOutput);
  if (!block.found) {
    return {
      found: false,
      partial: false,
      report: {},
      notes: completionReportFallback(rawOutput, notesLimit),
      tokens: { inputTokens: null, outputTokens: null },
    };
  }

  const report = {};
  // Unrecognized `KEY:` lines are kept apart from the canonical report: they are
  // this parser's evidence that an agent invented a field, never a value any
  // consumer may read as one of the eight canonical keys (#7576).
  const unknownFields = {};
  let currentKey = null;
  let currentUnknownKey = null;
  let usedFuzzyKey = false;
  const parseKeys = new Set(['STATUS', 'SUMMARY', 'FILES', 'COMMIT', 'TESTS', 'NOTES', 'IMPLEMENTATION', 'MISSING_SCOPE', 'VERIFICATION_STATUS', 'VERIFICATION', 'TOKENS']);
  const requiredKeys = new Set(REQUIRED_REPORT_KEYS);
  // Re-insert newlines before any canonical label squished against the preceding
  // token by PTY cursor-positioning escapes (e.g. "ShippedSUMMARY:" or
  // "Shipped SUMMARY:" both become "Shipped\nSUMMARY:"). The lookbehind
  // (?<=\S) ensures line-start labels (preceded by \n, a \s char) are left
  // untouched — when \s* matches the existing \n the replacement is identical
  // to the original, making this a no-op on already-clean Codex/headless output.
  // Applied to block.content only (never raw scrollback).
  const _unsquished = block.content.replace(/(?<=\S)\s*(?<![A-Z_])(STATUS|SUMMARY|FILES|COMMIT|TESTS|NOTES|IMPLEMENTATION|MISSING_SCOPE|VERIFICATION_STATUS|VERIFICATION|TOKENS):/g, '\n$1:');
  const _normalized = _unsquished.replace(/^(?:\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\](?:\s+\[[A-Za-z]+\])*\s*)+/gm, '');
  const verificationLines = new Set();
  for (const rawLine of _normalized.split('\n')) {
    const line = rawLine.trimEnd();
    const match = line.match(/^\s*([A-Za-z_ -]{3,24})\s*:\s*(.*)$/);
    if (match) {
      const key = normalizeCompletionReportKey(match[1]);
      if (key) {
        if (!parseKeys.has(String(match[1]).trim().toUpperCase())) usedFuzzyKey = true;
        currentKey = key;
        currentUnknownKey = null;
        report[key] = report[key] ? `${report[key]}\n${match[2].trim()}` : match[2].trim();
        continue;
      }
      // #7576 (q12209) — an unrecognized `KEY:` line is its own field. It used
      // to fall through to the continuation branch below and glue onto the
      // PREVIOUS key's value: `COMMIT: 1bd9a6e0a...` became
      // "1bd9a6e0a...\nLIMITATIONS: None" and the raw commit stopped being a
      // hash. The label keeps its own spelling here; it is never mapped to a
      // required key (LIMITATIONS is not NOTES) and never makes a report
      // partial by existing.
      const label = String(match[1]).trim().toUpperCase();
      currentKey = null;
      currentUnknownKey = label;
      unknownFields[label] = unknownFields[label]
        ? `${unknownFields[label]}\n${match[2].trim()}`
        : match[2].trim();
      continue;
    }
    if (currentUnknownKey) {
      // Continuation lines belong to the unrecognized field that opened them,
      // never to the last canonical key.
      const continuation = line.trim();
      if (!continuation) continue;
      unknownFields[currentUnknownKey] = `${unknownFields[currentUnknownKey]}\n${continuation}`.trim();
      continue;
    }
    if (currentKey && line.trim()) {
      // A terminal redraw can append an exact copy of a checklist fragment to
      // the same rendered report.  Keep the first evidence line; it is enough
      // to answer the declared item and avoids fabricating duplicate outcomes.
      if (currentKey === 'VERIFICATION') {
        const signature = line.trim().replace(/\s+/g, ' ');
        if (verificationLines.has(signature)) continue;
        verificationLines.add(signature);
      }
      report[currentKey] = `${report[currentKey]}\n${line.trim()}`.trim();
    }
  }

  for (const key of parseKeys) {
    if (report[key]) report[key] = trimCompletionReportChrome(report[key]);
  }

  const missingKeys = [...requiredKeys].filter(key => !report[key]);
  const dimensionError = completionDimensionReportError(report);
  if (dimensionError) missingKeys.push(dimensionError);
  const templateDetection = detectCompletionReportTemplateResidue(block.content, report);
  const templateLeak = { templateLeak: templateDetection.templateResidue, reasons: templateDetection.reasons };
  const partial = block.partial || usedFuzzyKey || missingKeys.length > 0 || templateLeak.templateLeak;
  if (partial) {
    logPartialCompletionParse({ block, usedFuzzyKey, missingKeys, templateLeak });
  }

  if (templateLeak.templateLeak) {
    return {
      found: true,
      partial: true,
      trusted: false,
      templateLeak: true,
      templateLeakReasons: templateLeak.reasons,
      report: {},
      rawReport: report,
      unknownFields,
      missingKeys,
      notes: completionReportFallback(rawOutput, notesLimit),
      tokens: parseCompletionReportTokens(report.TOKENS),
    };
  }

  const notesSource = report.NOTES || report.SUMMARY || completionReportFallback(rawOutput, notesLimit);
  return {
    found: true,
    partial,
    trusted: true,
    templateLeak: false,
    report,
    // Additive evidence for the printed-report rejection reason (#7576): which
    // required keys the report never carried, and which invented labels it did.
    unknownFields,
    missingKeys,
    notes: truncateCompletionReportField(notesSource, notesLimit),
    tokens: parseCompletionReportTokens(report.TOKENS),
  };
}

export function __resetCompletionReportParseLogThrottleForTests() {
  _partialParseLogState.clear();
  _partialParseLogSink = log;
  _partialParseLogNow = () => Date.now();
}

export function __setCompletionReportParseLogSinkForTests(nextSink) {
  _partialParseLogSink = typeof nextSink === 'function' ? nextSink : log;
}

export function __setCompletionReportParseNowForTests(nextNow) {
  _partialParseLogNow = typeof nextNow === 'function' ? nextNow : () => Date.now();
}

export function completionReportSummaryOrNotes(parsedReport, { maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT } = {}) {
  if (!parsedReport?.found) return null;
  const summary = String(parsedReport?.report?.SUMMARY || '').trim();
  const notes = String(parsedReport?.notes || '').trim();
  const selected = summary || notes;
  return selected ? truncateCompletionReportField(selected, maxLength) : null;
}

function codexTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.output_text === 'string') return part.output_text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function extractCodexAssistantText(value) {
  if (!value || typeof value !== 'object') return '';
  const type = String(value.type || '').toLowerCase();
  const role = String(value.role || '').toLowerCase();
  if (role === 'assistant' || type === 'agent_message' || type === 'assistant_message' || type === 'message') {
    const parts = [
      typeof value.text === 'string' ? value.text : '',
      typeof value.message === 'string' ? value.message : '',
      codexTextFromContent(value.content),
    ].filter(Boolean);
    return parts.join('\n').trim();
  }
  return '';
}

function normalizeCodexChangedFile(file, cwd = process.cwd(), { validateExists = false, allowMissing = false } = {}) {
  const cleaned = String(file || '')
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/')
    .trim();
  if (!cleaned || cleaned === '/dev/null' || cleaned.includes('\0')) return null;
  if (/^(?:[A-Za-z]:|\/)/.test(cleaned)) return null;
  if (cleaned.split('/').some(part => part === '..')) return null;
  if (validateExists && !allowMissing && !existsSync(join(cwd, cleaned))) return null;
  return cleaned;
}

function extractCodexPatchFiles(patchText, { cwd = process.cwd() } = {}) {
  const files = new Set();
  const add = (file, options = {}) => {
    const normalized = normalizeCodexChangedFile(file, cwd, options);
    if (normalized) files.add(normalized);
  };
  for (const rawLine of String(patchText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    const line = rawLine.trimEnd();
    let match = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (match) {
      add(match[1], { validateExists: true });
      continue;
    }
    match = line.match(/^\*\*\*\s+(?:Update|Add)\s+File:\s+(.+)$/);
    if (match) {
      add(match[1], { validateExists: true });
      continue;
    }
    match = line.match(/^\*\*\*\s+(?:Delete)\s+File:\s+(.+)$/);
    if (match) {
      add(match[1], { allowMissing: true });
      continue;
    }
    match = line.match(/^\*\*\*\s+Move to:\s+(.+)$/);
    if (match) {
      add(match[1], { validateExists: true });
    }
  }
  return [...files];
}

function isSuccessfulCodexToolOutput(output) {
  return /\b(?:success|done|applied|updated|created|deleted|moved)\b/i.test(String(output || ''))
    && !/\b(?:failed|error|exception|invalid patch|not applied)\b/i.test(String(output || ''));
}

function codexApplyPatchCall(value) {
  if (!value || typeof value !== 'object') return null;
  const name = String(value.name || value.tool_name || value.function?.name || '').toLowerCase();
  const type = String(value.type || '').toLowerCase();
  const isPatch = name === 'apply_patch' || type === 'apply_patch' || String(value.command || '').toLowerCase() === 'apply_patch';
  if (!isPatch) return null;
  const args = value.arguments ?? value.args ?? value.input ?? value.patch ?? value.function?.arguments;
  const patchText = typeof args === 'string'
    ? args
    : typeof args?.patch === 'string'
      ? args.patch
      : typeof args?.input === 'string'
        ? args.input
        : '';
  if (!patchText) return null;
  return {
    callId: String(value.call_id || value.callId || value.id || '').trim(),
    patchText,
  };
}

function codexToolOutput(value) {
  if (!value || typeof value !== 'object') return null;
  const type = String(value.type || '').toLowerCase();
  if (!/(?:tool|function).*output|tool_result|command_result/.test(type) && value.output === undefined && value.result === undefined) return null;
  return {
    callId: String(value.call_id || value.callId || value.id || '').trim(),
    output: typeof value.output === 'string'
      ? value.output
      : typeof value.result === 'string'
        ? value.result
        : typeof value.content === 'string'
          ? value.content
          : '',
  };
}

function visitCodexJson(value, visitor) {
  if (!value || typeof value !== 'object') return;
  visitor(value);
  if (Array.isArray(value)) {
    for (const item of value) visitCodexJson(item, visitor);
    return;
  }
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object') visitCodexJson(nested, visitor);
  }
}

function isUsefulExtractedCodexNotes(text, { maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT } = {}) {
  const value = String(text || '').trim();
  return value.length >= 20
    && value !== COMPLETION_NOTES_FALLBACK
    && !COMPLETION_NOTES_SESSION_LOG_RE.test(value)
    && isCleanBoundedSummary(value, { maxLength });
}

function stripCompletionReportTags(text) {
  return String(text || '')
    .replace(/<\/?completion_report>/gi, '')
    .trim();
}

function extractCodexCommitLine(text, { maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT } = {}) {
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const commitLine = lines
    .map(line => line.trim())
    .find(line => /^(?:feat|fix|chore|refactor)(?:\([^)]+\))?!?:\s+\S/i.test(line));
  const cleaned = cleanSummaryCandidate(commitLine || '', { maxLength });
  return isUsefulExtractedCodexNotes(cleaned, { maxLength }) ? cleaned : null;
}

function extractCodexSummarySection(text, { maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT } = {}) {
  const lines = stripCompletionReportTags(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\s*Summary\s*:\s*(.*)$/i);
    if (!match) continue;
    const section = [match[1].trim()];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next) break;
      if (/^[A-Za-z_ -]{3,24}\s*:\s*/.test(next)) break;
      section.push(next);
    }
    const cleaned = cleanSummaryCandidate(section.join('\n'), { maxLength });
    if (isUsefulExtractedCodexNotes(cleaned, { maxLength })) return cleaned;
  }
  return null;
}

function extractCodexReasoningSnippet(text, { maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT } = {}) {
  const withoutReport = stripCompletionReportTags(text)
    .replace(/^\s*(?:STATUS|FILES|COMMIT|NOTES)\s*:.*$/gim, '')
    .replace(/^\s*SUMMARY\s*:\s*/gim, '')
    .trim();
  const cleaned = cleanSummaryCandidate(withoutReport, { maxLength });
  if (!isUsefulExtractedCodexNotes(cleaned, { maxLength })) return null;
  return cleaned.length > maxLength
    ? `${cleaned.slice(0, Math.max(0, maxLength - 12)).trimEnd()} [truncated]`
    : cleaned;
}

function extractStructuredCodexNotes(text, { maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT } = {}) {
  return extractCodexCommitLine(text, { maxLength })
    || extractCodexSummarySection(text, { maxLength })
    || extractCodexReasoningSnippet(text, { maxLength });
}

export function extractCodexSummary(rawOutput, { maxLength = STRUCTURED_COMPLETION_NOTES_LIMIT, cwd = process.cwd() } = {}) {
  const assistantMessages = [];
  const changedFiles = new Set();
  const pendingPatches = new Map();

  try {
    const lines = String(rawOutput || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      visitCodexJson(parsed, (node) => {
        const text = extractCodexAssistantText(node);
        if (text) assistantMessages.push(text);

        const patchCall = codexApplyPatchCall(node);
        if (patchCall) {
          const files = extractCodexPatchFiles(patchCall.patchText, { cwd });
          if (files.length) {
            if (patchCall.callId) pendingPatches.set(patchCall.callId, files);
            const output = node.output ?? node.result ?? node.content;
            if (isSuccessfulCodexToolOutput(output)) {
              for (const file of files) changedFiles.add(file);
            }
          }
        }

        const toolOutput = codexToolOutput(node);
        if (toolOutput?.callId && pendingPatches.has(toolOutput.callId) && isSuccessfulCodexToolOutput(toolOutput.output)) {
          for (const file of pendingPatches.get(toolOutput.callId)) changedFiles.add(file);
        }
      });
    }
  } catch {
    return null;
  }

  let summary = null;
  for (let i = assistantMessages.length - 1; i >= 0 && !summary; i--) {
    const candidate = extractStructuredCodexNotes(assistantMessages[i], { maxLength });
    if (candidate && !_looksLikeExecutionNarration(candidate)) {
      summary = candidate;
    }
  }
  if (!summary && assistantMessages.length > 0) {
    for (let i = assistantMessages.length - 1; i >= 0; i--) {
      const msg = assistantMessages[i];
      const cleaned = cleanSummaryCandidate(msg, { maxLength });
      if (cleaned && cleaned.length >= 80
        && !shouldUseMetadataFallbackForRawJson(msg, cleaned)
        && !_looksLikeExecutionNarration(cleaned)) {
        summary = cleaned;
        break;
      }
    }
  }
  if (!summary) return null;
  if (changedFiles.size && !/files changed\s*:/i.test(summary)) {
    summary = `${summary}\nFiles changed: ${[...changedFiles].slice(0, 5).join(', ')}.`;
  }
  if (maxLength && summary.length > maxLength) {
    summary = `${summary.slice(0, Math.max(0, maxLength - 12)).trimEnd()} [truncated]`;
  }
  return summary;
}

function looksLikeRawJsonEvent(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  if (/"(?:type|aggregated_output)"\s*:/.test(trimmed)) return true;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && (
      typeof parsed.type === 'string'
      || Object.prototype.hasOwnProperty.call(parsed, 'aggregated_output')
      || parsed.item
      || parsed.event
      || parsed.delta
      || parsed.session_id
      || parsed.thread_id
    );
  } catch {
    return /"(?:type|aggregated_output)"\s*:|"item"\s*:|"delta"\s*:|"session_id"\s*:|"thread_id"\s*:/.test(trimmed);
  }
}

function sanitizeJsonValueForNotes(value) {
  if (Array.isArray(value)) {
    return value.slice(0, 10).map(item => sanitizeJsonValueForNotes(item));
  }
  if (value && typeof value === 'object') {
    const next = {};
    for (const [key, nested] of Object.entries(value)) {
      if (RAW_OUTPUT_JSON_KEYS.has(key)) continue;
      next[key] = sanitizeJsonValueForNotes(nested);
    }
    return next;
  }
  if (typeof value === 'string' && value.length > 240) {
    return `${value.slice(0, 237)}...`;
  }
  return value;
}

function _looksLikeExecutionNarration(text) {
  const narrationPhrases = [
    "i'm re-running", "i'll re-run", "i'll now", "next i'll", "let me try",
    "i'm running", "i'll run", "powershell rejected", "syntax error",
    "i need to", "i will now", "retrying", "re-running the",
    "so i'm", "so i'll", "let me ", "i can see", "i notice",
  ];
  const lower = String(text || '').toLowerCase();
  return narrationPhrases.some(p => lower.includes(p));
}

function shortReasonFromText(text, fallback = 'unknown reason') {
  const cleaned = stripTerminalEscapes(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => !/^hint:/i.test(line))
    .filter(line => !/^git push --set-upstream\b/i.test(line))
    .filter(line => !/^To have this happen automatically/i.test(line))
    .filter(line => !/^See 'git help/i.test(line))
    .join(' ');
  const hookMatch = cleaned.match(/failing required checks?:\s*(.+?)(?=\s+\[[^\]]+\]|$)/i);
  if (hookMatch) return `pre-push hook refused the push; failing checks: ${hookMatch[1].trim()}`.slice(0, 160).trim();
  const match = cleaned.match(/fatal:\s*([^.!?]+[.!?]?)/i)
    || cleaned.match(/error:\s*([^.!?]+[.!?]?)/i)
    || cleaned.match(/failed\s*:?\s*([^.!?]+[.!?]?)/i);
  const reason = (match ? match[1] : cleaned).replace(/\s+/g, ' ').trim();
  return (reason || fallback).slice(0, 160).trim();
}

function summarizeRemovedNoise(flags, fallback = 'Runner output contained raw logs; details kept in run log.') {
  const parts = [];
  if (flags.jsonl) parts.push('JSON event stream');
  if (flags.ansi) parts.push('terminal control sequences');
  if (flags.gitAdvice) parts.push('Git advice block');
  if (flags.stackTrace) parts.push('stack trace');
  if (flags.commandDump) parts.push('command output dump');
  if (flags.windowsPath) parts.push('Windows path fragments');
  if (flags.powerShell) parts.push('PowerShell command text');
  if (!parts.length) return fallback;
  return `Removed raw ${parts.join(', ')} from completion notes; details remain in the run log.`;
}

const ORBIT_HANDOFF_RE = /<!--\s*ORBIT_HANDOFF_BEGIN v1\s*-->([\s\S]*?)<!--\s*ORBIT_HANDOFF_END v1\s*-->/i;

function stripSanitizerNoiseSummary(text) {
  return String(text || '')
    .split('\n')
    .filter(line => !/^Removed raw .* from completion notes; details remain in the run log\.$/i.test(line.trim()))
    .join('\n')
    .trim();
}

function looksLikeTranscriptNoise(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return false;
  return /\\+"|\\{3,}"|"\s*,\s*,\s*$/.test(trimmed)
    || /(?:git|node|pwsh|powershell)(?:\.exe)?\s+(?:status|log|push|add|commit|--check|-Command)\b/i.test(trimmed)
    || /\b(?:aggregated_output|exit_code|codex_core::tools::router|Fortress runner|memtrace install|MEMTRACE_PRE(?:COMMIT|PUSH)|System\.TimeZoneInfo)\b/i.test(trimmed)
    || /^\[memtrace\]\s+Update available\b/i.test(trimmed)
    || /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+ERROR\b/i.test(trimmed)
    || /^\s*(?:Exit code|Wall time|Output):/i.test(trimmed)
    || /^\s*(?:fatal|hint|error):\s+/i.test(trimmed)
    || /^\s*['"`;,]*\}\}?\s*['"`;,]*$/.test(trimmed);
}

function cleanSummaryCandidate(text, { maxLength = DEFAULT_COMPLETION_NOTES_LIMIT } = {}) {
  const sanitized = stripSanitizerNoiseSummary(sanitizeCompletionNotes(text, { maxLength }));
  const lines = sanitized
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => !looksLikeTranscriptNoise(line));
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractOrbitHandoffNotes(text, { maxLength = DEFAULT_COMPLETION_NOTES_LIMIT } = {}) {
  const match = String(text || '').match(ORBIT_HANDOFF_RE);
  if (!match) return null;
  const cleaned = cleanSummaryCandidate(match[1], { maxLength });
  return cleaned && cleaned.length >= 20 ? cleaned : null;
}

function isCleanBoundedSummary(text, { maxLength = DEFAULT_COMPLETION_NOTES_LIMIT } = {}) {
  const value = String(text || '').trim();
  if (!value || value.length > maxLength) return false;
  if (value === COMPLETION_NOTES_FALLBACK) return false;
  if (ORBIT_HANDOFF_RE.test(value)) return true;
  const lines = value.split('\n').filter(line => line.trim());
  if (lines.length > 18) return false;
  if (lines.some(looksLikeTranscriptNoise)) return false;
  return !/(?:aggregated_output|exit_code|codex_core::tools::router|Fortress runner|MEMTRACE_PRE(?:COMMIT|PUSH)|System\.TimeZoneInfo)/i.test(value);
}

function looksLikeUsefulCompletionSummary(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  return /(^|\n)\s*[-*]\s+\S/.test(value)
    || /\b(?:files changed|verification|verified|status|commit|shipped|fixed|added|updated|removed|implemented|passed)\b/i.test(value);
}

function shouldUseMetadataFallbackForRawJson(sessionResult, cleanedSummary) {
  if (cleanedSummary !== COMPLETION_NOTES_FALLBACK) return false;
  const lines = String(sessionResult || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every(line => line.startsWith('{'));
}

function formatMetadataList(label, value) {
  const normalized = Array.isArray(value)
    ? value.map(item => String(item || '').trim()).filter(Boolean)
    : String(value || '')
      .split(/[,;\n]/)
      .map(item => item.trim())
      .filter(Boolean);
  if (!normalized.length || normalized.join(' ') === '(unknown)') return null;
  const joined = normalized.slice(0, 5).join(', ');
  return `${label}: ${joined}${normalized.length > 5 ? ', ...' : ''}.`;
}

export function buildCompletionNotes({
  sessionResult,
  status,
  filesChanged,
  verification,
  commitHash,
  limitations,
  runner,
  maxLength = DEFAULT_COMPLETION_NOTES_LIMIT,
} = {}) {
  const isCodexRunner = String(runner || '').toLowerCase() === 'codex';
  if (isCodexRunner) {
    const codexSummary = extractCodexSummary(sessionResult, {
      maxLength: Math.min(maxLength || STRUCTURED_COMPLETION_NOTES_LIMIT, STRUCTURED_COMPLETION_NOTES_LIMIT),
    });
    if (codexSummary) return codexSummary;
  }

  const completionReport = parseCompletionReport(sessionResult, {
    notesLimit: Math.min(maxLength || STRUCTURED_COMPLETION_NOTES_LIMIT, STRUCTURED_COMPLETION_NOTES_LIMIT),
  });
  if (completionReport.found) return completionReportSummaryOrNotes(completionReport, { maxLength });

  const handoffNotes = extractOrbitHandoffNotes(sessionResult, { maxLength });
  if (handoffNotes) return handoffNotes;

  const cleanedSummary = cleanSummaryCandidate(sessionResult, { maxLength });
  if (
    isCleanBoundedSummary(cleanedSummary, { maxLength })
    && (isCodexRunner ? cleanedSummary.length > 0 : cleanedSummary.length >= 20 && looksLikeUsefulCompletionSummary(cleanedSummary))
  ) {
    return cleanedSummary;
  }

  if (!isCodexRunner && String(sessionResult || '').trim() && !shouldUseMetadataFallbackForRawJson(sessionResult, cleanedSummary)) {
    return completionReport.notes;
  }

  const parts = [];
  const statusText = String(status || '').trim();
  if (statusText) parts.push(`Status: ${statusText}.`);
  const filesLine = formatMetadataList('Files changed', filesChanged);
  if (filesLine) parts.push(filesLine);
  const verificationLine = formatMetadataList('Verification', verification);
  if (verificationLine) parts.push(verificationLine);
  if (commitHash && commitHash !== 'no commit detected') parts.push(`Commit: ${String(commitHash).trim()}.`);
  const limitationLine = formatMetadataList('Limitations', limitations);
  if (limitationLine) parts.push(limitationLine);

  const fallback = parts.join(' ') || completionReport.notes || COMPLETION_NOTES_FALLBACK;
  return fallback.length > maxLength
    ? `${fallback.slice(0, Math.max(0, maxLength - 12)).trimEnd()} [truncated]`
    : fallback;
}

export function summarizePushStatus({ status, branch, stderr, reason, commitCreated = true } = {}) {
  const branchName = String(branch || '').trim();
  const branchSuffix = branchName ? `/${branchName}` : '';
  const safeReason = (value) => shortReasonFromText(
    String(value || '')
      .replace(/(https?:\/\/)([^@\s/]+)@/gi, '$1[redacted]@')
      .replace(/(?:x-access-token|oauth2|token):[^@\s]+@/gi, '[redacted]@')
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]?|sk-[A-Za-z0-9])[A-Za-z0-9_=-]{12,}\b/g, '[redacted]'),
    'unknown push failure',
  );
  if (status === 'pushed') return `Pushed current branch to origin${branchSuffix}`;
  if (status === 'already_up_to_date') return `Already up to date with origin${branchSuffix}; nothing to push`;
  if (status === 'missing_origin') return 'Committed locally; push skipped because origin is missing';
  if (status === 'failed') {
    const cause = safeReason(stderr || reason);
    const stateContext = stderr && reason ? ` (publish state: ${safeReason(reason)})` : '';
    return `Committed locally; push failed: ${cause}${stateContext}`;
  }
  if (status === 'no_commit' || commitCreated === false) return `No commit created: ${shortReasonFromText(reason || stderr, 'no changes detected')}`;
  return null;
}

export function sanitizeCompletionNotes(notes, { maxLength = DEFAULT_COMPLETION_NOTES_LIMIT } = {}) {
  // Strip compact-log index rows (e.g. `| #1782 | ✅ | desc | abc1234 | 2026-05-08 |`)
  // that can leak into notes when an agent reads COMPLETION_LOG.md as part of
  // verification output. Only lines that start with `|\s*#<digits>` are stripped,
  // so a stray `|` mid-line in legitimate prose is preserved.
  if (typeof notes === 'string') {
    notes = notes
      .replace(/^\|\s*#\d+(?:[a-z]+)?(?:~\d+)?\s*\|[^\n]*$/gim, '')
      .replace(/\n{3,}/g, '\n\n');
  }
  const before = String(notes ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let text = stripTerminalEscapes(notes).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const flags = {
    ansi: text !== before,
    jsonl: false,
    gitAdvice: false,
    stackTrace: false,
    commandDump: false,
    windowsPath: false,
    powerShell: false,
  };

  const stripInline = (pattern, flag) => {
    const next = text.replace(pattern, '');
    if (next !== text) {
      flags[flag] = true;
      text = next;
    }
  };

  stripInline(/warning:\s+in the working copy of '[^'\n]*',\s+LF will be replaced by CRLF[^\n]*/gi, 'gitAdvice');
  stripInline(/[^'\n]*',\s+LF will be replaced by CRLF[^\n]*/gi, 'gitAdvice');
  stripInline(/◆\s*CPU\s+\d+\s+cores[^\n]*/gi, 'commandDump');
  stripInline(/^SUCCESS:\s+The process with PID \d+ \(child process of PID \d+\) has been terminated\.\s*$/gmi, 'commandDump');
  stripInline(/\b[A-Za-z]:(?:\\+|\/)Sivants Projects(?:\\+|\/)[^`"'|<>\n\r]*/gi, 'windowsPath');
  stripInline(/\b[A-Za-z]:(?:\\+|\/)[^`"'|<>\n\r]*(?:\\+|\/)[^`"'|<>\n\r]*(?:\\+|\/)[^`"'|<>\n\r]*/g, 'windowsPath');
  stripInline(/\\+"'/g, 'powerShell');
  stripInline(/\\{3,}"/g, 'powerShell');
  stripInline(/(?:"|\\")aggregated_output(?:"|\\")\s*:\s*(?:"(?:\\.|[^"\\])*"|null)\s*,\s*(?:"|\\")exit_code(?:"|\\")\s*:\s*(?:null|-?\d+)/gi, 'jsonl');
  stripInline(/(?:"|\\")exit_code(?:"|\\")\s*:\s*(?:null|-?\d+)\s*,\s*(?:"|\\")status(?:"|\\")\s*:\s*(?:"|\\")(?:completed|in_progress|failed|running)(?:"|\\")\s*\}\}/gi, 'jsonl');
  stripInline(/(?:"|\\")status(?:"|\\")\s*:\s*(?:"|\\")(?:completed|in_progress)(?:"|\\")\s*\}\}/gi, 'jsonl');
  text = text.replace(/\n{3,}/g, '\n\n');

  const out = [];
  let skipStack = false;
  let skippedStack = false;
  let stackSummary = '';
  let sawGitFatal = '';

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (!trimmed) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      skipStack = false;
      continue;
    }

    if (looksLikeRawJsonEvent(trimmed) || /^{\s*"(?:type|aggregated_output)"\s*:/.test(trimmed) || /^\{"(?:type|aggregated_output)":/.test(trimmed)) {
      flags.jsonl = true;
      continue;
    }
    if (/\\*"(?:aggregated_output|exit_code)\\*"\s*:/.test(trimmed)
      || /\\*"status\\*"\s*:\s*\\*"(?:completed|in_progress)\\*"/.test(trimmed)) {
      flags.jsonl = true;
      continue;
    }
    if (/LF will be replaced by CRLF/i.test(trimmed)) {
      flags.gitAdvice = true;
      continue;
    }
    if (/^["',\s]*\}\}\s*$/.test(trimmed) || /\}\}\s*$/.test(trimmed)) {
      flags.jsonl = true;
      continue;
    }
    if (/\b(?:System\.TimeZoneInfo|MEMTRACE_PRECOMMIT)\b/.test(trimmed)) {
      flags.powerShell = true;
      continue;
    }
    if (/\b[A-Za-z]:(?:\\+|\/)Sivants Projects(?:\\+|\/)/i.test(trimmed)) {
      flags.windowsPath = true;
      continue;
    }

    if (/^fatal:\s*The current branch .* has no upstream branch/i.test(trimmed)) {
      flags.gitAdvice = true;
      sawGitFatal = 'push failed: current branch has no upstream branch';
      continue;
    }
    if (/^(?:fatal|hint|error):\s+/i.test(trimmed)) {
      flags.gitAdvice = true;
      continue;
    }
    if (/^(?:hint:\s*)?git push --set-upstream\b/i.test(trimmed)
      || /^To have this happen automatically/i.test(trimmed)
      || /^To push the current branch/i.test(trimmed)
      || /^To have this happen automatically fo$/i.test(trimmed)
      || /^use$/i.test(trimmed)
      || /^See 'git help config'/i.test(trimmed)) {
      flags.gitAdvice = true;
      continue;
    }

    if (/^(?:Exit code|Wall time|Output):/i.test(trimmed)
      || /^[-\w.\/\\ ]+:\s+line\s+\d+/i.test(trimmed)
      || /^\s*(?:at\s+[\w.$<>\[\]]+\s*\(|at\s+file:|at\s+node:)/i.test(trimmed)
      || /^(?:stdout|stderr)\s*[:=]/i.test(trimmed)) {
      flags.commandDump = true;
      continue;
    }
    if (/^-Command\b/i.test(trimmed) || /\bInvoke-WebRequest\b/i.test(trimmed)) {
      flags.powerShell = true;
      continue;
    }

    if (/^(?:Traceback \(most recent call last\):|UnhandledPromiseRejection|Error:\s+.*|Exception in thread)/.test(trimmed)) {
      flags.stackTrace = true;
      skipStack = true;
      skippedStack = true;
      if (!/^Traceback/i.test(trimmed)) stackSummary = trimmed;
      continue;
    }
    if (skipStack && (/^\s+at\s+/.test(line) || /^\s*File ".*", line \d+/.test(line) || /^\s*\^+\s*$/.test(line) || /(?:Error|Exception):/i.test(trimmed))) {
      flags.stackTrace = true;
      skippedStack = true;
      if (/(?:Error|Exception):/i.test(trimmed)) stackSummary = trimmed;
      continue;
    }
    skipStack = false;

    const withoutWindowsPaths = line
      .replace(/\b[A-Za-z]:(?:\\+|\/)Sivants Projects(?:\\+|\/)[^`"'|<>\n\r]*/gi, '')
      .replace(/\b[A-Za-z]:(?:\\+|\/)[^`"'|<>\n\r]*(?:(?:\\+|\/)[^`"'|<>\n\r]*){2,}/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (withoutWindowsPaths !== line.trim()) flags.windowsPath = true;
    if (withoutWindowsPaths) out.push(withoutWindowsPaths);
  }

  let cleaned = out.join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+$/gm, '')
    .trim();

  if (!cleaned || cleaned.length < 20) cleaned = COMPLETION_NOTES_FALLBACK;
  const hasFallbackNotes = cleaned === COMPLETION_NOTES_FALLBACK;
  const noiseSummary = summarizeRemovedNoise(flags, '');
  if (!hasFallbackNotes && sawGitFatal && !/push failed|no upstream/i.test(cleaned)) {
    cleaned = cleaned ? `${cleaned}\n${sawGitFatal}.` : `${sawGitFatal}.`;
  }
  if (!hasFallbackNotes && skippedStack && !/stack trace/i.test(cleaned)) {
    const summary = stackSummary
      ? `Stack trace omitted from completion notes; summary: ${stackSummary}`
      : 'Stack trace omitted from completion notes; see run log.';
    cleaned = cleaned ? `${cleaned}\n${summary}` : summary;
  }
  if (!hasFallbackNotes && noiseSummary && !cleaned.includes(noiseSummary)) {
    cleaned = cleaned ? `${cleaned}\n${noiseSummary}` : noiseSummary;
  }

  if (maxLength && cleaned.length > maxLength) {
    cleaned = `${cleaned.slice(0, Math.max(0, maxLength - 12)).trimEnd()} [truncated]`;
  }
  return cleaned;
}

/**
 * Validate a completion log entry object before writing.
 * Throws with a descriptive message if any required field is missing or invalid.
 * Returns true if valid.
 *
 * @param {{ number: string, description: string, status: string, commit: string, date: string, notes: string }} entry
 * @returns {true}
 * @throws {Error}
 */
export function validateCompletionEntry({ number, description, status, commit, date, notes } = {}) {
  const reject = (reason) => {
    const msg = `[COMPLETION_LOG] Invalid entry for #${number ?? '?'}: ${reason} — entry rejected`;
    log(msg);
    throw new Error(msg);
  };

  // number: suffixes are identity-bearing (for example 4630f and 4841~1).
  if (number == null || number === '') reject('missing "number" field');
  if (!/^\d+(?:[a-zA-Z]+)?(?:~\d+)?$/.test(String(number))) reject(`"number" has an invalid prompt identifier — got "${number}"`);

  // description: non-empty string
  if (!description || typeof description !== 'string' || description.trim() === '') reject('missing or empty "description" field');

  // status: validate loosely and warn only; a status typo must not block log writes.
  const normalizedStatus = normalizeStatusForValidation(status);
  if (!status || !VALID_STATUS_NORMALIZED.has(normalizedStatus)) {
    log(`[COMPLETION_LOG] Warning: unexpected status "${status}" for #${number} — writing anyway`);
  }

  // commit: non-empty (use "none" if no commit, never empty)
  if (commit == null || String(commit).trim() === '') reject('"commit" must be non-empty (use "none" if no commit)');

  // date: valid ISO 8601
  if (!date || typeof date !== 'string' || isNaN(Date.parse(date))) reject(`"date" must be a valid ISO 8601 date string — got "${date}"`);

  // notes: key must be present (can be empty string)
  if (notes === undefined) reject('"notes" key must be present (can be empty string)');

  return true;
}

/**
 * Self-heal a hybrid compact log: any full ## PROMPT blocks that leaked into the
 * compact index are moved to the archive (their notes preserved) and replaced with
 * one-line index rows, so a single leaked block can't permanently flip the file to
 * full-append mode. Returns the cleaned index content.
 * @param {string} logPath
 * @param {string} content — current (hybrid) index-file content
 * @returns {string}
 */
function _compareCompletionNumbers(a, b) {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (na !== nb) return na - nb;
  const sa = String(a).replace(/^\d+/, ''), sb = String(b).replace(/^\d+/, '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function recordSelfHealTelemetry(logPath, telemetry, logger) {
  const key = process.platform === 'win32' ? String(logPath).toLowerCase() : String(logPath);
  const previous = _selfHealConvergenceState.get(key) || { consecutiveChangesWithoutNewEntries: 0, alarmed: false };
  let consecutiveChangesWithoutNewEntries = 0;
  if (telemetry.changeCount > 0 && telemetry.newEntries === 0) {
    consecutiveChangesWithoutNewEntries = previous.consecutiveChangesWithoutNewEntries + 1;
  }
  const alarm = consecutiveChangesWithoutNewEntries >= SELF_HEAL_CONVERGENCE_ALARM_THRESHOLD;
  _selfHealConvergenceState.set(key, {
    consecutiveChangesWithoutNewEntries,
    alarmed: alarm || previous.alarmed,
  });
  const result = {
    ...telemetry,
    consecutiveChangesWithoutNewEntries,
    alarm,
  };
  logger(`[completion-log] self-heal pass path=${logPath} before=${result.beforeLeakedBlocks} after=${result.afterLeakedBlocks} changes=${result.changeCount} new=${result.newEntries} reconciled=${result.reconciledEntries} consecutive_without_new=${consecutiveChangesWithoutNewEntries}`);
  if (alarm && !previous.alarmed) {
    logger(`ORBIT_COMPLETION_LOG_SELF_HEAL_NON_CONVERGENT path=${logPath} consecutive=${consecutiveChangesWithoutNewEntries} threshold=${SELF_HEAL_CONVERGENCE_ALARM_THRESHOLD}`);
  }
  return result;
}

// Rebuild a degraded compact index. Robust against ANY corruption shape — full
// ## PROMPT blocks prepended ABOVE the sentinel, a buried sentinel, hybrid mixes —
// because it classifies every line (heading / compact row / reconciliation marker /
// sentinel / body) instead of slicing heading-to-heading. A durable prompt+commit
// block id is retained in the compact index and corroborated by the archive, so a
// source writer that reintroduces an already-adopted block cannot archive it again.
export function healHybridCompactIndex(logPath, content, {
  logger = log,
  onTelemetry = null,
} = {}) {
  const archivePath = getCompletionArchivePath(logPath);
  const normalizedContent = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalizedContent.split('\n');
  const projectMarkers = Array.from(new Set(
    normalizedContent.match(/<!--\s*project:\s*[^>]+-->/gi) || [],
  ));
  const headingRe = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)\b/i;
  const rowRe = /^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/i;
  const isSentinelLine = (line) =>
    line.includes('Orbit Compact Log') || line.includes('Full notes: COMPLETION_LOG.archive') ||
    line.includes('Format: | #N') || line.trim() === EXTERNAL_DELIMITER;

  const blocks = [];           // { number, text } — leaked full entries
  const rowByNum = new Map();  // number -> existing compact row line
  const markerById = new Map(
    extractReconciledCompletionBlockMarkers(content).map(marker => {
      const id = marker.match(/\bid=([a-f0-9]{24})\b/i)?.[1]?.toLowerCase();
      return [id, marker];
    }).filter(([id]) => id),
  );
  let cur = null;
  const flush = () => { if (cur) { blocks.push(cur); cur = null; } };

  for (const line of lines) {
    const hm = line.match(headingRe);
    if (hm) { flush(); cur = { number: hm[1].toLowerCase(), text: [line] }; continue; }
    const rm = line.match(rowRe);
    if (rm) { flush(); if (!rowByNum.has(rm[1].toLowerCase())) rowByNum.set(rm[1].toLowerCase(), line.trim()); continue; }
    if (isSentinelLine(line)) { flush(); continue; }
    if (cur) cur.text.push(line); // body of the current full block; stray lines outside a block are dropped
  }
  flush();

  if (!blocks.length) {
    const telemetry = recordSelfHealTelemetry(logPath, {
      beforeLeakedBlocks: 0,
      afterLeakedBlocks: 0,
      changeCount: 0,
      newEntries: 0,
      reconciledEntries: 0,
      archiveChanges: 0,
      mainChanges: 0,
    }, logger);
    onTelemetry?.(telemetry);
    return content; // already clean compact — fixpoint
  }

  const rowMeta = new Map(rowByNum);
  // Explicit single-family self-heal: inspect only the configured shared archive.
  const archiveContent = readCompletionLog(logPath, { scope: 'family', includeRotated: false })
    .sources[0]?.archive.content || '';
  const archiveIds = new Set(completionBlocksWithIdentity(archiveContent).map(block => block.id));
  const knownIds = new Set([...markerById.keys(), ...archiveIds]);
  let newEntries = 0;
  let reconciledEntries = 0;
  let archiveChanges = 0;
  for (const b of blocks) {
    const blockText = b.text.join('\n').replace(/\n\s*---\s*$/, '').trim();
    const identity = completionBlockIdentity(blockText);
    if (knownIds.has(identity.id)) {
      reconciledEntries += 1;
    } else {
      const archiveResult = appendArchiveEntry(
        archivePath,
        blockText.endsWith('\n') ? blockText : `${blockText}\n`,
      );
      if (archiveResult.changed) archiveChanges += 1;
      newEntries += 1;
      knownIds.add(identity.id);
    }
    markerById.set(identity.id, reconciliationMarker(identity));
    const meta = identity.meta;
    if (meta) {
      if (meta.notes !== undefined) meta.notes = sanitizeCompletionNotes(meta.notes, { maxLength: COMPACT_COMPLETION_NOTES_LIMIT });
      rowMeta.set(b.number, formatIndexRow(meta).replace(/\n$/, '')); // a block's own row wins over any stale row
    }
  }

  const ordered = [...rowMeta.keys()].sort((a, b) => _compareCompletionNumbers(b, a)); // newest first
  const markerLines = [...markerById.values()].sort();
  const cleaned = (projectMarkers.length ? `${projectMarkers.join('\n')}\n` : '')
    + compactIndexHeaderFor(logPath)
    + (markerLines.length ? `${markerLines.join('\n')}\n` : '')
    + ordered.map(n => rowMeta.get(n)).join('\n')
    + '\n';
  const mainWrite = protectedWrite({
    path: logPath,
    content: cleaned,
    classification: 'completion_log',
    allowedDroppedEntryKeys: blocks.map(block => block.number),
    override: { reason: `self-heal: rebuilt degraded compact index (${blocks.length} leaked block(s) -> archive)` },
  });
  const mainChanges = mainWrite?.unchanged === true ? 0 : 1;
  const telemetry = recordSelfHealTelemetry(logPath, {
    beforeLeakedBlocks: blocks.length,
    afterLeakedBlocks: 0,
    changeCount: mainChanges + archiveChanges,
    newEntries,
    reconciledEntries,
    archiveChanges,
    mainChanges,
  }, logger);
  onTelemetry?.(telemetry);
  logger(`[completion-log] self-healed: rebuilt compact index, adopted ${newEntries} new and removed ${reconciledEntries} already-reconciled full block(s) at ${logPath}`);
  return cleaned;
}

/**
 * Append a main log entry to COMPLETION_LOG.md.
 * If the external section already exists, inserts the entry BEFORE the delimiter
 * so external entries always remain at the bottom.
 * If the file doesn't exist, falls back to protectedAppend (creates the file).
 * @param {string} logPath — absolute path to COMPLETION_LOG.md
 * @param {string} entry   — complete entry string (should end with \n)
 */
function appendMainEntryUnlocked(logPath, entry, authority = {}) {
  let healTelemetry = null;
  const cleanEntry = normalizeCompletionWriteText(enforceCompletionLogWriteStatus(entry, authority));
  // Explicit single-family append: the shared writer inspects only its paired family.
  let content = readCompletionLog(logPath, { scope: 'family', includeRotated: false })
    .sources[0]?.active.content;
  if (content == null) {
    // File doesn't exist — create it via append (legacy format)
    protectedAppend({ path: logPath, content: cleanEntry, classification: 'completion_log' });
    invalidateCompletionEntriesCacheAfterWrite(logPath);
    return { healTelemetry, created: true };
  }

  // A compact sentinel at the very top is authoritative: this file is meant to be
  // a one-line index. Previously, a single full **Notes:** block leaking into the
  // index flipped it to permanent full-append mode and it never recovered. Instead,
  // self-heal — sweep any leaked full blocks into the archive (notes preserved) and
  // restore the compact index — then write this entry as a compact row.
  // A compact sentinel ANYWHERE in the file means this log is meant to be a
  // one-line index. Old code only checked line 1, so once full blocks were
  // prepended ABOVE the sentinel the file degraded to full-append forever.
  const sentinelAnywhere = content.includes('Orbit Compact Log');
  const hasFullNotesBlocks = /^\*\*Notes:\*\*/m.test(String(content || '').replace(/^\uFEFF/, ''));

  if (sentinelAnywhere) {
    // Degraded (sentinel buried under prepended full blocks, or leaked **Notes:**
    // blocks) -> rebuild the index cleanly before appending, so it recovers
    // instead of staying full-append.
    if (!hasCompactSentinelAtTop(content) || hasFullNotesBlocks) {
      content = healHybridCompactIndex(logPath, content, {
        onTelemetry: telemetry => {
          healTelemetry = telemetry;
          authority?.onHealTelemetry?.(telemetry);
        },
      });
    }
    const archivePath = getCompletionArchivePath(logPath);
    appendArchiveEntry(archivePath, cleanEntry);
    const meta = extractEntryMetadata(cleanEntry);
    if (meta) {
      const compactMeta = Object.create(Object.getPrototypeOf(meta));
      for (const key of Reflect.ownKeys(meta)) {
        const descriptor = Object.getOwnPropertyDescriptor(meta, key);
        if (descriptor) Object.defineProperty(compactMeta, key, descriptor);
      }
      if (compactMeta.notes !== undefined) {
        compactMeta.notes = sanitizeCompletionNotes(compactMeta.notes, { maxLength: COMPACT_COMPLETION_NOTES_LIMIT });
      }
      insertCompactIndexRow(logPath, formatIndexRow(compactMeta));
    } else {
      const looksLikeFullMarkdown = /^\s*#{1,4}\s*(?:PROMPT\s*)?#/im.test(String(entry || ''));
      const reason = looksLikeFullMarkdown ? 'full Markdown block could not be indexed' : 'non-indexable compact-mode entry';
      log(`[completion-log] Compact-mode assertion: ${reason} at ${logPath}; active log not modified`);
    }
    invalidateCompletionEntriesCacheAfterWrite(logPath);
    return { healTelemetry, compact: true };
  }

  const delimIdx = content.indexOf(EXTERNAL_DELIMITER);
  if (delimIdx === -1) {
    // No external section — normal append to end of file
    protectedMutate(logPath, (current) => `${current}${cleanEntry}`, {
      classification: 'completion_log',
      operation: 'append',
    });
  } else {
    // Insert before the delimiter, ensuring a blank line separator
    protectedMutate(logPath, (current) => {
      const currentDelimIdx = current.indexOf(EXTERNAL_DELIMITER);
      if (currentDelimIdx === -1) return `${current}${cleanEntry}`;
      const before = current.slice(0, currentDelimIdx);
      const after  = current.slice(currentDelimIdx);
      // Ensure entry is followed by a newline before the delimiter
      const separator = before.endsWith('\n') ? '' : '\n';
      return before + separator + cleanEntry + '\n' + after;
    }, {
      classification: 'completion_log',
      override: { reason: 'insert completion entry before external changes delimiter' },
    });
  }
  invalidateCompletionEntriesCacheAfterWrite(logPath);
  return { healTelemetry, compact: false };
}

export function appendMainEntry(logPath, entry, authority = {}) {
  return withCompletionLogLock(logPath, () => appendMainEntryUnlocked(logPath, entry, authority));
}

// Late re-attribution: fill in a prompt's commit AFTER the entry was written, for
// the case where the agent's commit landed just after the finalizer ran (so the
// entry recorded "none"/"pending" for a prompt that actually shipped). These ONLY
// patch when the current commit is empty/none/pending — they must NEVER overwrite
// a real commit. Pure string transforms; return null when there's nothing to patch.
const _REATTR_EMPTY = new Set(['', 'none', 'pending', 'n/a', '-', 'tbd', '(none)', '(pending)']);

export function patchIndexRowCommit(content, label, hash) {
  if (!hash) return null;
  const esc = String(label).replace(/^#/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // | #N | status | description | commit | date |  → capture status + commit cells.
  const rowRe = new RegExp(`^(\\|\\s*#${esc}\\s*\\|\\s*)([^|\\n]*?)(\\s*\\|[^|\\n]*\\|)([^|\\n]*)(\\|[^|\\n]*\\|\\s*)$`, 'im');
  const m = String(content || '').match(rowRe);
  if (!m) return null;
  if (!_REATTR_EMPTY.has(m[4].trim().toLowerCase())) return null; // already has a real commit
  return content.replace(rowRe, (_full, pre, status, mid, _commit, post) => {
    // A confirmed own-commit means it shipped — upgrade a no-commit Partial marker,
    // matching the row's style (emoji vs word). Failed/other statuses are left as-is.
    let st = status;
    if (/⚠|partial/i.test(status)) st = /[^\x00-\x7f]/.test(status) ? '✅' : 'Shipped';
    return `${pre}${st}${mid} ${hash} ${post}`;
  });
}

export function patchArchiveBlockCommit(content, label, hash) {
  if (!hash) return null;
  const esc = String(label).replace(/^#/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^##\\s*PROMPT\\s*#${esc}\\b[\\s\\S]*?\\*\\*Commit:\\*\\*\\s*)([^\\n]*)`, 'im');
  const m = String(content || '').match(re);
  if (!m) return null;
  if (!_REATTR_EMPTY.has(m[2].trim().toLowerCase())) return null;
  return content.replace(re, (_full, pre) => `${pre}${hash}`);
}

function parseArchiveEntriesForCleanup(content) {
  const normalized = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const headingRe = /^## PROMPT #(\d+(?:[a-z]+)?(?:~\d+)?)\b[^\n]*$/gim;
  const matches = Array.from(normalized.matchAll(headingRe));
  if (!matches.length) {
    return { normalized, entries: [] };
  }

  const entries = matches.map((match, index) => {
    const start = match.index;
    const end = index + 1 < matches.length ? matches[index + 1].index : normalized.length;
    const block = normalized.slice(start, end);
    const status = block.match(/^\*\*Status:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '';
    const commit = block.match(/^\*\*Commit:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '';
    const dateRaw = block.match(/^\*\*Date:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '';
    const queueRowId = block.match(/^\*\*Queue Row ID:\*\*\s*q?(\d+)/im)?.[1] || '';
    const dateMs = Date.parse(dateRaw);
    return {
      index,
      start,
      end,
      number: match[1].toLowerCase(),
      heading: match[0].trim(),
      status,
      commit,
      dateRaw,
      dateMs: Number.isFinite(dateMs) ? dateMs : null,
      queueRowId,
      block,
      normalizedBlock: block.replace(/\s+/g, ' ').trim(),
    };
  });

  return { normalized, entries };
}

function cleanupArchiveContent(content) {
  const { normalized, entries } = parseArchiveEntriesForCleanup(content);
  if (!entries.length) {
    return {
      content: normalized,
      changed: false,
      removedExactDuplicates: 0,
      removedSupersededAttempts: 0,
      removedEntries: [],
      totalEntries: 0,
      keptEntries: 0,
    };
  }

  const remove = new Map();
  const mark = (entry, reason) => {
    if (!remove.has(entry.index)) {
      remove.set(entry.index, { entry, reason });
    }
  };

  const byBlock = new Map();
  for (const entry of entries) {
    const key = entry.normalizedBlock;
    if (!byBlock.has(key)) byBlock.set(key, []);
    byBlock.get(key).push(entry);
  }
  for (const group of byBlock.values()) {
    if (group.length <= 1) continue;
    const sorted = [...group].sort((a, b) => a.index - b.index);
    for (const entry of sorted.slice(0, -1)) {
      mark(entry, 'exact_duplicate');
    }
  }

  const byQueue = new Map();
  for (const entry of entries) {
    if (!entry.queueRowId) continue;
    if (!byQueue.has(entry.queueRowId)) byQueue.set(entry.queueRowId, []);
    byQueue.get(entry.queueRowId).push(entry);
  }
  for (const group of byQueue.values()) {
    if (group.length <= 1) continue;
    for (const entry of group) {
      const statusText = String(entry.status || '');
      const failedOrPartial = /failed|partial|needs.?input/i.test(statusText)
        || statusText.includes('❌')
        || statusText.includes('⚠')
        || statusText.includes('âŒ')
        || statusText.includes('âš ');
      if (!failedOrPartial) continue;
      const entryTime = entry.dateMs ?? entry.index;
      const laterShipped = group.some(candidate => {
        if (candidate.index === entry.index) return false;
        const candidateStatus = String(candidate.status || '');
        if (!/shipped/i.test(candidateStatus) && !candidateStatus.includes('✅') && !candidateStatus.includes('âœ…')) return false;
        if (entry.dateMs !== null && candidate.dateMs !== null) {
          return candidate.dateMs >= entry.dateMs;
        }
        const candidateTime = candidate.dateMs ?? candidate.index;
        return candidateTime >= entryTime;
      });
      if (laterShipped) {
        mark(entry, 'superseded_failed_or_partial_same_queue');
      }
    }
  }

  if (!remove.size) {
    return {
      content: normalized,
      changed: false,
      removedExactDuplicates: 0,
      removedSupersededAttempts: 0,
      removedEntries: [],
      totalEntries: entries.length,
      keptEntries: entries.length,
    };
  }

  const ranges = [...remove.values()]
    .map(item => ({ ...item, start: item.entry.start, end: item.entry.end }))
    .sort((a, b) => b.start - a.start);
  let output = normalized;
  for (const range of ranges) {
    output = output.slice(0, range.start) + output.slice(range.end);
  }
  output = output.replace(/\n{3,}(?=## PROMPT #)/g, '\n\n');
  if (output.trim()) output = output.trimEnd() + '\n';

  const removedEntries = [...remove.values()].map(({ entry, reason }) => ({
    number: entry.number,
    heading: entry.heading,
    queueRowId: entry.queueRowId,
    status: entry.status,
    commit: entry.commit,
    reason,
  }));

  return {
    content: output,
    changed: true,
    removedExactDuplicates: removedEntries.filter(entry => entry.reason === 'exact_duplicate').length,
    removedSupersededAttempts: removedEntries.filter(entry => entry.reason === 'superseded_failed_or_partial_same_queue').length,
    removedEntries,
    totalEntries: entries.length,
    keptEntries: entries.length - remove.size,
  };
}

/**
 * Remove only safe archive noise:
 * - exact duplicate full PROMPT blocks, keeping the latest copy
 * - failed/partial attempts with the same Queue Row ID as a later shipped entry
 *
 * This intentionally does not infer that same-title or suffixed entries are
 * duplicates. Suffixes are collision IDs and are not reliable relationships.
 *
 * @param {string} logPath absolute path to COMPLETION_LOG.md
 * @param {{ dryRun?: boolean, reason?: string }} options
 * @returns {{ archivePath: string, changed: boolean, totalEntries: number, keptEntries: number, removedExactDuplicates: number, removedSupersededAttempts: number, removedEntries: Array<object> }}
 */
function cleanupCompletionArchiveNoiseUnlocked(logPath, options = {}) {
  const archivePath = getCompletionArchivePath(logPath);
  const dryRun = options.dryRun === true;
  // Explicit single-family cleanup: only the configured shared archive may be rewritten.
  const content = readCompletionLog(logPath, { scope: 'family', includeRotated: false })
    .sources[0]?.archive.content;
  if (content == null) {
    return {
      archivePath,
      changed: false,
      totalEntries: 0,
      keptEntries: 0,
      removedExactDuplicates: 0,
      removedSupersededAttempts: 0,
      removedEntries: [],
      missing: true,
    };
  }

  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  const result = cleanupArchiveContent(content);
  if (result.changed && !dryRun) {
    const output = lineEnding === '\r\n'
      ? result.content.replace(/\r?\n/g, '\r\n')
      : result.content;
    protectedWrite({
      path: archivePath,
      content: output,
      classification: 'completion_log',
      preserveEntryHeaders: false,
      override: { reason: options.reason || 'safe completion archive cleanup' },
    });
  }

  return {
    archivePath,
    changed: result.changed,
    totalEntries: result.totalEntries,
    keptEntries: result.keptEntries,
    removedExactDuplicates: result.removedExactDuplicates,
    removedSupersededAttempts: result.removedSupersededAttempts,
    removedEntries: result.removedEntries,
    dryRun,
  };
}

export function cleanupCompletionArchiveNoise(logPath, options = {}) {
  return withCompletionLogLock(logPath, () => cleanupCompletionArchiveNoiseUnlocked(logPath, options));
}

/**
 * Validate the structural integrity of a COMPLETION_LOG.md file.
 * Checks that:
 *   1. The external section delimiter exists.
 *   2. No "Imported from git log" entries exist in the main section (above the delimiter).
 *
 * @param {string} logPath — absolute path to COMPLETION_LOG.md
 * @returns {{ pass: boolean, issues: string[] }}
 */
export function validateCompletionLog(logPath) {
  const issues = [];

  try {
    const snapshot = readCompletionLog(logPath);
    if (snapshot.existingFiles.length === 0) {
      return { pass: false, issues: [`COMPLETION_LOG.md not found at ${logPath}`] };
    }

    const content = snapshot.content;
    const delimIdx = content.indexOf(EXTERNAL_DELIMITER);

    // Check 1: delimiter must be present
    if (delimIdx === -1) {
      issues.push(`Missing external section delimiter: ${EXTERNAL_DELIMITER}`);
    }

    // Check 2: no "Imported from git log" entries in the main section
    const mainContent = delimIdx === -1 ? content : content.slice(0, delimIdx);
    const importedRe = /Imported from git log/gi;
    let m;
    while ((m = importedRe.exec(mainContent)) !== null) {
      // Find the nearest preceding heading for a useful error message
      const before = mainContent.slice(0, m.index);
      const headingMatches = before.match(/^## PROMPT #[^\n]*/gm);
      const heading = headingMatches ? headingMatches[headingMatches.length - 1] : '(unknown heading)';
      issues.push(`"Imported from git log" entry in main section: ${heading.slice(0, 80)}`);
    }

    return { pass: issues.length === 0, issues };
  } catch (err) {
    return { pass: false, issues: [`Error reading log: ${err.message}`] };
  }
}

/**
 * Append a row to the External Changes table in COMPLETION_LOG.md.
 * Creates the external section if it doesn't exist.
 * Skips if this commit hash is already in the external table (idempotent).
 * @param {string} logPath — absolute path to COMPLETION_LOG.md
 * @param {{ commit: string, description: string, date: string, source: string }} opts
 */
function appendExternalEntryUnlocked(logPath, { commit, description, date, source }) {
  const shortCommit = (commit || '').slice(0, 7);
  const safeDesc    = (description || '').replace(/\|/g, '/').trim();
  const safeDate    = (date || '').slice(0, 10);
  const safeSource  = (source || '').replace(/\|/g, '/').trim();
  const row         = `| ${shortCommit} | ${safeDesc} | ${safeDate} | ${safeSource} |\n`;

  const _crossNumM = safeDesc.match(/#(\d{3,})/);
  if (_crossNumM && parseInt(_crossNumM[1]) > 500) {
    log(`[completion-log] appendExternalEntry: description contains high #${_crossNumM[1]} — External Changes section (safe)`);
  }

  // Explicit single-family mutation: external imports remain in the legacy projection.
  const projection = readCompletionLog(logPath, { scope: 'family', includeRotated: false });
  const logContent = projection.sources[0]?.active.content || '';

  // In compact mode, the external table lives in the archive after migration.
  const useArchive = isCompactFormat(logContent);
  const targetPath = useArchive ? getCompletionArchivePath(logPath) : logPath;
  let content = logContent;
  if (useArchive) {
    content = projection.sources[0]?.archive.content || '';
  }

  // Idempotency check — skip if this commit is already in the external table
  const delimIdx = content.indexOf(EXTERNAL_DELIMITER);
  if (delimIdx !== -1) {
    const section = content.slice(delimIdx + EXTERNAL_DELIMITER.length);
    const alreadyPresent = new RegExp(`^\\|\\s*${shortCommit}\\s*\\|`, 'm').test(section);
    if (alreadyPresent) return;
  }

  if (delimIdx === -1) {
    // No external section yet — create it at end of file
    const prefix = content.endsWith('\n') ? '\n' : '\n\n';
    const section = `${prefix}${EXTERNAL_DELIMITER}\n${EXTERNAL_TABLE_HEADER}${row}`;
    protectedAppend({ path: targetPath, content: section, classification: 'completion_log' });
  } else {
    // Section already exists — append row at end of file
    protectedAppend({ path: targetPath, content: row, classification: 'completion_log' });
  }
}

export function appendExternalEntry(logPath, options) {
  return withCompletionLogLock(logPath, () => appendExternalEntryUnlocked(logPath, options));
}
