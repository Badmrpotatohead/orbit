// ============================================================
// Orbit — Completion Projection (git-as-source)
// ============================================================
// Builds a trustworthy completion projection by joining GIT ship-truth
// (commit hash + #NNN parsed from the message) with the prompts DB
// (intent: status, model, complexity, agent notes).
//
// WHY THIS EXISTS
// ---------------
// The legacy system treated the hand-written COMPLETION_LOG.md as the source
// of truth and read it back with a fragile parser. A single malformed agent
// entry (imagestudio #239) made the parser miss a commit, which then let
// #240's run-window fallback steal #239's commit (52e0b28). See
// context/audits/audit-completion-log-integrity.md.
//
// DESIGN INVARIANTS (do not violate)
//   - Git is the ONLY commit source. The DB never supplies a commit hash.
//   - Attribution is by the #NNN tag parsed from the commit message, never by
//     a time-window guess — so a commit can never be married to the wrong work.
//   - This module never reads or writes tracked completion markdown. Agent notes
//     arrive only through the DB notes field; DB/cache projection is canonical.
//   - `buildProjection` is a PURE function of its inputs (git commits + DB rows).
//     The git/DB gatherers are thin, injectable shells so the core is testable
//     and so the server can feed it an INCREMENTAL slice of commits (only those
//     newer than the cached HEAD) rather than rebuilding 3000+ commits.
//
// Each projection entry:
//   { number, description, status, commit, shortCommit, date, model,
//     complexity, source: 'orbit-prompt'|'manual', notes, author,
//     flags: string[], secondary: SecondaryCommit[] }
// ============================================================

import { RUN_ID_GIT_FORMAT, RUN_ID_TRAILER, indexRunIds, parseRunIds, resolveRunAttribution } from './orbit-run-trailer.js';
import { observeGitRead } from './git-executor.js';
import { GIT_EVIDENCE_CLASSES } from './git-observation-cache.js';
import { cleanDescription, sanitizeCompletionNotes } from './completion-log.js';
import { completionReportIntegrity } from './completion-report-integrity.js';
import { withHeavyOp } from './heavy-op-breadcrumb.js';
import {
  artifactCommitMatchesExpectedOutcome,
  buildDeterministicCompletionNote,
  isArtifactOnlyCommit,
  resolveQueueFinalizationEvidence,
} from './queue-finalization.js';
import { redact } from './redact.js';
import { completionDimensionProjection } from './completion-dimensions.js';
import { deriveCanonicalVerdictSource } from './completion-verdict-authority.js';
import { resolvePromptCommitDisplay } from './prompt-commit-display.js';
import {
  reconcilePromptCollisionEntry,
  sourceNodeFromMetadata,
} from './prompt-number-collision-ledger.js';

// Field/record separators for `git log` parsing — same convention as
// server.js:_recentCommitsSync so behaviour matches the rest of the codebase.
const GIT_FIELD_SEP = '\x1f';
const GIT_RECORD_SEP = '\x1e';
// Keep the active projection symmetric and bounded on both inputs. Older rows
// remain in SQLite/the archive; the hot cache only needs the recent working set.
export const PROJECTION_COMMIT_WINDOW = 500;
export const PROJECTION_ROW_WINDOW = 800;
// %s (subject) not %B (full body): every consumer — parsePromptNumber,
// titleFromMessage, isChoreCommit — operates solely on the subject line. This
// keeps git output and the synchronous parse small even at thousands of commits
// (full bodies pushed the parse block past the event-loop budget).
const GIT_LOG_FORMAT = `${GIT_RECORD_SEP}%H${GIT_FIELD_SEP}%h${GIT_FIELD_SEP}%cI${GIT_FIELD_SEP}%an${GIT_FIELD_SEP}%s${GIT_FIELD_SEP}${RUN_ID_GIT_FORMAT}${GIT_FIELD_SEP}%b`;

// Shared by the display projection below and queue.js's mint-side densest-run
// query. Keep one source of truth so the two outlier guards cannot drift.
export const PROMPT_NUMBER_OUTLIER_GAP = 200;

// ---------------------------------------------------------------------------
// Pure helpers (no I/O)
// ---------------------------------------------------------------------------

/**
 * Parse the prompt number a commit subject tags.
 * Handles BOTH the bare "#NNN — ..." form (primary; manual + CLI commits) and
 * the "[Project] Prompt #NNN —" queue-runner variant, plus a "[PROMPT #126]"
 * trailing-tag style. NNN may carry a single/multi letter suffix (#3253a).
 *
 * Boundary guard `(?![a-z\d])` stops "#248" matching inside "#2480"/"#248x9".
 * Only the subject line is parsed; body text must never promote a commit.
 * "(#?)" and other non-numeric markers return null (→ manual entry).
 *
 * @param {string} message
 * @returns {string|null} lowercased number-or-number+suffix, or null
 */
