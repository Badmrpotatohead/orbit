import { readCompletionLog } from './completion-log.js';
import {
  onCompletionEntriesCacheInvalidated,
  parseCompletionEntriesInWorker,
  parseMergedCompletionEntries,
} from './parser.js';
import {
  isBracketScaffoldOnlyCompletionNote,
  isCompletionReportTemplateResidue,
} from './completion-report-integrity.js';

const PLACEHOLDER_NOTE_PATTERNS = [
  /Agent did not produce a structured completion report/i,
  /no run summary captured/i,
  /PTY parked-completion safety-net/i,
  /Agent did not provide a summary/i,
  /^\[?Agent did not produce a structured completion report\]?$/i,
  /^no notes\.?$/i,
  //   The no-commit rejection string finalization writes when a run produced no
  //   qualifying commit.
  /No git commit belonging to this prompt was detected/i,
  /session ended unexpectedly\s*[-—]?\s*needs re-?run/i,
  /^needs re-?run\.?$/i,
  /^recovered stalled running row/i,
];

// #5055 — a summary that is ONLY a leftover template scaffold: bracketed
// placeholder tokens ("[...]") with no real prose between them. Distinct from
// the fixed patterns above so novel scaffolds (any bracketed stub) are rejected
// too. A summary that merely *mentions* something in brackets keeps its prose
// after the brackets are stripped, so it is NOT rejected.
export function isBracketScaffoldOnlyNote(value) {
  return isBracketScaffoldOnlyCompletionNote(value);
}

const archiveNotesCache = new Map();
const archiveNotesAsyncCache = new Map();

onCompletionEntriesCacheInvalidated(() => archiveNotesAsyncCache.clear());