export function parsePromptNumber(message) {
  const subject = String(message || '').split(/\r?\n/)[0];
  const m = subject.match(/(?:^|\W)(?:Prompt\s*#|#)(\d+[a-z]*)(?![a-z\d])/i);
  return m ? m[1].toLowerCase() : null;
}

/**
 * A "chore" commit carries a prompt number but is NOT the substantive ship —
 * it's a derived/bookkeeping commit (the completion-log write, an autostash
 * snapshot, an MCP context write, a de-mojibake rebuild). These must never be
 * chosen as the PRIMARY ship commit for a number; the real code commit wins.
 * Mirrors the legacy "completion-log-only commit" filtering in _appendCompletionEntry.
 *
 * @param {string} message
 * @returns {boolean}
 */
export function isChoreCommit(message) {
  const m = String(message || '');
  return /\[orbit-auto\]/i.test(m)
    || /^\s*(?:\[[^\]]+\]\s*)?chore(?:\([^)]*\))?:/i.test(m)
    || /completion[_ -]log/i.test(m)
    || /^\s*\[orbit\]\s+commit completion log before pre-pull autostash\s+\(#(?:\d+[a-z]?|\?)\)/i.test(m)
    || /^\s*MCP:/i.test(m)
    || /rebuild completion log/i.test(m)
    || /de-?mojibake/i.test(m)
    // #1389 phantom-mint guard: a cleanup commit that purges/renumbers the log (often phrased
    // with the "COMPLETION_LOG" underscore form, which the space pattern above misses) is
    // bookkeeping, not a ship — minting it as a prompt collided with the real #1389. Requires a
    // cleanup VERB + the log, so feature prompts that merely mention COMPLETION_LOG.md (e.g.
    // "Fix COMPLETION_LOG.md not updating", "Backfill COMPLETION_LOG.md entries") are NOT filtered.
    || /\b(purge|prune|renumber|re-?sequence|reorder)\b[\s\S]*completion[_ ]log/i.test(m);
}

/**
 * Retain a bounded number of substantive commits. Bookkeeping may be carried
 * as a small amount of HEAD-adjacent context, but never consumes the work
 * budget and therefore cannot evict a real prompt commit.
 */
export function takeSubstantiveCommitWindow(commits, limit = PROJECTION_COMMIT_WINDOW, { carryBookkeeping = 0 } = {}) {
  const workLimit = Math.max(0, Math.floor(Number(limit) || 0));
  const bookkeepingLimit = Math.max(0, Math.floor(Number(carryBookkeeping) || 0));
  const selected = [];
  let substantive = 0;
  let bookkeeping = 0;
  for (const commit of Array.isArray(commits) ? commits : []) {
    if (!commit) continue;
    if (isBookkeepingCommit(commit)) {
      if (bookkeeping < bookkeepingLimit) {
        selected.push(commit);
        bookkeeping++;
      }
      continue;
    }
    if (substantive >= workLimit) continue;
    selected.push(commit);
    substantive++;
  }
  return selected;
}

export function hasSubstantivePromptCommit(commits, promptNumber) {
  const wanted = String(promptNumber || '').replace(/^#/, '').trim().toLowerCase();
  if (!wanted) return false;
  return (Array.isArray(commits) ? commits : []).some((commit) => {
    const message = typeof commit === 'string' ? commit : commit?.message;
    return parsePromptNumber(message) === wanted && !isChoreCommit(message);
  });
}

function commitTouchedFiles(commit) {
  const candidates = [
    commit?.files,
    commit?.touchedFiles,
    commit?.changedFiles,
    commit?.paths,
  ];
  for (const value of candidates) {
    if (Array.isArray(value)) return value.map(file => String(file || '').trim()).filter(Boolean);
  }
  return [];
}

function isCompletionLogOnlyFilePath(file) {
  return String(file || '').replace(/\\/g, '/').split('/').some(part => /COMPLETION_LOG/i.test(part));
}

export function isBookkeepingCommit(commit) {
  if (isChoreCommit(commit?.message)) return true;
  const files = commitTouchedFiles(commit);
  return files.length > 0 && files.every(isCompletionLogOnlyFilePath);
}

function parseOutcomePaths(value) {
  if (Array.isArray(value)) return value.map(file => String(file || '').replace(/\\/g, '/').trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map(file => String(file || '').replace(/\\/g, '/').trim()).filter(Boolean) : [];
  } catch {
    return text.split(/[\r\n,]+/).map(file => file.replace(/\\/g, '/').trim()).filter(Boolean);
  }
}

function isImplementationCommitForRow(commit, row) {
  if (!isArtifactOnlyCommit(commit)) return true;
  return artifactCommitMatchesExpectedOutcome(commit, row?.expectedOutcome, row?.outcomePaths);
}

function authoritativeStopReport(row) {
  if (!row) return false;
  const text = [
    row.status,
    row.notes,
    row.error,
    row.terminalReason?.state,
    row.terminalReason?.headline,
    row.terminalReason?.evidence?.logTail,
  ].map(value => String(value || '')).join('\n');
  return /\b(?:stopped before implementation|stopped before editing|before implementation|before editing|preflight(?:\s|-)?stopp?ed|no files? (?:were )?(?:changed|modified)|no implementation files? changed)\b/i.test(text)
    && /\b(?:failed|stopped|preflight|no files?|no implementation)\b/i.test(text);
}

function artifactOnlyNotePrefix(flags, expectedOutcome = null, producedFiles = []) {
  if (!flags.includes('artifact-only-commit')) return null;
  if (isNonCommitExpectedOutcome(expectedOutcome)) {
    const paths = [...new Set((Array.isArray(producedFiles) ? producedFiles : [])
      .map(file => String(file || '').replace(/\\/g, '/').trim())
      .filter(Boolean))];
    return [
      flags.includes('stopped-before-implementation') ? 'Stopped before implementation' : null,
      'Artifact-only commit',
      `Produced: ${paths.length ? paths.join(', ') : 'the requested artifact'}`,
      'No code change was expected',
    ].filter(Boolean).join('\n');
  }
  return [
    flags.includes('stopped-before-implementation') ? 'Stopped before implementation' : null,
    'Artifact-only commit',
    'No implementation files changed',
  ].filter(Boolean).join('\n');
}

/**
 * Derive a human description from a commit subject line. Commit bodies are
 * deliberately not considered here: they are point-in-time author metadata,
 * not vetted completion reports. Strip runner markers and conventional-commit
 * prefixes without losing the meaningful subject text.
 *
 * @param {string} message
 * @returns {string}
 */
export function titleFromMessage(message) {
  let t = String(message || '').split(/\r?\n/)[0].trim();
  // Runner markers are metadata, never a completion description. Strip them
  // before handling prefixes so "security(...): fix [vercel skip]" cannot
  // collapse to just "[vercel skip]".
  t = t.replace(/(?:\s*\[(?:vercel\s+skip|orbit-auto)\])+\s*$/i, '').trim();
  // Strip up to two leading bracket tags, e.g. "[vercel skip] [orbit] ..."
  for (let i = 0; i < 2; i++) {
    const stripped = t.replace(/^\[[^\]]*\]\s*/, '');
    if (stripped === t) break;
    t = stripped;
  }
  // Strip the "Prompt #NNN —" / "#NNN —" / "#NNN:" lead-in.
  t = t.replace(/^(?:Prompt\s*)?#\d+[a-z]*\s*(?:[—\-:]\s*)?/i, '');
  // Conventional-commit prefixes describe the category, not the completion
  // title. Keep the entire post-colon subject, including any em-dash detail.
  t = t.replace(/^[a-z][\w-]*(?:\([^)\r\n]+\))?!?\s*:\s*/i, '');
  return t.trim();
}

/**
 * Parse a complexity level (low|medium|high) from prompt content's
 * "complexity:" header line. Returns null when absent.
 * @param {string} content
 * @returns {string|null}
 */
export function parseComplexityFromContent(content) {
  const m = String(content || '').match(/^\s*complexity\s*:\s*(\w+)/im);
  return m ? m[1].toLowerCase() : null;
}

// Status precedence when one prompt number owns several DB rows (e.g. a
// cancelled first attempt then a completed re-run). Higher wins as the
// "intent" row. Git ship-truth still overrides the displayed status.
// #3505 — the not-shipped taxonomy kinds rank as a band BELOW the real terminal
// DB statuses (they only ever decorate failed/partial rows, never the intent
// row chosen by pickBestRow) but ABOVE the manual/unknown floor, so any rank
// lookup on a kind sorts them together and predictably rather than colliding
// with the default. audit / already-done (benign) sort above auth / never-ran.
const STATUS_RANK = {
  completed: 5, partial: 4, failed: 3, cancelled: 2,
  superseded: 2,
  'committed-local-unpushed': 1.9,
  audit: 1.8, 'already-done': 1.7, 'auth-fail': 1.6, 'never-ran': 1.5,
};
const TERMINAL_NON_SHIP = new Set(['failed', 'partial', 'cancelled', 'superseded']);
const BASE_NO_REPORT = '[Agent did not produce a structured completion report]';

// Sign-in / credential failures — exit-1 + login/auth text. Mirrors server.js
// CLAUDE_AUTH_ERROR_PATTERNS so the classifier stays pure and self-contained.
const AUTH_FAIL_RE = /not logged in|please\s+(?:log|sign)\s*-?\s*in|sign[- ]?in (?:required|needed)|authentication\s+(?:required|failed|error)|(?:run|use)\b[^\n]*\b(?:claude|gemini)\b[^\n]*\b(?:login|auth)|invalid\s+api\s+key|api\s+key\s+(?:is\s+)?(?:invalid|missing|required)|unauthorized|no\s+valid\s+credentials|re-?authenticate|oauth\s+(?:token\s+)?(?:expired|error|invalid)|session\s+(?:has\s+)?expired|login\s+(?:has\s+)?expired/i;

// "Work was already present" — a no-op, not a failure.
const ALREADY_DONE_RE = /\balready\b[^\n]{0,24}\b(?:present|done|exists?|implemented|in[- ]place|applied|committed|shipped|fixed|there)\b|no[- ]change(?:s)?\s+(?:needed|required|necessary|made|to\s+make)|nothing\s+to\s+(?:do|change|commit|fix|apply)|\bno[- ]op\b/i;

function buildFieldNotes({ text = '', authorType = 'agent', authorName = null, source = 'unknown' } = {}) {
  const notesText = String(text || '').trim();
  if (!notesText) return null;
  const isHuman = authorType === 'human';
  return {
    text: notesText,
    authorType: isHuman ? 'human' : 'agent',
    authorName: authorName || null,
    source,
    humanWritten: isHuman,
    trustMarker: isHuman ? 'Human-written' : 'Agent-written',
  };
}

const CONTRADICTORY_SHIPPED_NOTE_RE = /\b(?:fail(?:ed|ure)?|error|went wrong|interrupt(?:ed|ion)?|ended unexpectedly|needs? (?:a )?re-?run|re-?run (?:needed|required)|retry|stalled?|timed? ?out|timeout|crash(?:ed)?|killed|aborted|did not complete|could not complete|couldn't complete)\b/i;

/**
 * Derive the summary shown by every completion surface without rewriting the
 * queue report stored in notes/fieldNotes. The git-shipped flag proves the
 * terminal transition happened after the selected DB row; a queue-report field
 * note whose text still matches notes proves this is that pre-reconcile report.
 */
export function deriveDisplaySummary({
  notes = null,
  fieldNotes = null,
  flags = [],
  finalState = null,
  commit = null,
  shortCommit = null,
} = {}) {
  const original = String(notes || '').trim();
  if (!original) return null;
  const state = String(finalState || '').trim().toUpperCase();
  const noteSource = String(fieldNotes?.source || '').trim().toLowerCase();
  const provenanceMatches = noteSource === 'queue-report'
    && String(fieldNotes?.text || '').trim() === original;
  const reconciledShip = Array.isArray(flags)
    && flags.includes('db-failed-git-shipped')
    && (state === 'SHIPPED' || state === 'COMPLETED');
  if (!reconciledShip || !provenanceMatches || !CONTRADICTORY_SHIPPED_NOTE_RE.test(original)) {
    return original;
  }
  const hash = String(shortCommit || commit || '').trim().slice(0, 8);
  if (!hash) return original;
  return `Shipped as ${hash} — status reconciled from Git after an interrupted session.`;
}

function statusRank(status) {
  const v = STATUS_RANK[String(status || '').toLowerCase()];
  return v == null ? 1 : v;
}

function isNonCommitExpectedOutcome(value) {
  const expected = String(value || '').trim().toLowerCase();
  return !!expected && expected !== 'commit';
}

/**
 * Normalize a DB prompt row into the fields the projection consumes. `metadata`
 * may be a JSON string or an already-parsed object. Notes come ONLY from the DB
 * (metadata.notes / metadata.completion_notes) — never from the markdown.
 */
function normalizePromptRow(row) {
  let meta = row?.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  meta = meta && typeof meta === 'object' ? meta : {};
  const numRaw = String(
    row?.authoritative_prompt_number
      ?? row?.prompt_number
      ?? meta.assignedNumber
      ?? meta.assigned_number
      ?? '',
  ).trim();
  const sourceNode = row?.sourceNode ?? row?.source_node ?? sourceNodeFromMetadata(meta);
  const collisionIdentity = reconcilePromptCollisionEntry({
    promptNumber: numRaw,
    sourceNode,
    description: row?.content || '',
    commit: row?.commit_verified_hash || row?.reported_commit_hash || row?.integrated_commit_hash || row?.run_commit_hash,
  });
  const number = collisionIdentity?.number || numRaw.replace(/^#/, '').toLowerCase();
  // #3505 — terminal_reason may be a JSON string (DB column) or already parsed.
  let terminalReason = row?.terminal_reason ?? row?.terminalReason ?? null;
  if (typeof terminalReason === 'string') {
    try { terminalReason = JSON.parse(terminalReason); } catch { terminalReason = null; }
  }
  terminalReason = terminalReason && typeof terminalReason === 'object' ? terminalReason : null;
  let integrationContentEvidence = row?.integration_content_evidence ?? row?.integrationContentEvidence ?? null;
  if (typeof integrationContentEvidence === 'string') {
    try { integrationContentEvidence = JSON.parse(integrationContentEvidence); } catch { integrationContentEvidence = null; }
  }
  integrationContentEvidence = integrationContentEvidence && typeof integrationContentEvidence === 'object'
    ? sanitizeProjectionJson(integrationContentEvidence)
    : null;
  // #4696 — a placeholder BASE_NO_REPORT stored in metadata.notes is a non-empty
  // string, so a plain `||` chain selects it and never falls through to the real
  // agent summary that lives on row.report_summary. Treat the placeholder (and
  // empty/whitespace) meta notes as "no note" so report_summary surfaces. Mirrors
  // the BASE_NO_REPORT handling at lines 983-984. Display-only; stored rows untouched.
  const _metaNote = (meta.notes || meta.completion_notes || '').toString().trim();
  const rawNotes = ((_metaNote && _metaNote !== BASE_NO_REPORT) ? _metaNote
                    : (row?.report_summary || '')).toString().trim();
  const reportIntegrity = completionReportIntegrity(row);
  const templateLeakNotes = reportIntegrity.templateResidue;
  return {
    id: row?.id ?? null,
    completionRegistrationId: row?.completion_registration_id ?? row?.completionRegistrationId ?? null,
    completionRegistration: meta.completion_registration === true || row?.completion_registration_id != null,
    publicationState: meta.resolved_publish_state || null,
    completionRegistrationSource: meta.completion_registration_source || null,
    completionRegistrationClaimedStatus: meta.completion_registration_claimed_status || null,
    authoritativeTerminalRecord: meta.authoritative_terminal_record || null,
    authoritativeTerminalSemantic: meta.authoritative_terminal_record?.semantic || null,
    number,
    originalPromptNumber: collisionIdentity?.originalPromptNumber || null,
    requestedPromptLabel: meta.requested_prompt_label ? String(meta.requested_prompt_label).replace(/^#/, '').trim().toLowerCase() : null,
    collisionReconciled: collisionIdentity?.collisionReconciled === true,
    status: String(row?.status || '').toLowerCase(),
    verdict: row?.verdict || null,
    verdictSource: row?.verdict_source || row?.verdictSource || 'inferred',
    // Honest-verdict-sources — a parallel, display-only field distinguishing
    // WHY a row reads 'inferred' above: the legacy verdict_source column
    // collapses several genuinely-different provenances (git-evidence-backed
    // settles included) down to 'inferred'; this is the un-collapsed,
    // canonical label (falls back to a rank-derived guess for rows written
    // before verdict_source_canonical existed). verdictSource above is left
    // untouched so no existing consumer's behavior changes.
    verdictSourceCanonical: deriveCanonicalVerdictSource(row) || row?.verdict_source || row?.verdictSource || 'inferred',
    model: row?.model || meta.model || null,
    complexity: meta.complexity || parseComplexityFromContent(row?.content) || null,
    costInputTokens: row?.costInputTokens ?? null,
    costOutputTokens: row?.costOutputTokens ?? null,
    notes: templateLeakNotes ? '' : rawNotes,
    completionNoteSource: meta.completionNoteSource || meta.completion_note_source || null,
    completionNoteStatus: meta.completionNoteStatus || meta.completion_note_status || null,
    notesTrusted: !templateLeakNotes,
    notesTemplateLeak: templateLeakNotes,
    reportIntegrity,
    date: isoTime(row?.completed_at || row?.updated_at || row?.started_at),
    content: row?.content || '',
    reportedCommitHash: row?.reported_commit_hash || row?.reportedCommitHash || null,
    commitVerifiedHash: row?.commit_verified_hash || row?.commitVerifiedHash || null,
    integrationContentState: row?.integration_content_state || row?.integrationContentState || null,
    integrationContentCheckedAt: row?.integration_content_checked_at || row?.integrationContentCheckedAt || null,
    integrationContentTargetRef: row?.integration_content_target_ref || row?.integrationContentTargetRef || null,
    integrationContentTargetHash: row?.integration_content_target_hash || row?.integrationContentTargetHash || null,
    integrationContentEvidence,
    implementationCompleteness: row?.implementation_completeness || row?.implementationCompleteness || null,
    missingScope: row?.missing_scope || row?.missingScope || null,
    verificationStatus: row?.verification_status || row?.verificationStatus || null,
    dimensionEvidence: row?.completion_dimension_evidence || null,
    integratedCommitHash: row?.integrated_commit_hash || row?.integratedCommitHash || null,
    integrationPushState: row?.integration_push_state || row?.integrationPushState || null,
    reportStatus: row?.report_status || row?.reportStatus || null,
    hasVerifiedOwnedTaskCommit: row?.has_verified_owned_task_commit === true
      || Number(row?.has_verified_owned_task_commit) === 1
      || row?.hasVerifiedOwnedTaskCommit === true,
    // #3505 not-shipped taxonomy signals (read-only; never affect ship-detection)
    expectedOutcome: String(row?.expected_outcome ?? meta.expected_outcome ?? '').toLowerCase() || null,
    outcomePaths: parseOutcomePaths(row?.outcome_paths ?? row?.outcomePaths ?? meta.outcome_paths ?? meta.outcomePaths ?? []),
    error: (row?.error ?? '').toString(),
    pushConfirmedAt: row?.push_confirmed_at || row?.pushConfirmedAt || null,
    pushRemote: row?.push_remote || row?.pushRemote || null,
    pushRef: row?.push_ref || row?.pushRef || null,
    pushError: row?.push_error || row?.pushError || null,
    startedAt: row?.started_at || null,
    createdAt: row?.created_at || null,
    completedAt: row?.completed_at || null,
    terminalReason,
    sandboxSessionId: row?.sandbox_session_id ?? row?.sandboxSessionId ?? null,
    // #3982 — fallback diagnostics (stamped on the ORIGINAL row by the #3980
    // trigger) so the git-ship projection path can render "✅ Shipped via fallback".
    // #4719 — visual-evidence warning persisted by finalization; surfaced as the
    // `missing_visual_evidence` projection flag so orbit_get_completions shows it.
    missingVisualEvidence: meta.missing_visual_evidence === true || meta.missingVisualEvidence === true,
    fallbackTo: meta.fallback_to ?? null,
    fallbackModel: meta.fallback_model ?? null,
    failureReason: meta.failureReason ?? null,
    resolvedProvider: meta.resolvedProvider ?? null,
    resolvedRunner: meta.resolvedRunner ?? null,
    outputFormat: meta.outputFormat ?? meta.output_format ?? null,
    fallbackProvider: meta.fallback_provider ?? null,
    sourceNode: collisionIdentity?.sourceNode || sourceNode,
  };
}

/**
 * #3505 — classify WHY a terminal row did not ship, deterministically (never an
 * LLM). Returns one of 'audit'|'auth-fail'|'never-ran'|'already-done', or null (genuine failure / work
 * not committed → keep the existing failed/partial status). Only meaningful for
 * a failed/partial row that produced NO qualifying tagged commit; ship-detection
 * is unchanged — this only labels the already-decided NOT-shipped case.
 * @param {object} row  a normalized prompt row (normalizePromptRow output)
 * @returns {('committed-local-unpushed'|'audit'|'auth-fail'|'never-ran'|'already-done'|null)}
 */
export function classifyNotShipped(row) {
  const status = String(row?.status || '').toLowerCase();

  const tr = row?.terminalReason || null;
  const trState = tr?.state ? String(tr.state) : '';

  // #3982 — git-objective terminal states from the stall-recovery path. These are
  // only ever set on a commit-less row, so they always render as a FAILED-family
  // label, never as a ship. Checked BEFORE the failed/partial gate because the row
  // status is 'failed' (the reason state is what distinguishes the two).
  if (trState === 'FAILED_RETRIED') return 'failed-retried';
  if (trState === 'STALLED_NO_COMMIT') return 'stalled-no-commit';
  if (trState === 'COMMITTED_LOCAL_UNPUSHED') return 'committed-local-unpushed';
  if (trState === 'COMPLETED_UNVERIFIED') return null;
  // #4850 — a completed AUDIT / declared no-commit run legitimately has no code
  // commit: its artifact (e.g. context/audits/audit-*.md) IS the deliverable. It
  // is a correct result, not a ghost. Classify it as the benign 'audit' kind
  // BEFORE the blanket completed→stalled rule below (which renders "❌ Failed —
  // stalled, no commit" and gets the row treated as a ghost ship). Mirrors the
  // failed/partial audit rule at the bottom of this function.
  if (status === 'completed' && row?.expectedOutcome === 'none') return 'audit';
  if (status === 'completed' && isNonCommitExpectedOutcome(row?.expectedOutcome)) return 'commitless-success';
  // #3982 — legacy/report ghost: ANY row stamped 'completed' that reached this
  // DB-only projection branch has, by construction, no qualifying #N commit (the
  // git-shipped numbers were already removed). It never actually shipped.
  if (status === 'completed') return 'stalled-no-commit';

  if (status !== 'failed' && status !== 'partial') return null;

  const errText = String(row?.error || '');
  const logTail = String(tr?.evidence?.logTail || '');
  const headline = String(tr?.headline || '');
  const notes = String(row?.notes || '');

  // 1) auth-fail — an explicit sign-in/credential error is the most actionable
  //    signal, so it wins even on an audit prompt (the real blocker is login).
  if (AUTH_FAIL_RE.test(`${errText}\n${logTail}\n${headline}`)) return 'auth-fail';

  // 2) never-ran — no spawn AND no captured run evidence at all. Conservative:
  //    any start time, persisted reason, error, or note means it DID run.
  const ran = !!row?.startedAt || !!trState || !!errText.trim() || !!notes.trim();
  if (!ran) return 'never-ran';

  // 3) audit — a declared no-commit outcome. A correct result, not a failure.
  if (row?.expectedOutcome === 'none') return 'audit';

  // 4) already-done — the agent reported the work was already present (no-op).
  if (ALREADY_DONE_RE.test(`${notes}\n${headline}`)) return 'already-done';

  // 5) genuine failure / uncommitted work — keep the existing status.
  return null;
}

/**
 * Pick the best intent row for a number: highest status rank, newest id on ties.
 */
function pickBestRow(rows) {
  let best = null;
  for (const r of rows) {
    if (!best) { best = r; continue; }
    const rRank = statusRank(r.status);
    const bRank = statusRank(best.status);
    const registrationWinsTie = rRank === bRank && r.completionRegistration && !best.completionRegistration;
    if (rRank > bRank || registrationWinsTie || (rRank === bRank && (r.id || 0) > (best.id || 0))) best = r;
  }
  return best;
}

function isAuthoritativeNegativeRow(row) {
  if (!row || !TERMINAL_NON_SHIP.has(String(row.status || '').toLowerCase())) return false;
  // Legacy inferred rows may be stale and remain eligible for the historical
  // Git reconciliation behavior. Explicit terminal records and verdict sources
  // are final: commit discovery is evidence, never a status upgrade.
  const source = String(row.verdictSource || '').toLowerCase();
  return row.completionRegistration === true
    || row.authoritativeTerminalRecord != null
    || row.status === 'superseded'
    || ['manual', 'agent_report', 'integration_evidence', 'git_truth_reconciler'].includes(source)
    || ['prompt-terminal-record', 'completion-registration'].includes(String(row.terminalReason?.source || '').toLowerCase());
}

function commitSubject(commit) {
  return String(commit?.message || '').split(/\r?\n/)[0].trim();
}

function secondaryCommit(c, label, suffix) {
  return {
    suffix,
    label,
    commit: c.hash,
    shortCommit: c.shortHash || String(c.hash || '').slice(0, 8),
    date: c.committedAt,
    author: c.author || null,
    message: commitSubject(c),
    chore: isBookkeepingCommit(c),
  };
}

function sameCommitRef(value, commit) {
  const ref = String(value || '').trim().toLowerCase();
  if (!ref) return false;
  const hash = String(commit?.hash || '').trim().toLowerCase();
  const shortHash = String(commit?.shortHash || '').trim().toLowerCase();
  return ref === hash || ref === shortHash || (!!hash && hash.startsWith(ref));
}

function pickBestRowForCommit(rows, commit) {
  const verified = (rows || []).filter(row => sameCommitRef(row?.commitVerifiedHash, commit));
  if (verified.length) return pickBestRow(verified);
  const matching = (rows || []).filter(row => sameCommitRef(row?.reportedCommitHash, commit));
  return pickBestRow(matching);
}

function rowsWithoutCommitRef(rows) {
  return (rows || []).filter(row => !String(row?.reportedCommitHash || '').trim());
}

function letterSuffix(index) {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(97 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

function collisionNumbersFor(number, count, byNumber) {
  const labels = [String(number)];
  const used = new Set();
  const base = String(number || '');
  if (/^\d+$/.test(base)) {
    const re = new RegExp(`^${base}([a-z]+)$`);
    for (const key of byNumber.keys()) {
      const m = String(key || '').match(re);
      if (m) used.add(m[1]);
    }
  }

  let i = 0;
  while (labels.length < count) {
    const suffix = letterSuffix(i++);
    const candidate = `${base}${suffix}`;
    if (used.has(suffix) || byNumber.has(candidate) || labels.includes(candidate)) continue;
    used.add(suffix);
    labels.push(candidate);
  }
  return labels;
}

function chronologicalCommitSort(a, b) {
  const timeDiff = msTime(a?.committedAt) - msTime(b?.committedAt);
  if (timeDiff) return timeDiff;
  return String(a?.hash || '').localeCompare(String(b?.hash || ''));
}

export function assignCollisionLabels(commitsForNumber) {
  const distinct = [];
  const seen = new Set();
  for (const commit of Array.isArray(commitsForNumber) ? commitsForNumber : []) {
    if (!commit || isBookkeepingCommit(commit)) continue;
    const hash = String(commit.hash || '').trim().toLowerCase();
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    distinct.push(commit);
  }
  const sorted = distinct.sort(chronologicalCommitSort);
  const parsedNumber = sorted.map(c => parsePromptNumber(c.message)).find(Boolean);
  const labels = collisionNumbersFor(parsedNumber || '', sorted.length, new Map());
  const out = new Map();
  for (let i = 0; i < sorted.length; i++) {
    out.set(String(sorted[i].hash || '').trim(), labels[i]);
  }
  return out;
}

function associateBookkeepingCommits(realCommits, choreCommits) {
  const buckets = new Map(realCommits.map(commit => [commit, []]));
  const chronologicalReal = [...realCommits].sort((a, b) => msTime(a.committedAt) - msTime(b.committedAt));

  for (const chore of choreCommits) {
    const choreTime = msTime(chore.committedAt);
    let target = null;
    for (const real of chronologicalReal) {
      const realTime = msTime(real.committedAt);
      if (realTime <= choreTime) target = real;
      else break;
    }
    if (!target) {
      target = chronologicalReal.reduce((best, real) => {
        if (!best) return real;
        const bestDistance = Math.abs(msTime(best.committedAt) - choreTime);
        const realDistance = Math.abs(msTime(real.committedAt) - choreTime);
        return realDistance < bestDistance ? real : best;
      }, null);
    }
    if (target) buckets.get(target).push(chore);
  }

  for (const [commit, chores] of buckets) {
    buckets.set(commit, chores.sort((a, b) => msTime(b.committedAt) - msTime(a.committedAt)));
  }
  return buckets;
}

function msTime(value) {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(t) ? t : 0;
}

function isoTime(value) {
  if (!value) return null;
  let raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)) raw = `${raw.replace(' ', 'T')}Z`;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function sanitizeProjectionText(value, { maxLength = 1000 } = {}) {
  return sanitizeCompletionNotes(redact(String(value ?? '')), { maxLength });
}

function sanitizeProjectionJson(value) {
  if (value == null) return null;
  if (typeof value === 'string') return sanitizeProjectionText(value, { maxLength: 4000 });
  if (Array.isArray(value)) return value.map(item => sanitizeProjectionJson(item));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = sanitizeProjectionJson(child);
    }
    return out;
  }
  return value;
}

function _buildNameAliasSet(slug, displayName) {
  const s = new Set();
  if (slug) s.add(String(slug).toLowerCase());
  if (displayName) s.add(String(displayName).toLowerCase());
  return s;
}

// Lowercase + collapse hyphens/underscores to spaces for bracket-tag comparison.
function _normTag(s) {
  return String(s || '').toLowerCase().replace(/[-_]/g, ' ').trim();
}

/**
 * Returns true when a commit message contains a "[PROJECT PROMPT #NNN]" tag
 * (both project name AND number inside the same bracket) where PROJECT does
 * not match any alias in aliasSet. Untagged commits, "[PROJECT] Prompt #NNN"
 * (number outside bracket), and own-project tags all return false (pass through).
 */
function _isForeignBracketTag(message, aliasSet) {
  if (!aliasSet || aliasSet.size === 0) return false;
  // Match "[PROJECTNAME PROMPT #NNN" — project + literal "PROMPT #" inside bracket.
  const m = String(message || '').match(/\[([A-Za-z][A-Za-z0-9 _-]*?)\s+PROMPT\s*#\d+/i);
  if (!m) return false;
  const tok = _normTag(m[1]);
  for (const alias of aliasSet) {
    if (_normTag(alias) === tok) return false; // own-project tag — keep
  }
  return true; // foreign project tag — skip
}

/**
 * Parse the integer base from a prompt number string. "1197a" → 1197, "380" → 380.
 * Returns null for unparseable input.
 */
function _numInt(numberStr) {
  const n = parseInt(String(numberStr || ''), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Returns true when n (an integer) falls within any [min, max] range pair.
 */
export function _isSuppressed(numberStr, ranges) {
  if (!ranges || !ranges.length) return false;
  const n = _numInt(numberStr);
  if (n === null) return false;
  for (const [min, max] of ranges) {
    if (n >= min && n <= max) return true;
  }
  return false;
}

/**
 * Apply a per-project renumber map to a parsed prompt number. Corrects numbers the
 * auto-numberer leaked from a foreign/old sequence (e.g. Image Studio's recraft fix
 * landed as #898 when it should be #246) WITHOUT rewriting git history — Orbit keys
 * its records off commit hashes, so a history rewrite would orphan the projection
 * cache, queue rows, and terminal reasons. Authored per project as
 * { "<wrong#>": "<right#>" } with lowercased number labels (suffixes allowed, e.g.
 * "2573a"). Unmapped numbers (and a null map) pass through unchanged.
 *
 * @param {string|null} number
 * @param {Record<string,string>|null} renumberMap
 * @returns {string|null}
 */
export function applyRenumber(number, renumberMap) {
  if (!number || !renumberMap) return number;
  const mapped = renumberMap[String(number).toLowerCase()];
  return (mapped == null || mapped === '') ? number : String(mapped).toLowerCase();
}

/**
 * THE CORE. Pure: builds an ordered (newest-first) projection from git commits
 * and DB prompt rows. No I/O, no Date.now (ordering uses commit/db timestamps).
 *
 * @param {object} args
 * @param {Array<{hash:string, shortHash?:string, committedAt:string, author?:string, message:string}>} args.commits  newest-first
 * @param {Array<object>} args.promptRows  raw DB rows from the prompts table
 * @param {string|null} [args.slug]              project slug — used to filter foreign "[PROJECT PROMPT #NNN]" tags
 * @param {string|null} [args.displayName]       project display name alias (e.g. "Reach" for slug "danceos")
 * @param {Array<[number,number]>|null} [args.suppressedRanges]  per-project suppressed number ranges [[min,max],…]
 * @param {Record<string,string>|null} [args.renumberMap]  per-project renumber map (correction ledger derived)
 * @param {Set<string>|null} [args.foreignCommitHashes]  commit hashes owned by another Orbit project — excluded entirely
 * @returns {Array<object>} projection entries, newest-first
 */
export function buildProjection(args = {}) {
  return withHeavyOp('buildProjection', () => _buildProjection(args));
}

function _buildProjection({ commits = [], promptRows = [], runAttributionRows = promptRows, ledgerClaims = null, slug = null, displayName = null, suppressedRanges = null, renumberMap = null, foreignCommitHashes = null } = {}) {
  const nameAliases = (slug || displayName) ? _buildNameAliasSet(slug, displayName) : null;
  const runIndex = indexRunIds(runAttributionRows, row => applyRenumber(normalizePromptRow(row).number, renumberMap));
  const attributionByCommit = new Map();
  // Explicit registrations may suffix a collision without rewriting the already-
  // completed commit subject. Join those commits by stable hash before falling
  // back to the subject tag, so a requested #567 can project as assigned #567b.
  const registeredNumberByCommit = new Map();
  for (const raw of promptRows) {
    if (raw?.completion_registration_id == null) continue;
    const hash = String(raw?.commit_verified_hash || raw?.reported_commit_hash || '').trim().toLowerCase();
    const label = String(raw?.prompt_number || '').trim().toLowerCase().replace(/^#/, '');
    if (hash && label) registeredNumberByCommit.set(hash, label);
  }

  // ── 1. Group git commits by parsed number; collect manual (unnumbered) ──
  // renumberMap is applied right after parse (before the suppressed-range check and
  // grouping) so a leaked number is corrected everywhere downstream — the DB join,
  // suppression test, and displayed number all see the corrected value.
  const byNumber = new Map();   // number → commit[]
  const manualCommits = [];     // commits with no parseable #NNN
  for (const c of commits) {
    const commitHash = String(c?.hash || '').trim().toLowerCase();
    const registeredNumber = registeredNumberByCommit.get(commitHash) || null;
    const subjectNumber = parsePromptNumber(c.message);
    const attribution = resolveRunAttribution(c.runIds, runIndex, applyRenumber(subjectNumber, renumberMap));
    if (c.runIds?.length) {
      if (foreignCommitHashes?.has(commitHash) || (nameAliases && _isForeignBracketTag(c.message, nameAliases))) continue;
      attributionByCommit.set(c, attribution);
      if (attribution.conflict) { manualCommits.push(c); continue; }
    }
    const parsedNumber = attribution.row ? attribution.number : (registeredNumber || subjectNumber);
    const collisionIdentity = reconcilePromptCollisionEntry({
      promptNumber: parsedNumber,
      sourceNode: c?.sourceNode || c?.source_node,
      description: titleFromMessage(c.message),
      commit: c?.hash,
    });
    const number = attribution.row ? attribution.number : applyRenumber(collisionIdentity?.number || parsedNumber, renumberMap);
    if (!number) { manualCommits.push(c); continue; }
    // Correction-ledger foreign-project exclusion: a commit recorded as owned by
    // another project (by hash) never appears in this project's feed.
    if (foreignCommitHashes && foreignCommitHashes.has(commitHash)) continue;
    // Skip commits tagged for a different project: "[ORBIT PROMPT #1646]" in
    // sivants-api's git history must not be minted as sivants-api #1646.
    if (nameAliases && _isForeignBracketTag(c.message, nameAliases)) continue;
    // Skip entries whose integer base falls within a per-project suppressed range.
    if (_isSuppressed(number, suppressedRanges)) continue;
    if (!byNumber.has(number)) byNumber.set(number, []);
    byNumber.get(number).push(c);
  }

  // ── 2. Group DB rows by number ──
  const dbByNumber = new Map(); // number → normalizedRow[]
  for (const raw of promptRows) {
    const r = normalizePromptRow(raw);
    if (!r.number) continue;
    r.number = applyRenumber(r.number, renumberMap);
    if (_isSuppressed(r.number, suppressedRanges)) continue;
    if (!dbByNumber.has(r.number)) dbByNumber.set(r.number, []);
    dbByNumber.get(r.number).push(r);
  }

  const entries = [];
  // When supplied by the runtime, this set is the allocator's durable claim
  // ledger.  Git is still ship truth, but an unclaimed #N must be visible for
  // operator action rather than silently projecting as ordinary history.
  const claimedNumbers = ledgerClaims == null ? null : new Set((ledgerClaims || [])
    .map(claim => String(claim?.canonical_number ?? claim?.canonicalNumber ?? claim?.assigned_number ?? claim?.assignedNumber ?? claim ?? '').replace(/^#/, '').trim().toLowerCase())
    .filter(Boolean));
  const shippedNumbers = new Set();
  const artifactEvidenceByNumber = new Map();

  // ── 3. Numbered git entries (ship-truth) ──
  for (const [number, group] of byNumber) {
    const dbRows = dbByNumber.get(number) || [];
    const distinct = [];
    const seenHashes = new Set();
    for (const c of group) {
      const key = String(c.hash || c.shortHash || '').toLowerCase();
      if (!key || seenHashes.has(key)) continue;
      seenHashes.add(key);
      distinct.push(c);
    }
    // Exclude chore/log commits before checking for duplicate-tag: a real code
    // commit + a "[vercel skip] chore: completion log" commit for the same prompt
    // number is NOT ambiguous — the chore commit is never the canonical ship.
    const distinctCode = distinct.filter(c => !isBookkeepingCommit(c) && (
      !isArtifactOnlyCommit(c) || dbRows.some(row => isImplementationCommitForRow(c, row))
    ));
    const artifactOnly = distinct.filter(c =>
      !isBookkeepingCommit(c)
      && isArtifactOnlyCommit(c)
      && !dbRows.some(row => isImplementationCommitForRow(c, row)));
    if (artifactOnly.length) {
      artifactEvidenceByNumber.set(number, [...artifactOnly].sort((a, b) => msTime(b.committedAt) - msTime(a.committedAt)));
    }
    // Suppression semantics: a prompt number has exactly one top-level entry.
    // When history contains repeated #N tags, keep the newest substantive ship
    // canonical and retain every older commit as secondary evidence. This avoids
    // re-minting synthetic #Nb/#Nc entries on every rebuild without deleting or
    // rewriting any git/markdown history.
    const suppressedDuplicateCount = Math.max(0, distinctCode.length - 1);

    // Rank: substantive (non-chore) commits first, then by newest committedAt.
    const ranked = [...group].sort((a, b) => {
      const aChore = distinctCode.includes(a) ? 0 : 1;
      const bChore = distinctCode.includes(b) ? 0 : 1;
      if (aChore !== bChore) return aChore - bChore;          // non-chore first
      return msTime(b.committedAt) - msTime(a.committedAt);    // newest first
    });
    const primary = ranked[0];
    // All commits for this number are chores (no real ship) → orphan phantom, drop.
    // Non-chore commits sort first, so primary being a chore means every commit is.
    if (!distinctCode.includes(primary)) continue;
    const attributedRowId = attributionByCommit.get(primary)?.row?.id;
    const best = (attributedRowId == null ? null : dbRows.find(row => row.id === attributedRowId))
      || pickBestRowForCommit(dbRows, primary)
      || pickBestRow(rowsWithoutCommitRef(dbRows))
      || pickBestRow(dbRows);
    if (authoritativeStopReport(best) || isAuthoritativeNegativeRow(best)) {
      artifactEvidenceByNumber.set(number, [primary, ...(artifactEvidenceByNumber.get(number) || [])]);
      continue;
    }
    shippedNumbers.add(number);

    const pushGitEntry = ({
      entryNumber,
      commit,
      row,
      secondary = [],
      isDuplicateTag = false,
      isCollisionSplit = false,
    }) => {
      const flags = [];
      if (!row) flags.push('no-db-row');
      if (claimedNumbers && !claimedNumbers.has(String(number).toLowerCase())) flags.push('unclaimed-git-prompt-number');
      // Git shipped a commit, so the displayed status is "completed" (ship-truth),
      // even if the DB's best row says cancelled/failed (stale first attempt).
      if (row && TERMINAL_NON_SHIP.has(row.status)) flags.push(`db-${row.status}-git-shipped`);
      if (secondary.length && !isDuplicateTag) flags.push('collision');
      if (isDuplicateTag) flags.push('suppressed-duplicate-tag');
      if (isCollisionSplit) flags.push('collision-split');
      // #4719 — UI-changing ship lacking visual evidence / specific skip reason.
      if (row?.missingVisualEvidence) flags.push('missing_visual_evidence');

      const rowNoteSource = row?.completionNoteSource || 'queue-report';
      // A git body is not a completion report. Never surface it as notes: it
      // is immutable, can be arbitrarily long, and has not been vetted for
      // durable completion context. Queue reports remain the sole fallback.
      let resolvedNotes = row?.notes || '';
      let fieldNotes = row?.notes
        ? buildFieldNotes({ text: row.notes, authorType: 'agent', authorName: rowNoteSource === 'deterministic_finalizer' ? 'Orbit' : (row.model || commit.author || null), source: rowNoteSource })
        : null;

      // #3982 — Loud fallback acknowledgement. When the winning #N row was retried via
      // a cross-provider fallback (the #3980 trigger stamped fallback_to + diagnostics
      // on it), surface that this shipped via fallback — in the completion entry notes,
      // not just internal logs — plus a flag the pipeline/completions UI keys on. The
      // commit still renders ✅ Shipped (a real #N commit landed); this only annotates
      // HOW it shipped.
      if (row?.fallbackTo) {
        const _origProvider = row.resolvedProvider || row.originalProvider || 'original provider';
        const _failureReason = row.failureReason || 'failure';
        const _fallbackProvider = row.fallbackProvider || row.fallbackModel || 'fallback';
        flags.push('shipped-via-fallback');
        const _viaFallbackLine = `✅ Shipped via fallback — ${_origProvider} ${_failureReason} → ${_fallbackProvider}`;
        resolvedNotes = resolvedNotes ? `${_viaFallbackLine}\n\n${resolvedNotes}` : _viaFallbackLine;
        fieldNotes = buildFieldNotes({ text: resolvedNotes, authorType: 'agent', authorName: row.model || commit.author || null, source: 'queue-report' });
      }

      const normalized = resolveQueueFinalizationEvidence({
        row,
        status: 'completed',
        terminalReason: row?.terminalReason || null,
        commit: commit.hash,
        commitRecord: commit,
        expectedOutcome: row?.expectedOutcome || null,
        hasImplementationCommit: true,
        evidenceSource: 'git-commit',
        source: 'projection',
      });
      const notShippedKind = normalized.finalState === 'COMMITTED_LOCAL_UNPUSHED'
        ? 'committed-local-unpushed'
        : null;
      if (notShippedKind) flags.push(`not-shipped-${notShippedKind}`);

      if (!String(resolvedNotes || '').trim()) {
        const deterministic = buildDeterministicCompletionNote({
          status: normalized.status,
          finalState: normalized.finalState,
          commitHash: commit.hash,
          changedFiles: commitTouchedFiles(commit),
          terminalReason: normalized.terminalReason,
          expectedOutcome: row?.expectedOutcome || null,
          category: normalized.displayStatus,
        });
        if (deterministic.completionNote) {
          flags.push('deterministic-note');
          resolvedNotes = deterministic.completionNote;
          fieldNotes = buildFieldNotes({
            text: resolvedNotes,
            authorType: 'agent',
            authorName: 'Orbit',
            source: deterministic.completionNoteSource,
          });
        }
      }

      entries.push({
        number: entryNumber,
        description: titleFromMessage(commit.message),
        status: normalized.status,
        finalState: normalized.finalState,
        notShippedKind,
        commit: commit.hash,
        shortCommit: commit.shortHash || String(commit.hash || '').slice(0, 8),
        date: commit.committedAt,
        model: row?.model || null,
        complexity: row?.complexity || null,
        source: 'orbit-prompt',
        sourceNode: row?.sourceNode || null,
        notes: resolvedNotes,
        verdict: row?.verdict || null,
        implementationCompleteness: row?.implementationCompleteness || null,
        missingScope: row?.missingScope || null,
        verificationStatus: row?.verificationStatus || null,
        integratedCommitHash: row?.integratedCommitHash || null,
        integrationPushState: row?.integrationPushState || null,
        pushConfirmedAt: row?.pushConfirmedAt || null,
        reportStatus: row?.reportStatus || null,
        reportSummary: row?.notes || null,
        reportIntegrity: row?.reportIntegrity || null,
        fieldNotes,
        author: commit.author || null,
        queueRowId: row?.id || null,
        ...(row?.requestedPromptLabel ? { requestedPromptLabel: row.requestedPromptLabel } : {}),
        reportedCommitHash: row?.reportedCommitHash || null,
        commitVerifiedHash: row?.commitVerifiedHash || null,
        integrationContentState: row?.integrationContentState || null,
        integrationContentCheckedAt: row?.integrationContentCheckedAt || null,
        integrationContentTargetRef: row?.integrationContentTargetRef || null,
        integrationContentTargetHash: row?.integrationContentTargetHash || null,
        integrationContentEvidence: row?.integrationContentEvidence || null,
        changedFiles: commitTouchedFiles(commit),
        costInputTokens: row?.costInputTokens ?? null,
        costOutputTokens: row?.costOutputTokens ?? null,
        sandboxSessionId: row?.sandboxSessionId || null,
        createdAt: row?.createdAt || null,
        completedAt: row?.completedAt || null,
        terminalReason: normalized.terminalReason,
        verdictSource: row?.verdictSource || 'inferred',
        verdictSourceCanonical: row?.verdictSourceCanonical || row?.verdictSource || 'inferred',
        originalTerminalReason: normalized.originalTerminalReason,
        finalizationRepair: normalized.repaired ? {
          source: normalized.repairSource,
          originalTerminalReason: normalized.originalTerminalReason,
        } : null,
        expectedOutcome: row?.expectedOutcome || 'commit',
        hasImplementationCommit: true,
        flags,
        secondary,
        duplicateTagConflict: null,
        suppressedDuplicateCount,
        ...(isCollisionSplit ? { collisionBaseNumber: number } : {}),
      });
    };

    const secondary = ranked.slice(1).map((c, i) => secondaryCommit(c, `#${number}~${i + 1}`, i + 1));
    pushGitEntry({
      entryNumber: number,
      commit: primary,
      row: best,
      secondary,
      isDuplicateTag: suppressedDuplicateCount > 0,
    });
  }

  // ── 4. DB-only entries — terminal status, NO git commit for that number ──
  for (const [number, rows] of dbByNumber) {
    if (shippedNumbers.has(number)) continue; // already covered by a git ship
    const best = pickBestRow(rows);
    if (!best) continue;
    // Only surface genuinely terminal rows (failed/partial/cancelled, or a
    // completed-but-uncommitted "ghost"). Skip non-terminal (pending/running).
    const isTerminal = TERMINAL_NON_SHIP.has(best.status) || best.status === 'completed';
    if (!isTerminal) continue;
    const verifiedOwnedShip = !!best.commitVerifiedHash
      && best.hasVerifiedOwnedTaskCommit
      && String(best.reportStatus || '').trim().toLowerCase() === 'shipped';
    const manualShipped = best.verdictSource === 'manual'
      && String(best.reportStatus || '').trim().toLowerCase() === 'shipped'
      && String(best.terminalReason?.state || '').trim().toUpperCase() === 'SHIPPED';
    const authoritativeShipped = verifiedOwnedShip || manualShipped;
    const flags = verifiedOwnedShip
      ? ['verified-owned-task-commit']
      : (manualShipped ? ['manual-resolution'] : ['no-commit']);
    const artifactEvidence = artifactEvidenceByNumber.get(number) || [];
    const primaryArtifactEvidence = artifactEvidence[0] || null;
    if (primaryArtifactEvidence) {
      if (isArtifactOnlyCommit(primaryArtifactEvidence)) {
        flags.push('artifact-only-commit', 'no-implementation-files');
        if (authoritativeStopReport(best)) flags.push('stopped-before-implementation');
      } else {
        flags.push('projection-conflict');
      }
    }
    // #3505 — classify the not-shipped REASON deterministically. The raw machine
    // `status` is left untouched (failed/partial) so no status-gated view (e.g.
    // the Pipeline) ever drops the row; the distinct label rides on
    // notShippedKind, which the display layer (statusToDisplay / the terminal
    // pill) keys on. Ship-detection is unchanged — this only labels NOT-shipped.
    const notShippedKind = authoritativeShipped ? null : classifyNotShipped(best);
    // #4850 — 'completed-no-commit' is the GHOST-ship signal (runner-reliability,
    // powers ghost-rate warnings + the ghosts filter). A benign audit / declared
    // no-commit completion is NOT a ghost — its artifact is the deliverable — so it
    // must not carry the ghost flag, or the pipeline treats it as a failed no-commit
    // ship and demotes it out of the normal history view.
    if (!authoritativeShipped && best.status === 'completed'
        && best.terminalReason?.state !== 'COMPLETED_UNVERIFIED'
        && notShippedKind !== 'audit'
        && !isNonCommitExpectedOutcome(best.expectedOutcome)) {
      flags.push('completed-no-commit'); // ghost ship
    }
    if (notShippedKind) flags.push(`not-shipped-${notShippedKind}`);
    // #4719 — carry the visual-evidence warning onto the no-commit entry too.
    if (best.missingVisualEvidence) flags.push('missing_visual_evidence');
    const notePrefix = artifactOnlyNotePrefix(
      flags,
      best.expectedOutcome,
      primaryArtifactEvidence
        ? [...commitTouchedFiles(primaryArtifactEvidence), ...best.outcomePaths]
        : best.outcomePaths,
    );
    const notes = [notePrefix, best.notes || ''].filter(Boolean).join('\n\n');
    const normalized = isAuthoritativeNegativeRow(best)
      ? {
          status: best.status,
          finalState: String(best.terminalReason?.state || best.status).toUpperCase().replace(/-/g, '_'),
          terminalReason: best.terminalReason || {
            state: String(best.status).toUpperCase().replace(/-/g, '_'),
            headline: `${best.status} — authoritative terminal record`,
            evidence: { source: best.completionRegistration ? 'completion-registration' : 'queue-row' },
          },
        }
      : resolveQueueFinalizationEvidence({
      row: best,
      status: best.status,
      terminalReason: best.terminalReason || null,
      commit: verifiedOwnedShip ? best.commitVerifiedHash : null,
      expectedOutcome: best.expectedOutcome || null,
      hasImplementationCommit: authoritativeShipped,
      hasVerifiedOwnedTaskCommit: verifiedOwnedShip,
      report: {
        status: best.reportStatus || null,
        verifiedCommit: best.commitVerifiedHash || null,
      },
      evidenceSource: 'queue-row',
      source: 'queue-stub',
      });
    if (best.completionRegistration) {
      flags.push('completion-registration');
      if (!['canonical-finalization', 'isolated-worktree-integration', 'git-reconciler'].includes(
        String(best.completionRegistrationSource || '').toLowerCase(),
      )) flags.push('external-completion');
    }
    if (best.authoritativeTerminalSemantic === 'external') flags.push('external-completion');
    entries.push({
      number,
      description: cleanDescription(sanitizeProjectionText(best.content.split(/\r?\n/)[0], { maxLength: 240 })) || `(${best.status} — no commit)`,
      status: normalized.status || best.status,
      finalState: normalized.finalState,
      notShippedKind: notShippedKind || null,
      commit: verifiedOwnedShip ? best.commitVerifiedHash : (primaryArtifactEvidence?.hash || best.reportedCommitHash || null),
      shortCommit: verifiedOwnedShip
        ? String(best.commitVerifiedHash).slice(0, 8)
        : (primaryArtifactEvidence?.shortHash || (primaryArtifactEvidence?.hash ? String(primaryArtifactEvidence.hash).slice(0, 8) : null) || (best.reportedCommitHash ? String(best.reportedCommitHash).slice(0, 8) : null)),
      date: primaryArtifactEvidence?.committedAt || best.date,
      model: best.model || null,
      complexity: best.complexity || null,
      source: best.completionRegistration ? 'orbit-prompt' : 'queue-stub',
      sourceNode: best.sourceNode || null,
      notes,
      verdict: best.verdict || null,
      implementationCompleteness: best.implementationCompleteness || null,
      missingScope: best.missingScope || null,
      verificationStatus: best.verificationStatus || null,
      integratedCommitHash: best.integratedCommitHash || null,
      integrationPushState: best.integrationPushState || null,
      pushConfirmedAt: best.pushConfirmedAt || null,
      reportStatus: best.reportStatus || null,
      reportSummary: best.reportIntegrity?.safeSummary ?? best.notes ?? null,
      reportIntegrity: best.reportIntegrity || null,
      fieldNotes: buildFieldNotes({ text: notes, authorType: 'agent', authorName: best.model || null, source: 'queue-report' }),
      author: null,
      queueRowId: best.id || null,
      ...(best.completionRegistration ? { completionRegistrationId: best.completionRegistrationId,
        publicationState: best.publicationState, requestedPromptLabel: best.requestedPromptLabel || null } : {}),
      reportedCommitHash: best.reportedCommitHash || null,
      commitVerifiedHash: best.commitVerifiedHash || null,
      integrationContentState: best.integrationContentState || null,
      integrationContentCheckedAt: best.integrationContentCheckedAt || null,
      integrationContentTargetRef: best.integrationContentTargetRef || null,
      integrationContentTargetHash: best.integrationContentTargetHash || null,
      integrationContentEvidence: best.integrationContentEvidence || null,
      costInputTokens: best.costInputTokens ?? null,
      costOutputTokens: best.costOutputTokens ?? null,
      sandboxSessionId: best.sandboxSessionId || null,
      createdAt: best.createdAt || null,
      completedAt: best.completedAt || null,
      terminalReason: normalized.terminalReason || best.terminalReason || null,
      verdictSource: best.verdictSource || 'inferred',
      verdictSourceCanonical: best.verdictSourceCanonical || best.verdictSource || 'inferred',
      completionSemantics: best.authoritativeTerminalSemantic || (best.completionRegistration
        ? (flags.includes('external-completion') ? 'external' : 'registered')
        : (notShippedKind === 'commitless-success' || notShippedKind === 'audit' ? 'commitless-success' : best.status)),
      expectedOutcome: best.expectedOutcome || null,
      hasImplementationCommit: authoritativeShipped,
      hasVerifiedOwnedTaskCommit: verifiedOwnedShip,
      flags,
      changedFiles: primaryArtifactEvidence ? commitTouchedFiles(primaryArtifactEvidence) : [],
      secondary: artifactEvidence.slice(1).map((c, i) => secondaryCommit(c, `#${number}~artifact${i + 2}`, i + 1)),
      duplicateTagConflict: null,
    });
  }

  // ── 5. Manual entries — commits with no parseable #NNN ──
  for (const c of manualCommits) {
    const conflict = attributionByCommit.get(c)?.conflict;
    entries.push({
      number: null,
      description: titleFromMessage(c.message),
      status: 'manual',
      commit: c.hash,
      shortCommit: c.shortHash || c.hash.slice(0, 8),
      date: c.committedAt,
      model: null,
      complexity: null,
      source: 'manual',
      sourceNode: null,
      // Untagged commit bodies are not completion reports. Their identity
      // remains available through commit/date/author, but their free-form body
      // must not be broadcast to every completion lookup as trusted notes.
      notes: conflict || null,
      fieldNotes: conflict ? buildFieldNotes({ text: conflict, authorType: 'agent', authorName: 'Orbit', source: 'git' }) : null,
      author: c.author || null,
      queueRowId: null,
      flags: conflict ? ['projection-conflict'] : [],
      secondary: [],
      duplicateTagConflict: null,
    });
  }

  // ── 6. Order newest-first by entry date, then prompt number to prevent flicker ──
  entries.sort((a, b) => {
    const timeDiff = msTime(b.date) - msTime(a.date);
    if (timeDiff) return timeDiff;
    return comparePromptNumbersDesc(a.number, b.number);
  });
  return mergeSuffixedNotesIntoBase(filterGitOnlyPromptNumberOutliers(entries));
}

/**
 * Mirror queue.js's mint-side densest-run selection for display entries. DB-backed
 * rows remain authoritative even when their number is outside the selected run;
 * only git-only numbered entries are suppressed.
 *
 * @param {Array<object>} entries
 * @returns {Array<object>}
 */
function filterGitOnlyPromptNumberOutliers(entries) {
  const numbers = [...new Set(entries
    .map(entry => _numInt(entry?.number))
    .filter(number => Number.isInteger(number) && number > 0))]
    .sort((a, b) => a - b);

  // Empty and clean projects have no outlier boundary, so preserve today's
  // projection array and entries exactly.
  if (numbers.length < 2) return entries;

  const runs = [];
  let run = [numbers[0]];
  for (let i = 1; i < numbers.length; i++) {
    if (numbers[i] - numbers[i - 1] > PROMPT_NUMBER_OUTLIER_GAP) {
      runs.push(run);
      run = [];
    }
    run.push(numbers[i]);
  }
  runs.push(run);
  if (runs.length === 1) return entries;

  // Match the mint-side SQL: most DISTINCT members first, then higher MAX.
  runs.sort((a, b) => b.length - a.length || b[b.length - 1] - a[a.length - 1]);
  const realRun = new Set(runs[0]);
  return entries.filter(entry => {
    const number = _numInt(entry?.number);
    return number === null || entry.queueRowId != null || realRun.has(number);
  });
}

function mergeSuffixedNotesIntoBase(entries) {
  const baseMap = new Map();
  const toRemove = new Set();

  for (let i = 0; i < entries.length; i++) {
    const numStr = String(entries[i]?.number || '');
    if (/^\d+$/.test(numStr)) baseMap.set(numStr, i);
  }

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const numStr = String(e?.number || '');
    if ((e?.flags || []).includes('collision-split')) continue;
    const m = numStr.match(/^(\d+)[a-z]+$/);
    if (!m) continue;
    const baseIdx = baseMap.get(m[1]);
    if (baseIdx == null) continue;
    const base = entries[baseIdx];
    const baseNotes = String(base?.notes || '').trim();
    const suffixNotes = String(e?.notes || '').trim();
    // A template-residue base already received its deterministic fallback. A
    // historical "notes workaround" suffix is neither a second completion nor
    // authoritative notes, so suppress it without copying its commit body.
    if (base?.reportIntegrity?.templateResidue === true) {
      toRemove.add(i);
      continue;
    }
    if (
      suffixNotes
      && suffixNotes !== BASE_NO_REPORT
      && (!baseNotes || baseNotes === BASE_NO_REPORT)
    ) {
      entries[baseIdx] = { ...base, notes: suffixNotes, fieldNotes: e.fieldNotes || buildFieldNotes({ text: suffixNotes }) };
      toRemove.add(i);
    }
  }

  return entries.filter((_, i) => !toRemove.has(i));
}

function comparePromptNumbersDesc(a, b) {
  const av = String(a || '');
  const bv = String(b || '');
  const ai = parseInt(av, 10);
  const bi = parseInt(bv, 10);
  if (Number.isFinite(ai) && Number.isFinite(bi) && ai !== bi) return bi - ai;
  return bv.localeCompare(av, undefined, { numeric: true, sensitivity: 'base' });
}

// ---------------------------------------------------------------------------
// Gatherers (thin I/O shells around the pure core)
// ---------------------------------------------------------------------------

/**
 * Sync git is forbidden on the main event loop (#6512). Use
 * {@link fetchGitCommitsAsync}, which runs `git log` in the worker pool.
 */
export function fetchGitCommits() {
  throw new Error('fetchGitCommits cannot run git on the main thread; use fetchGitCommitsAsync');
}

/**
 * Async, non-blocking variant of {@link fetchGitCommits}. `git log` runs in
 * the `runGitInWorker` pool so the main event loop never waits on the
 * subprocess. Resolves [] on error.
 *
 * @param {string} projectPath
 * @param {object} [opts]
 * @param {number} [opts.limit=500]
 * @param {string|null} [opts.sinceRef=null]
 * @param {string} [opts.label='git-history-read'] diagnostic Git executor owner
 * @returns {Promise<Array<{hash, shortHash, committedAt, author, message}>>}
 */
export async function fetchGitCommitsAsync(projectPath, {
  limit = PROJECTION_COMMIT_WINDOW,
  sinceRef = null,
  label = 'git-history-read',
  subsystem = 'completion-projection',
  attempt = null,
  freshness = null,
  maxAgeMs = null,
  serviceClass = undefined,
  coalesce = true,
} = {}) {
  try {
    // #7188 — settlement reconciliation asked for this same history once per
    // candidate row. The window is identical for every row of a project, so the
    // read is taken once and shared; an Orbit-side commit, merge or push
    // invalidates it immediately, and the class ceiling bounds how long an
    // external commit can go unseen.
    const read = args => observeGitRead({
      cwd: projectPath,
      args,
      subsystem,
      attempt,
      operationLabel: label,
      evidenceClass: GIT_EVIDENCE_CLASSES.COMMIT_HISTORY,
      ref: sinceRef || 'HEAD',
      freshness,
      maxAgeMs,
      serviceClass,
      coalesce,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 64 * 1024 * 1024,
      label,
      ...(process.platform === 'win32' && { windowsHide: true }),
    });
    const [history, taggedMerges] = await Promise.all([
      read(_gitLogArgs(limit, sinceRef)),
      read(_gitLogArgs(limit, sinceRef, { taggedMerges: true })),
    ]);
    const result = history.value;
    if (taggedMerges.value?.status !== 0) throw new Error('Could not read merge history');
    let commits;
    if (result?.status === 0) {
      commits = takeSubstantiveCommitWindow(_parseGitLog(result.stdout), limit);
    } else if (/not compiled with USE_LIBPCRE|support for .*P(?:erl|CRE).*not compiled/i.test(result?.stderr || '')) {
      // Apple Git can lack PCRE. Keep subject-only filtering and the same substantive
      // commit budget by paging over one immutable commit, including for sinceRef.
      const head = (await read(['rev-parse', '--verify', 'HEAD'])).value;
      if (head?.status !== 0 || !/^[0-9a-f]{40,64}$/.test(head.stdout.trim())) throw new Error('Could not resolve HEAD');
      commits = [];
      for (let skipped = 0; commits.length < limit; skipped += limit) {
        const args = _gitLogArgs(limit, sinceRef, { portable: true, head: head.stdout.trim(), skipped });
        const page = (await read(args)).value;
        if (page?.status !== 0) throw new Error('Could not read commit history');
        const rows = _parseGitLog(page.stdout);
        commits.push(...takeSubstantiveCommitWindow(rows, limit - commits.length));
        if (rows.length < limit) break;
      }
    } else throw new Error('Could not read commit history');
    const merges = _parseGitLog(taggedMerges.value.stdout).filter(commit => commit.runIds.length && !isBookkeepingCommit(commit));
    return merges.length
      ? [...merges, ...commits].sort((a, b) => msTime(b.committedAt) - msTime(a.committedAt)).slice(0, limit)
      : commits;
  } catch {
    const failed = [];
    Object.defineProperty(failed, 'fetchFailed', { value: true });
    return failed;
  }
}

function _gitLogArgs(limit, sinceRef, { taggedMerges = false, portable = false, head = 'HEAD', skipped = 0 } = {}) {
  // Git applies max-count after grep/path filtering. That makes `limit` a
  // substantive-commit budget even when thousands of completion-log and
  // [orbit-auto] commits sit between real prompt commits. The projection still
  // receives at most N commits; traversal/output stay in the git subprocess.
  const args = ['log', `-n${limit}`, '--regexp-ignore-case'];
  // Historical merges were excluded. Read only merge candidates that may carry
  // the new trailer, keeping the existing non-merge history window intact.
  if (taggedMerges) {
    args.push('--merges', '--full-history', '--diff-merges=first-parent', `--grep=^${RUN_ID_TRAILER}:`);
  } else if (portable) {
    args.push('--no-merges', `--skip=${skipped}`);
  } else args.push(
    '--no-merges', '--perl-regexp', '--invert-grep',
    // \A anchors each filter to the commit subject. A substantive subject must
    // not disappear merely because its explanatory body mentions bookkeeping.
    '--grep=\\A[^\\r\\n]*\\[orbit-auto\\]',
    '--grep=\\A\\s*(?:\\[[^\\]]+\\]\\s*)?chore(?:\\([^)]+\\))?:',
    '--grep=\\A[^\\r\\n]*completion[_ -]log',
    '--grep=\\A\\s*MCP:',
    '--grep=\\A[^\\r\\n]*de-?mojibake',
  );
  args.push(`--format=${GIT_LOG_FORMAT}`, '--name-only');
  if (sinceRef) args.push(`${sinceRef}..${head}`);
  else if (portable) args.push(head);
  // Excluding completion-log paths makes log-only commits disappear while a
  // mixed source+log commit remains eligible and reports only substantive files.
  args.push('--', '.', ':(exclude,icase,glob)*completion_log*', ':(exclude,icase,glob)**/*completion_log*');
  return args;
}

function _splitGitBodyAndFiles(value) {
  const text = String(value || '').replace(/[\r\n]+$/, '');
  const parts = text.split(/\r?\n\s*\r?\n/);
  const last = (parts[parts.length - 1] || '').trim();
  const fileLines = last.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const looksLikeFileList = fileLines.length > 0
    && fileLines.every(line => !/^\w[-\w]*-by:/i.test(line) && !/^[-*]\s/.test(line));
  if (!looksLikeFileList) return { body: text.trim(), files: [] };
  return {
    body: parts.slice(0, -1).join('\n\n').trim(),
    files: fileLines,
  };
}

function _parseGitLog(stdout) {
  const out = [];
  for (const rec of String(stdout).split(GIT_RECORD_SEP)) {
    const t = rec.replace(/^[\s\r\n]+/, '');
    if (!t.trim()) continue;
    const [hash = '', shortHash = '', committedAt = '', author = '', message = '', runIdField = '', body = ''] = t.split(GIT_FIELD_SEP);
    if (hash.trim()) {
      const bodyAndFiles = _splitGitBodyAndFiles(body);
      out.push({
        hash: hash.trim(),
        shortHash: shortHash.trim(),
        committedAt: committedAt.trim(),
        author: author.trim(),
        message: message.trim(),
        runIds: parseRunIds(runIdField),
        body: bodyAndFiles.body,
        files: bodyAndFiles.files,
      });
    }
  }
  return out;
}

/**
 * Runtime convenience: gather git + DB and build the projection. The DB read is
 * injected (`getPromptRows`) so this module never opens its own SQLite driver —
 * the server passes a function backed by its existing better-sqlite3 handle
 * (dual-runtime gotcha: never top-level import a native sqlite driver here).
 *
 * @param {string} slug
 * @param {object} opts
 * @param {string} opts.projectPath
 * @param {(project:string)=>Array<object>} opts.getPromptRows
 * @param {Array} [opts.commits]  pre-fetched commits (incremental path); else fetched here
 * @param {number} [opts.limit=500]
 * @param {string|null} [opts.sinceRef]
 * @returns {Array<object>} projection entries
 */
export async function buildCompletionProjection(slug, { projectPath, getPromptRows, getPromptNumberClaims = null, displayName = null, suppressedRanges = null, commits = null, limit = PROJECTION_COMMIT_WINDOW, sinceRef = null } = {}) {
  const gitCommits = commits || await fetchGitCommitsAsync(projectPath, { limit, sinceRef, label: 'projection-build-history' });
  const promptRows = typeof getPromptRows === 'function' ? (getPromptRows(slug) || []) : [];
  const ledgerClaims = typeof getPromptNumberClaims === 'function' ? (getPromptNumberClaims(slug) || []) : null;
  return buildProjection({ commits: gitCommits, promptRows, ledgerClaims, slug, displayName, suppressedRanges });
}

// ---------------------------------------------------------------------------
// View mapping — projection entry → the shape the dashboard renders
// ---------------------------------------------------------------------------

/**
 * Map a canonical projection status to the emoji+label form the dashboard's
 * _compStatusKind / _completionStatusLabelFromEntry helpers key on. They match
 * on emoji OR the keywords shipped/partial/failed/cancelled — a bare
 * "completed" would render as "unknown", so completed → "✅ Shipped".
 */
export function statusToDisplay(status) {
  switch (String(status || '').toLowerCase()) {
    case 'completed_unverified': return 'Completed - unverified';
    case 'committed-local-unpushed': return '⚠️ Committed Locally';
    case 'completed': return '✅ Shipped';
    case 'partial':   return '⚠️ Partial implementation';
    case 'failed':    return '❌ Failed';
    case 'cancelled': return '🚫 Cancelled';
    case 'superseded': return '⏭ Superseded';
    case 'commitless-success': return '✅ Completed — no commit expected';
    case 'external': return '🔗 External completion';
    // #3505 not-shipped taxonomy — plain-English copy, no internal slugs. Each
    // uses a distinct emoji the dashboard status helpers key on so the four
    // cases never collapse back into one ambiguous "Partial".
    case 'audit':        return '📋 Audit — no commit expected';
    case 'auth-fail':    return '🔑 Sign-in needed';
    case 'never-ran':    return '💤 Didn’t run';
    case 'already-done': return '✔️ Already done — no change';
    // #3982 — git-objective terminal states. Both carry the ❌ emoji and the
    // 'failed' keyword so the dashboard status helpers classify them as failures
    // (never as a ship). A dead/no-commit run is NEVER ✅ Shipped.
    case 'failed-retried':    return '❌ Failed — retried via fallback';
    case 'stalled-no-commit': return '❌ Failed — stalled, no commit';
    default:          return ''; // manual / unknown — UI shows no status chip
  }
}

/**
 * Does this entry carry explicit evidence that the run FAILED or was cancelled?
 * Used to stop a "completed — unverified" fallback verdict from overriding a
 * known-failed record (#6519). Deliberately reads only explicit signals — a
 * missing status is absence of evidence, not evidence of failure.
 * @param {object} entry
 * @returns {boolean}
 */
export function hasFailureEvidence(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const status = String(entry.status || '').toLowerCase();
  if (status.includes('fail') || status.includes('cancel') || status.includes('supersed')
    || status.includes('❌') || status.includes('🚫') || status.includes('⏭')) return true;
  const finalState = String(entry.finalState || '').toUpperCase();
  if (['FAILED', 'CANCELLED', 'SUPERSEDED', 'STALLED_NO_COMMIT', 'FAILED_RETRIED'].includes(finalState)) return true;
  const kind = String(entry.notShippedKind || '').toLowerCase();
  if (kind === 'failed' || kind === 'cancelled') return true;
  return false;
}

/**
 * Number lookup predicate for orbit_get_completions({number}). Matches the
 * assigned label OR the label the registrant requested, so a collision-suffixed
 * registration (assigned 8002a, requested 8002) still answers a lookup of 8002.
 */
export function completionEntryMatchesNumber(entry, needle) {
  const norm = (v) => String(v ?? '').replace(/^#/, '').trim().toLowerCase();
  const want = norm(needle);
  if (!want) return false;
  return norm(entry?.number) === want || norm(entry?.requestedPromptLabel) === want;
}

/**
 * Convert a projection entry to the dashboard's completion-entry shape. Pure.
 * Keeps every field the renderer consumes (parser-compatible) and carries the
 * new git-as-source fields (source, secondary, flags) through for the UI hooks.
 * @param {object} e projection entry
 * @returns {object} view entry
 */
export function toViewEntry(e) {
  // #4676 — an entry already resolved to SHIPPED (a git-attributed prompt, or a
  // queue-stub the cache enrich promoted off a persisted SHIPPED verdict) IS a
  // ship. Without this the view mapper re-runs the resolver with the queue-stub's
  // hasImplementationCommit=false and, for an expected_outcome=commit prompt, re-
  // demotes it to Failed — the #4658/#4643 "renders Failed in History" bug. The
  // finalState/terminalReason are the resolver's own authoritative output, so
  // honouring them here keeps this surface consistent with the projection entry.
  const alreadyShipped = ['SHIPPED', 'COMPLETED'].includes(String(e.finalState || '').toUpperCase())
    || ['SHIPPED', 'COMPLETED'].includes(String(e.terminalReason?.state || '').toUpperCase());
  const normalized = e.completionRegistrationId != null && isAuthoritativeNegativeRow(e)
    ? e : resolveQueueFinalizationEvidence({
    row: e,
    status: e.status,
    terminalReason: e.terminalReason || null,
    commit: e.commit || null,
    commitRecord: {
      shortHash: e.shortCommit || null,
      message: e.description || '',
    },
    expectedOutcome: e.expectedOutcome || null,
    hasImplementationCommit: e.hasImplementationCommit === true || alreadyShipped,
    evidenceSource: e.source || 'projection-entry',
    source: 'view',
  });
  const terminalReason = normalized.terminalReason || null;
  const terminalState = String(terminalReason?.state || '').toUpperCase();
  // #6519 — COMPLETED_UNVERIFIED is a verdict of last resort: it means "a record
  // exists but carries no outcome evidence". When the entry DOES carry failure
  // evidence it must never be overridden into a completed-shaped verdict. Doing
  // so produced the contradictory HereForIt #1598 card — "Status: Failed,
  // Verdict: Completed — unverified, State: Failed" — and let a failed run be
  // counted in the completed-unverified bucket. Failed stays Failed.
  const failureEvidence = hasFailureEvidence(e) || hasFailureEvidence(normalized);
  const displayStatusKey = terminalState === 'ALREADY_DONE'
    ? 'already-done'
    : (terminalState === 'COMPLETED_UNVERIFIED' && !failureEvidence)
      ? 'completed_unverified'
      : (e.notShippedKind || normalized.status || e.status);
  const displaySummary = deriveDisplaySummary({
    notes: e.notes,
    fieldNotes: e.fieldNotes,
    flags: e.flags,
    finalState: normalized.finalState || e.finalState,
    commit: e.commit,
    shortCommit: e.shortCommit,
  });
  const commitDisplay = resolvePromptCommitDisplay({
    ...e,
    // Artifact-only commits were read from canonical Git history and are safe
    // to display as evidence even though they are deliberately not treated as
    // the prompt's verified implementation commit.
    promptRowPresent: e.queueRowId != null && !(e.flags || []).includes('artifact-only-commit'),
    canonicalGitHash: e.commit,
  });
  return {
    ...completionDimensionProjection({ ...e, verdict: e.verdict || ({ completed: 'shipped', partial: 'partial', failed: 'failed', cancelled: 'cancelled', superseded: 'superseded' }[e.status]) }),
    number: e.number,                       // null for manual entries
    description: cleanDescription(e.description || ''),
    // #3505 — a not-shipped kind refines the DISPLAY label only; the raw machine
    // status on the entry stays failed/partial for status-gated consumers.
    status: statusToDisplay(displayStatusKey), // emoji+label, '' for manual
    finalState: normalized.finalState || e.finalState || null,
    notShippedKind: e.notShippedKind || null,
    needsInput: false,
    commit: commitDisplay.hash,
    commitDisplay,
    reportedCommitHash: e.reportedCommitHash || null,
    commitVerifiedHash: e.commitVerifiedHash || null,
    integrationContentState: e.integrationContentState || null,
    integrationContentCheckedAt: e.integrationContentCheckedAt || null,
    integrationContentTargetRef: e.integrationContentTargetRef || null,
    integrationContentTargetHash: e.integrationContentTargetHash || null,
    integrationContentEvidence: e.integrationContentEvidence || null,
    date: e.date || null,
    timestamp: e.date || null,
    notes: e.notes || null,
    reportStatus: e.reportStatus || null,
    ...(e.completionRegistrationId != null ? {
      completionRegistrationId: e.completionRegistrationId,
      publicationState: e.publicationState || null,
    } : {}),
    ...(e.requestedPromptLabel ? { requestedPromptLabel: e.requestedPromptLabel } : {}),
    reportSummary: e.reportSummary || null,
    reportIntegrity: e.reportIntegrity || null,
    displaySummary,
    fieldNotes: e.fieldNotes || null,
    model: e.model || null,
    complexity: e.complexity || null,
    costInputTokens: e.costInputTokens ?? null,
    costOutputTokens: e.costOutputTokens ?? null,
    queueRowId: e.queueRowId || null,
    changedFiles: Array.isArray(e.changedFiles) ? e.changedFiles : [],
    sandboxSessionId: e.sandboxSessionId || null,
    terminalReason,
    verdictSource: e.verdictSource || 'inferred',
    verdictSourceCanonical: e.verdictSourceCanonical || e.verdictSource || 'inferred',
    originalTerminalReason: e.originalTerminalReason || normalized.originalTerminalReason || null,
    finalizationRepair: e.finalizationRepair || (normalized.repaired ? {
      source: normalized.repairSource,
      originalTerminalReason: normalized.originalTerminalReason,
    } : null),
    claimIntegrity: terminalReason?.claimIntegrity || e.claimIntegrity || null,
    source: e.source,                       // 'orbit-prompt' | 'manual' | 'queue-stub'
    sourceNode: e.sourceNode || null,
    ranOnAnotherNode: e.ranOnAnotherNode === true,
    completionLogSpine: e.completionLogSpine === true,
    localQueueOrphan: e.localQueueOrphan === true,
    logNumberCollision: e.logNumberCollision === true,
    createdAt: e.createdAt || null,
    completedAt: e.completedAt || null,
    flags: e.flags || [],
    secondary: (e.secondary || []).map(s => ({
      label: s.label,
      commit: s.shortCommit || s.commit,
      date: s.date,
      message: s.message,
      chore: !!s.chore,
    })),
  };
}

/**
 * Computes the next prompt number based on the highest valid numeric prompt number
 * from a list of completion entries.
 *
 * It ignores:
 * - null numbers
 * - manual commits without prompt numbers
 * - cancelled/no-commit queue stubs unless their prompt number should reserve numbering by existing policy
 * - suffix variants (e.g., "4230b" maps to base 4230)
 *
 * @param {Array<object>} entries - list of completion projection entries
 * @returns {number} the next prompt number (minimum 1)
 */
export function computeNextPromptNumber(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return 1;
  }
  let maxNumeric = 0;
  for (const e of entries) {
    if (!e || e.number == null) continue;

    // Ignore cancelled/no-commit queue stubs. A FAILED stub deliberately still
    // reserves its number: the number was assigned and attempted, so reissuing
    // it would collide. #6519 — HereForIt's failed smoke-test stubs #1595–#1598
    // are kept out of nextNumber by SUPPRESSION (they are inside the project's
    // suppressed range and are filtered before this function sees them), not by
    // widening this rule.
    const statusStr = String(e.status || '').toLowerCase();
    const isCancelled = statusStr.includes('cancelled') || e.notShippedKind === 'cancelled';
    const isCancelledQueueStub = e.source === 'queue-stub' && isCancelled;
    if (isCancelledQueueStub) continue;

    const numStr = String(e.number).replace(/^#/, '').trim().toLowerCase();
    const match = numStr.match(/^(\d+)/);
    if (match) {
      const baseNum = parseInt(match[1], 10);
      if (!Number.isNaN(baseNum) && baseNum > maxNumeric) {
        maxNumeric = baseNum;
      }
    }
  }
  return maxNumeric > 0 ? maxNumeric + 1 : 1;
}