export function normalizeCompletionNumber(value) {
  if (value == null) return '';
  return String(value).replace(/^#/, '').trim().toLowerCase();
}

export function normalizeCompletionBaseNumber(value) {
  return normalizeCompletionNumber(value).replace(/[a-z]+$/, '');
}

// A synthesized note is genuine data but weak: it is assembled from the diff or the
// verdict rather than written by the agent. It is worth showing when nothing better
// exists, and must never displace real prose for the same prompt.
//
// These are abundant for 2026-07-07 runs, where an immediate PTY kill on the log write
// beheaded the report turn before the agent could speak (the PTY completion-log
// watcher was retired in lifecycle Phase 6 — q8446/q8448/q8450). Those prompts often ALSO have a suffixed archive
// entry carrying the recovered prose, so both exist and precedence decides what is shown.
const SYNTHESIZED_NOTE_PATTERNS = [
  /^deterministic note:/i,
  /^status:\s*[^.]*\.\s*files changed:/i,
];

export function isSynthesizedCompletionNote(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  return SYNTHESIZED_NOTE_PATTERNS.some((pattern) => pattern.test(text));
}

export function isPlaceholderCompletionNote(value) {
  const text = String(value || '').trim();
  if (!text) return true;
  if (isCompletionReportTemplateResidue(text)) return true;
  if (PLACEHOLDER_NOTE_PATTERNS.some((pattern) => pattern.test(text))) return true;
  // #5055 — reject a summary that is only a bracketed template scaffold.
  if (isBracketScaffoldOnlyNote(text)) return true;
  return false;
}

export function normalizeCompletionTitleText(value) {
  let text = String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[‐‑‒–—―]/g, '-')
    .trim();
  if (!text) return '';

  text = text
    .replace(/^#{1,4}\s*/g, '')
    .replace(/^\*\*(?:summary|notes|title|description):\*\*\s*/i, '')
    .replace(/^(?:summary|notes|title|description):\s*/i, '')
    .replace(/^\[[^\]]+\]\s*/i, '')
    .replace(/^(?:prompt\s*)?#?\d+[a-z]*\s*(?:[-:]\s*)?/i, '')
    .replace(/^\[[^\]]+\]\s*/i, '')
    .replace(/^(?:prompt\s*)?#?\d+[a-z]*\s*(?:[-:]\s*)?/i, '')
    .replace(/\s+\((?:files?|changed files):[\s\S]*\)\s*$/i, '')
    .replace(/\s+(?:files?|changed files):[\s\S]*$/i, '')
    .replace(/[`*_~()[\]{}<>|\\/]+/g, ' ')
    .replace(/[.,;!?'"“”‘’]+/g, ' ')
    .replace(/[-:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return text;
}

function titleContextValues(context = {}) {
  const values = [];
  for (const key of ['title', 'description', 'promptTitle', 'commitSubject']) {
    if (context?.[key] != null) values.push(context[key]);
  }
  if (Array.isArray(context?.titleContext)) values.push(...context.titleContext);
  if (context?.entry?.description != null) values.push(context.entry.description);
  if (context?.projectionEntry?.description != null) values.push(context.projectionEntry.description);
  if (context?.row?.description != null) values.push(context.row.description);
  return values;
}

function similarityRatio(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const longer = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  if (!shorter.length) return 0;
  const previous = Array.from({ length: shorter.length + 1 }, (_, i) => i);
  for (let i = 1; i <= longer.length; i += 1) {
    let last = i - 1;
    previous[0] = i;
    for (let j = 1; j <= shorter.length; j += 1) {
      const old = previous[j];
      previous[j] = longer[i - 1] === shorter[j - 1]
        ? last
        : Math.min(last + 1, previous[j] + 1, previous[j - 1] + 1);
      last = old;
    }
  }
  return 1 - (previous[shorter.length] / longer.length);
}

export function isTitleEquivalentCompletionNote(value, context = {}) {
  const note = normalizeCompletionTitleText(value);
  if (!note) return false;
  const contexts = titleContextValues(context)
    .map(normalizeCompletionTitleText)
    .filter(Boolean);
  for (const title of contexts) {
    if (!title) continue;
    if (note === title) return true;
    if (note.startsWith(`${title} files `) || note.startsWith(`${title} file `) || note.startsWith(`${title} changed files `)) return true;
    const noteWords = note.split(' ');
    const titleWords = title.split(' ');
    const lengthRatio = Math.min(note.length, title.length) / Math.max(note.length, title.length);
    if (titleWords.length >= 3 && noteWords.length <= titleWords.length + 3 && lengthRatio >= 0.78 && similarityRatio(note, title) >= 0.9) {
      return true;
    }
  }
  return false;
}

export function realCompletionNote(value, context = {}) {
  const text = String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  return text && !isPlaceholderCompletionNote(text) && !isTitleEquivalentCompletionNote(text, context) ? text : null;
}

export function completionNoteFromRow(row, context = {}) {
  if (!row || typeof row !== 'object') return null;
  let meta = row.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  meta = meta && typeof meta === 'object' ? meta : {};
  return realCompletionNote(meta.notes, context)
    || realCompletionNote(meta.completion_notes, context)
    || realCompletionNote(row.completion_notes, context)
    || realCompletionNote(row.report_summary, context)
    || null;
}

function parsedTerminalReason(row) {
  const raw = row?.terminal_reason ?? row?.terminalReason ?? null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Cached projection notes can describe the runner session before an operator
// resolved the canonical queue row. The manual terminal headline remains the
// display fallback, but a persisted report_summary is the agent evidence and
// must win when it exists.
export function canonicalManualTerminalHeadline(row) {
  const reason = parsedTerminalReason(row);
  const state = String(reason?.state || '').trim().toUpperCase();
  const status = String(row?.status || '').trim().toLowerCase();
  const source = String(row?.verdict_source ?? row?.verdictSource ?? '').trim().toLowerCase();
  const operatorTerminal = state === 'SUPERSEDED_BY_OPERATOR';
  if (!reason?.headline || (!operatorTerminal && source !== 'manual')) return null;
  if (!operatorTerminal && !['completed', 'partial', 'failed', 'superseded'].includes(status)) return null;
  return String(reason.headline).trim() || null;
}

export function completionNoteFromProjection(entry, context = {}) {
  if (!entry || typeof entry !== 'object') return null;
  return realCompletionNote(entry.fieldNotes?.text, context)
    || realCompletionNote(entry.notes, context)
    // #5055 — the run-result-file agentSummary threaded onto the projection
    // entry. Ranks ABOVE the commit-subject/title fallback (which is what
    // entry.notes/fieldNotes degrade to when there is no real DB note — those
    // are rejected by the title-equivalence check inside realCompletionNote),
    // but is itself passed through the same real-note filter so a template-echo
    // or rejection-string summary never leaks.
    || realCompletionNote(entry.agentSummary, context)
    || null;
}

export function getCompletionArchiveNotesMap(archivePath) {
  if (!archivePath) return new Map();
  try {
    const logPath = String(archivePath).replace(/\.archive\.md$/i, '.md');
    const signature = readCompletionLog(logPath, { includeContent: false }).signature;
    const cached = archiveNotesCache.get(archivePath);
    if (cached && cached.signature === signature) {
      return cached.notes;
    }
    const notes = new Map();
    // Ranks are build-time only; the returned map stays a plain number -> note map.
    const noteRanks = new Map();
    const entries = parseCompletionEntriesInWorker(logPath, 0, undefined, { notesLimit: Infinity });
    for (const entry of entries) {
      const promptNumber = normalizeCompletionNumber(entry.number);
      if (!promptNumber) continue;
      const noteText = realCompletionNote(entry.notes, { entry });
      if (noteText) {
        // Order-independent precedence over two dimensions, highest rank wins:
        //   3  agent prose from the exact heading      — the number was written for this note
        //   2  agent prose from a suffixed sibling     — real words, filed under #513a
        //   1  synthesized note from the exact heading — better than nothing
        //   0  synthesized note from a sibling
        // Prose outranks a synthesized note whichever heading supplies it (Reach #513:
        // plain heading holds a "Deterministic note", #513a holds the recovered prose),
        // while an exact heading still beats a sibling when both are real prose.
        const rank = (text, exact) => (isSynthesizedCompletionNote(text) ? 0 : 2) + (exact ? 1 : 0);
        const prefer = (key, text, exact) => {
          const current = noteRanks.get(key);
          const next = rank(text, exact);
          if (current === undefined || next > current) {
            notes.set(key, text);
            noteRanks.set(key, next);
          }
        };
        prefer(promptNumber, noteText, true);
        // Archive headings are frequently suffixed ("## PROMPT #513a") while the
        // compact index row that looks them up is not ("| #513 | ... |"). Indexing
        // only the exact key filed every suffixed entry's note out of reach, and the
        // caller then synthesized a "Deterministic note" from the diff — so real
        // agent prose sat in the archive, intact and invisible.
        //
        // The lookup already tries base-of-query, but that strips a suffix the QUERY
        // does not have; the suffix is on the KEY. Index the base as well.
        //
        // Only real notes reach here (realCompletionNote filters placeholders such as
        // "[Agent did not produce a structured completion report]"), so a base key can
        // never be claimed by a placeholder. An exact-numbered entry encountered later
        // still overwrites, which keeps a plain #513 authoritative over #513a.
        const baseNumber = normalizeCompletionBaseNumber(promptNumber);
        if (baseNumber && baseNumber !== promptNumber) prefer(baseNumber, noteText, false);
      }
    }

    archiveNotesCache.set(archivePath, { signature, notes });
    return notes;
  } catch {
    return new Map();
  }
}

/**
 * Worker-backed archive-note lookup for HTTP render paths. The worker performs
 * all completion-log reads and Markdown parsing; this process only ranks the
 * returned parsed entries into a note lookup.
 */
export async function getCompletionArchiveNotesMapAsync(archivePath) {
  if (!archivePath) return new Map();
  const cached = archiveNotesAsyncCache.get(archivePath);
  if (cached) return new Map(cached);
  try {
    const logPath = String(archivePath).replace(/\.archive\.md$/i, '.md');
    const entries = await parseMergedCompletionEntries(logPath, 0, undefined, { notesLimit: Infinity });
    const notes = new Map();
    const noteRanks = new Map();
    for (const entry of entries) {
      const promptNumber = normalizeCompletionNumber(entry.number);
      if (!promptNumber) continue;
      const noteText = realCompletionNote(entry.notes, { entry });
      if (!noteText) continue;
      const rank = (text, exact) => (isSynthesizedCompletionNote(text) ? 0 : 2) + (exact ? 1 : 0);
      const prefer = (key, text, exact) => {
        const current = noteRanks.get(key);
        const next = rank(text, exact);
        if (current === undefined || next > current) {
          notes.set(key, text);
          noteRanks.set(key, next);
        }
      };
      prefer(promptNumber, noteText, true);
      const baseNumber = normalizeCompletionBaseNumber(promptNumber);
      if (baseNumber && baseNumber !== promptNumber) prefer(baseNumber, noteText, false);
    }
    archiveNotesAsyncCache.set(archivePath, notes);
    return new Map(notes);
  } catch {
    return new Map();
  }
}

export function completionNoteFromArchiveMap(archiveNotes, number, context = {}) {
  if (!archiveNotes?.size) return null;
  const key = normalizeCompletionNumber(number);
  return realCompletionNote(archiveNotes.get(key), context)
    || realCompletionNote(archiveNotes.get(normalizeCompletionBaseNumber(key)), context)
    || null;
}

// Display copy for a terminal completion card.  This deliberately keeps the
// agent's own Partial/Failed account ahead of inference from Git: an honest
// incomplete report and a bookkeeping-only "commit not pushed" state need
// different operator actions.
export function buildTerminalCardCopy({
  state = null,
  attributedCommit = null,
  agentReport = null,
  treeDebt = null,
  terminalReason = null,
  canonicalVerdict = null,
} = {}) {
  const canonical = canonicalVerdict || terminalReason?.evidence?.canonicalVerdict || null;
  const normalizedState = String(state || terminalReason?.state || '').trim().toUpperCase();
  const commit = String(attributedCommit || terminalReason?.evidence?.commit || '').trim();
  const reportStatus = String(agentReport?.status || '').trim();
  const reportSummary = realCompletionNote(agentReport?.summary);
  const agentIncomplete = /^(partial|failed)$/i.test(reportStatus);
  const headline = String(terminalReason?.headline || '').trim();
  if (Number(treeDebt?.detected || 0) > 0) {
    return {
      agentStatus: reportStatus || null,
      primary: `${treeDebt.detected} uncommitted files were detected when this run ended. They may belong to this run or another session using the same project.`,
      secondary: 'Expand this card to review the observed paths and confidence.',
      action: 'inspect worktree changes',
    };
  }

  if (String(canonical?.terminalState || '').toUpperCase() === 'SHIPPED'
      && ['PUSHED', 'POLICY_NOT_REQUIRED'].includes(String(canonical?.publishState || 'PUSH_UNKNOWN').toUpperCase())) {
    const publishState = String(canonical?.publishState || 'PUSH_UNKNOWN').toUpperCase();
    return {
      agentStatus: reportStatus || null,
      primary: 'Shipped',
      secondary: null,
      action: null,
    };
  }

  if (String(canonical?.terminalState || normalizedState).toUpperCase() === 'INTEGRATED_NOT_PUBLISHED'
      || (String(canonical?.terminalState || '').toUpperCase() === 'SHIPPED'
        && String(canonical?.publishState || 'PUSH_UNKNOWN').toUpperCase() !== 'PUSHED')) {
    const hash = commit ? ` · ${commit.slice(0, 12)}` : '';
    return {
      agentStatus: reportStatus || null,
      primary: `Integrated, not published${hash}`,
      secondary: 'The work is on the canonical branch and is awaiting remote publication.',
      action: 'publish',
    };
  }

  if (agentIncomplete && reportSummary) {
    return {
      agentStatus: reportStatus,
      primary: `Agent reported: ${reportSummary}`,
      secondary: headline && headline !== reportSummary ? `Terminal reason: ${headline}` : null,
      action: 'follow-up work needed',
    };
  }

  if (normalizedState === 'COMMITTED_NO_UPSTREAM' || normalizedState === 'REMOTE_STATUS_UNKNOWN') {
    const hash = commit ? ` ${commit.slice(0, 12)}` : '';
    return {
      agentStatus: reportStatus || null,
      primary: `Committed${hash} locally but not yet verified on origin.`,
      secondary: 'Push or resolve the commit, then re-check this prompt.',
      action: 'push/resolve',
    };
  }

  if (commit) {
    return {
      agentStatus: reportStatus || null,
      primary: `Committed ${commit.slice(0, 12)}; ${headline || 'commit verification is still pending.'}`,
      secondary: null,
      action: 're-check commit',
    };
  }

  if (['ATTRIBUTION_NONE', 'ATTRIBUTION_AMBIGUOUS', 'ATTRIBUTION_CONFLICT'].includes(normalizedState)) {
    return {
      agentStatus: reportStatus || null,
      primary: headline || "Orbit couldn't verify a commit for this prompt — the reported commit may belong to another prompt or never landed.",
      secondary: null,
      action: 'inspect attribution',
    };
  }

  return {
    agentStatus: reportStatus || null,
    primary: headline || (normalizedState === 'WORK_NOT_COMMITTED' ? 'The work was not committed for this prompt.' : 'Orbit could not verify a shipped outcome for this prompt.'),
    secondary: null,
    action: null,
  };
}

export function buildProjectionNoteLookup(entries = []) {
  const byNumber = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const number = normalizeCompletionNumber(entry?.number);
    if (!number) continue;
    const note = completionNoteFromProjection(entry);
    if (!note) continue;
    if (!byNumber.has(number)) byNumber.set(number, note);
    const base = normalizeCompletionBaseNumber(number);
    if (base && !byNumber.has(base)) byNumber.set(base, note);
  }
  return byNumber;
}

export function resolveCompletionSummary({
  row = null,
  projectionEntry = null,
  projectionLookup = null,
  entry = null,
  archiveNotes = null,
  number = null,
  title = null,
  description = null,
  titleContext = null,
} = {}) {
  const context = { row, projectionEntry, entry, title, description, titleContext };
  const manualReportSummary = String(row?.verdict_source ?? row?.verdictSource ?? '').trim().toLowerCase() === 'manual'
    ? realCompletionNote(row?.report_summary, context)
    : null;
  return manualReportSummary
    || canonicalManualTerminalHeadline(row)
    || completionNoteFromRow(row, context)
    || completionNoteFromProjection(projectionEntry, context)
    || realCompletionNote(projectionLookup?.get(normalizeCompletionNumber(number ?? entry?.number)), context)
    || realCompletionNote(projectionLookup?.get(normalizeCompletionBaseNumber(number ?? entry?.number)), context)
    || realCompletionNote(entry?.fieldNotes?.text, context)
    // #5055 — prefer a real run summary (threaded from the run-result file) over
    // the archive-map / raw-notes title echoes below it.
    || realCompletionNote(projectionEntry?.agentSummary ?? entry?.agentSummary, context)
    || completionNoteFromArchiveMap(archiveNotes, number ?? entry?.number, context)
    || realCompletionNote(entry?.notes, context)
    || null;
}
