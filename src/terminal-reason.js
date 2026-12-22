// ============================================================
// Orbit — Terminal-State Reason Resolver (#3411)
// ============================================================
import { sanitizeTerminalHeadlineLine, lastExplanatoryLine } from './terminal-headline.js';
import { isCommitlessExpectedOutcome } from './exit-attribution.js';
import { cleanTerminalLogTail, TERMINAL_LOG_TAIL_BYTES } from './terminal-card-evidence.js';
import { bundleRecoveryAction, combineBundleFreshness, describeStaleBundles } from './bundle-freshness.js';

// THE single classifier that turns a terminal queue row into ONE definitive,
// self-explaining outcome. It replaces the ambiguous "Partial" half-state.
//
// Every terminal row resolves to exactly one of five states, in deterministic
// precedence:
//
//   SHIPPED            > an attributed commit holds this row's work (incl. the
//                        #3410 orphan/offset run-window recovery), OR a no-commit
//                        artifact run (audit) that produced a usable summary.
//   WAITING_ON_YOU     > the agent emitted a question and parked (needsInput).
//   WORK_NOT_COMMITTED > uncommitted changes attributable TO THIS RUN (scoped to
//                        the run window — never a global `git status`).
//   COMPLETED_UNVERIFIED > the process exited cleanly, no artifact was expected,
//                        and nothing objective can confirm work happened.
//   FAILED             > no commit, no parked question, no scoped dirty work:
//                        the run errored / timed out / its PTY died.
//
// resolveTerminalReason() is async and does its git/log/fs reads through INJECTED
// dependencies so it can be (a) unit-tested with no real repo and (b) called
// identically from the finalize path, the /recheck endpoint, and the startup
// reconcile pass. The server supplies the real git/log implementations; this
// module owns the decision.
// ============================================================

export const TERMINAL_STATES = Object.freeze({
  // Short-lived projection state while Orbit gives the authoritative
  // COMPLETION_LOG entry time to land before using legacy inference.
  FINALIZING: 'FINALIZING',
  FINALIZING_BLOCKED: 'FINALIZING_BLOCKED',
  EVIDENCE_INCOMPLETE: 'EVIDENCE_INCOMPLETE',
  EVIDENCE_CONFLICT: 'EVIDENCE_CONFLICT',
  SHIPPED: 'SHIPPED',
  VERIFICATION_FAILED: 'VERIFICATION_FAILED',
  VERIFICATION_UNREPORTED: 'VERIFICATION_UNREPORTED',
  WAITING_ON_YOU: 'WAITING_ON_YOU',
  WORK_NOT_COMMITTED: 'WORK_NOT_COMMITTED',
  COMPLETED_UNVERIFIED: 'COMPLETED_UNVERIFIED',
  // A deploy whose latest deployment is post-spawn but still building/queued —
  // not confirmable yet, NOT a failure and NOT "work not committed". Provisional
  // and re-resolvable: a later recheck flips it to SHIPPED (READY) or
  // WORK_NOT_COMMITTED (errored/superseded). Maps to 'partial' status so it never
  // self-heals to completed off an unconfirmed deploy. (#3445a)
  DEPLOY_IN_PROGRESS: 'DEPLOY_IN_PROGRESS',
  // #3514 — a deploy/push prompt (expected_outcome=deploy) that finished cleanly
  // with no commit and no run-scoped dirty work. The push/deploy IS the
  // deliverable, so producing no commit is the CORRECT terminal outcome, not a
  // "work not committed" miss. A definitive DONE state (maps to 'completed'); it
  // is reserved for the unverifiable bare-push case (no platform metadata to
  // confirm against) — a confirmable deploy still routes SHIPPED / DEPLOY_IN_PROGRESS.
  DEPLOYED: 'DEPLOYED',
  // A real local implementation commit was attributed, but remote containment
  // has not been verified yet. This is not a failure, but it is not "Shipped".
  COMMITTED_LOCAL_UNPUSHED: 'COMMITTED_LOCAL_UNPUSHED',
  INTEGRATED_NOT_PUBLISHED: 'INTEGRATED_NOT_PUBLISHED',
  // #7187 - the completion decision function keeps acceptance verification and
  // publication separate, so proving publication cannot launder a missing or
  // failing acceptance report. Both states are declared here (rather than
  // falling through to the generic default) so statusForTerminalState and the
  // dashboard pill agree with the verdict the decision actually published.
  ACCEPTANCE_EVIDENCE_MISSING: 'ACCEPTANCE_EVIDENCE_MISSING',
  PUBLICATION_EVIDENCE_UNAVAILABLE: 'PUBLICATION_EVIDENCE_UNAVAILABLE',
  ACCEPTANCE_TESTS_FAILED: 'ACCEPTANCE_TESTS_FAILED',
  PARTIAL_IMPLEMENTATION: 'PARTIAL_IMPLEMENTATION',
  // A real publication conflict needs a person, not another automatic retry.
  PUBLICATION_CONFLICT: 'PUBLICATION_CONFLICT',
  COMMITTED_NOT_PUSHED: 'COMMITTED_NOT_PUSHED',
  COMMITTED_NO_UPSTREAM: 'COMMITTED_NO_UPSTREAM',
  REMOTE_STATUS_UNKNOWN: 'REMOTE_STATUS_UNKNOWN',
  LOCAL_ONLY_COMPLETE: 'LOCAL_ONLY_COMPLETE',
  // #4998 — a real implementation commit was attributed, but it changed a
  // project's built-frontend SOURCE (e.g. orbit-mobile/src) WITHOUT rebuilding
  // and committing the served bundle (orbit-mobile/dist, which is git-tracked and
  // is what Vercel serves). The work is committed, but the deployed artifact is
  // stale. Like COMMITTED_LOCAL_UNPUSHED this is not a failure and not "Shipped":
  // it needs a `npm run build` + dist commit. Maps to 'partial' so it never
  // self-heals to completed off a stale bundle; a later recheck flips it to
  // SHIPPED once the dist rebuild lands.
  NEEDS_REBUILD: 'NEEDS_REBUILD',
  // An exact, reachable commit exists, but a deterministic integrity check
  // found that the committed tree cannot safely run as written (for example,
  // a committed importer references a generated file that is not committed).
  // The implementation evidence remains real, so this is actionable partial
  // work rather than a generic process failure.
  COMMITTED_NEEDS_REPAIR: 'COMMITTED_NEEDS_REPAIR',
  FAILED: 'FAILED',
  // ── #3505 not-shipped taxonomy ──────────────────────────────────────────
  // Distinct classifications of a terminal row that produced NO qualifying
  // tagged commit. These are NOT new ship verdicts — ship-detection is
  // unchanged. They only make the previously-undifferentiated "no commit"
  // case self-explaining so a real failure never hides behind a harmless
  // audit or no-op. Derived deterministically from row signals (never an LLM).
  //   AUDIT_NO_COMMIT — expected_outcome=none: a correct outcome, NOT a failure.
  //   AUTH_FAILED     — agent could not authenticate; the next step is re-login.
  //   NEVER_RAN       — no agent spawn / no captured output: it simply did not run.
  //   ALREADY_DONE    — agent reported the work was already present (a no-op).
  AUDIT_NO_COMMIT: 'AUDIT_NO_COMMIT',
  AUTH_FAILED: 'AUTH_FAILED',
  NEVER_RAN: 'NEVER_RAN',
  ALREADY_DONE: 'ALREADY_DONE',
  CANCELLED: 'CANCELLED',
  STOPPED_BY_OPERATOR: 'STOPPED_BY_OPERATOR',
  ATTRIBUTION_NONE: 'ATTRIBUTION_NONE',
  ATTRIBUTION_AMBIGUOUS: 'ATTRIBUTION_AMBIGUOUS',
  ATTRIBUTION_CONFLICT: 'ATTRIBUTION_CONFLICT',
  SAFE_UNRELATED_DIRTY: 'SAFE_UNRELATED_DIRTY',
  MERGED_COMPATIBLE_OVERLAP: 'MERGED_COMPATIBLE_OVERLAP',
  BLOCKED_OVERLAP: 'BLOCKED_OVERLAP',
  SNAPSHOT_MISSING: 'SNAPSHOT_MISSING',
  SNAPSHOT_CORRUPT: 'SNAPSHOT_CORRUPT',
  CONCURRENT_CHANGE_UNATTRIBUTED: 'CONCURRENT_CHANGE_UNATTRIBUTED',
  COMMIT_PATCH_CONTAMINATED: 'COMMIT_PATCH_CONTAMINATED',
  // #5059 — verified work whose commit the protected-commit guard blocked because
  // unrelated files were staged alongside it. The work is DONE and safe in the
  // tree; it just needs a clean, guard-validated commit of only this task's files.
  // Not a failure (nothing broke) and not SHIPPED (no commit landed). Maps to
  // 'partial' so it never self-heals to completed, and carries an affordance that
  // re-runs protected staging + guard validation — never a raw git add/commit.
  COMPLETED_NEEDS_SAFE_COMMIT: 'COMPLETED_NEEDS_SAFE_COMMIT',
  // A run that finished its work and staged it, whose commit Orbit HELD because another
  // live run owns one of the same files (commitGuard code STAGED_PATCH_BLOCKED_CONCURRENT
  // with worktreePreserved). Distinct from COMPLETED_NEEDS_SAFE_COMMIT, which is the
  // contamination case — unrelated files staged alongside, needing a selective commit.
  // Here nothing is contaminated and nothing is wrong: the run simply has to wait its
  // turn, and the commit can proceed once the owning run finishes.
  //
  // Deliberately NOT named COMPLETED_* or *_VERIFIED. Nothing here is verified — the
  // sibling state's "verificationPassed" check is only the absence of the word "failed"
  // from agent prose, which is not evidence. This state claims exactly one thing: the
  // commit is held. Maps to 'partial' so it can never self-heal into completed off a
  // commit that never landed.
  //
  // Observed on BLC 2026-07-26: #1034, #1035 and #1038 all exited 0 with staged work and
  // this guard code, and were reported as FAILED with headlines scraped from whatever
  // line came last — for #1035, its own "</completion_report>" tag.
  COMMIT_HELD: 'COMMIT_HELD',
  // The agent named a syntactically valid hash, but git could not resolve that
  // exact object after the bounded reflection retry. This is an explicit failed
  // claim, never an invitation to infer a nearby commit.
  REPORTED_COMMIT_NOT_FOUND: 'REPORTED_COMMIT_NOT_FOUND',
});

// Stored evidence blobs (question text, log tails) are bounded so terminal rows
// never carry large payloads through the DB / projection / dashboard.
export const EVIDENCE_CAP_BYTES = 2048;
export const LOG_TAIL_EVIDENCE_BYTES = TERMINAL_LOG_TAIL_BYTES;

// Map a terminal state onto the legacy machine status the rest of Orbit (queue
// projection, dependency gate, completion log) still keys on. SHIPPED →
// 'completed'; the two parked/no-commit states stay 'partial'; FAILED → 'failed'.
export function statusForTerminalState(state) {
  switch (state) {
    case TERMINAL_STATES.FINALIZING: return 'finalizing';
    case TERMINAL_STATES.FINALIZING_BLOCKED: return 'finalizing_blocked';
    case TERMINAL_STATES.EVIDENCE_INCOMPLETE: return 'evidence_incomplete';
    case TERMINAL_STATES.EVIDENCE_CONFLICT: return 'evidence_conflict';
    case TERMINAL_STATES.SHIPPED: return 'completed';
    case TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED: return 'integrated_not_published';
    case TERMINAL_STATES.ACCEPTANCE_EVIDENCE_MISSING: return 'evidence_incomplete';
    case TERMINAL_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE: return 'evidence_incomplete';
    case TERMINAL_STATES.ACCEPTANCE_TESTS_FAILED: return 'failed';
    case TERMINAL_STATES.PARTIAL_IMPLEMENTATION: return 'partial';
    case TERMINAL_STATES.PUBLICATION_CONFLICT: return 'partial';
    case TERMINAL_STATES.VERIFICATION_FAILED: return 'partial';
    case TERMINAL_STATES.VERIFICATION_UNREPORTED: return 'partial';
    case TERMINAL_STATES.COMPLETED_UNVERIFIED: return 'completed';
    case TERMINAL_STATES.WAITING_ON_YOU: return 'partial';
    case TERMINAL_STATES.WORK_NOT_COMMITTED: return 'partial';
    case TERMINAL_STATES.DEPLOY_IN_PROGRESS: return 'partial';
    // Legacy publish-only states are not primary verdicts. New rows persist
    // terminalState=SHIPPED with publishState=COMMITTED_NOT_PUSHED in the
    // canonical verdict object; an enum alone remains fail-closed.
    case TERMINAL_STATES.COMMITTED_LOCAL_UNPUSHED: return 'partial';
    case TERMINAL_STATES.COMMITTED_NOT_PUSHED: return 'partial';
    case TERMINAL_STATES.COMMITTED_NO_UPSTREAM: return 'partial';
    case TERMINAL_STATES.REMOTE_STATUS_UNKNOWN: return 'partial';
    case TERMINAL_STATES.LOCAL_ONLY_COMPLETE: return 'completed';
    // #4998 — committed, but the served bundle is stale. Needs attention, not done.
    case TERMINAL_STATES.NEEDS_REBUILD: return 'partial';
    case TERMINAL_STATES.COMMITTED_NEEDS_REPAIR: return 'partial';
    // #3514 — a clean-finish bare push/deploy is a DONE outcome, not a partial.
    case TERMINAL_STATES.DEPLOYED: return 'completed';
    case TERMINAL_STATES.FAILED: return 'failed';
    // #3505 — not-shipped taxonomy. An audit / already-done run is a correct
    // (non-failure) outcome; an auth failure / never-ran row is a real miss.
    // These map onto the legacy machine status for any code that still keys on
    // it, but the DISPLAY label comes from the headline, not this coarse bucket.
    case TERMINAL_STATES.AUDIT_NO_COMMIT: return 'completed';
    case TERMINAL_STATES.ALREADY_DONE: return 'completed';
    case TERMINAL_STATES.CANCELLED: return 'cancelled';
    case TERMINAL_STATES.STOPPED_BY_OPERATOR: return 'cancelled';
    case TERMINAL_STATES.AUTH_FAILED: return 'failed';
    case TERMINAL_STATES.NEVER_RAN: return 'failed';
    case TERMINAL_STATES.ATTRIBUTION_NONE: return 'failed';
    case TERMINAL_STATES.ATTRIBUTION_AMBIGUOUS: return 'failed';
    case TERMINAL_STATES.ATTRIBUTION_CONFLICT: return 'failed';
    case TERMINAL_STATES.SAFE_UNRELATED_DIRTY: return 'completed';
    case TERMINAL_STATES.MERGED_COMPATIBLE_OVERLAP: return 'completed';
    case TERMINAL_STATES.BLOCKED_OVERLAP: return 'failed';
    case TERMINAL_STATES.SNAPSHOT_MISSING: return 'failed';
    case TERMINAL_STATES.SNAPSHOT_CORRUPT: return 'failed';
    case TERMINAL_STATES.CONCURRENT_CHANGE_UNATTRIBUTED: return 'partial';
    case TERMINAL_STATES.COMMIT_PATCH_CONTAMINATED: return 'failed';
    // #5059 — work is done and safe; it just needs a clean commit. Actionable,
    // not a failure. 'partial' keeps it out of a silent completed self-heal.
    case TERMINAL_STATES.COMPLETED_NEEDS_SAFE_COMMIT: return 'partial';
    case TERMINAL_STATES.COMMIT_HELD: return 'partial';
    case TERMINAL_STATES.REPORTED_COMMIT_NOT_FOUND: return 'failed';
    default: return 'partial';
  }
}

// A coarse colour bucket for the dashboard pill — kept here so finalize, recheck
// and the UI agree on green/amber/red without re-deriving it per surface.
export function pillKindForTerminalState(state) {
  switch (state) {
    case TERMINAL_STATES.FINALIZING: return 'unknown';
    case TERMINAL_STATES.FINALIZING_BLOCKED: return 'uncommitted';
    case TERMINAL_STATES.EVIDENCE_INCOMPLETE: return 'unknown';
    case TERMINAL_STATES.EVIDENCE_CONFLICT: return 'unknown';
    case TERMINAL_STATES.SHIPPED: return 'shipped';
    case TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED: return 'unknown';
    case TERMINAL_STATES.ACCEPTANCE_EVIDENCE_MISSING: return 'unknown';
    case TERMINAL_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE: return 'unknown';
    case TERMINAL_STATES.ACCEPTANCE_TESTS_FAILED: return 'failed';
    case TERMINAL_STATES.PUBLICATION_CONFLICT: return 'uncommitted';
    case TERMINAL_STATES.VERIFICATION_FAILED: return 'failed';
    case TERMINAL_STATES.VERIFICATION_UNREPORTED: return 'unknown';
    case TERMINAL_STATES.COMPLETED_UNVERIFIED: return 'unknown';
    case TERMINAL_STATES.WAITING_ON_YOU: return 'waiting';
    case TERMINAL_STATES.WORK_NOT_COMMITTED: return 'uncommitted';
    case TERMINAL_STATES.DEPLOY_IN_PROGRESS: return 'unknown';
    case TERMINAL_STATES.COMMITTED_LOCAL_UNPUSHED: return 'uncommitted';
    case TERMINAL_STATES.COMMITTED_NOT_PUSHED: return 'uncommitted';
    case TERMINAL_STATES.COMMITTED_NO_UPSTREAM: return 'unknown';
    case TERMINAL_STATES.REMOTE_STATUS_UNKNOWN: return 'unknown';
    case TERMINAL_STATES.LOCAL_ONLY_COMPLETE: return 'unknown';
    // #4998 — amber "needs attention": committed, but the served bundle is stale.
    case TERMINAL_STATES.NEEDS_REBUILD: return 'uncommitted';
    case TERMINAL_STATES.COMMITTED_NEEDS_REPAIR: return 'uncommitted';
    // #3514 — green/positive: a confirmed-done deploy reads like a ship.
    case TERMINAL_STATES.DEPLOYED: return 'shipped';
    case TERMINAL_STATES.FAILED: return 'failed';
    // #3505 — distinct colour buckets so the board reads at a glance: audit and
    // already-done are benign (neutral, never red); auth is an actionable amber
    // "do something"; never-ran is a muted "nothing happened".
    case TERMINAL_STATES.AUDIT_NO_COMMIT: return 'audit';
    case TERMINAL_STATES.ALREADY_DONE: return 'alreadydone';
    case TERMINAL_STATES.CANCELLED: return 'unknown';
    case TERMINAL_STATES.STOPPED_BY_OPERATOR: return 'unknown';
    case TERMINAL_STATES.AUTH_FAILED: return 'auth';
    case TERMINAL_STATES.NEVER_RAN: return 'neverran';
    case TERMINAL_STATES.COMMIT_PATCH_CONTAMINATED: return 'failed';
    // #5059 — amber "needs attention": committed nothing yet, but the work is safe.
    case TERMINAL_STATES.COMPLETED_NEEDS_SAFE_COMMIT: return 'uncommitted';
    case TERMINAL_STATES.COMMIT_HELD: return 'uncommitted';
    case TERMINAL_STATES.REPORTED_COMMIT_NOT_FOUND: return 'failed';
    default: return 'unknown';
  }
}

// ── #5962 — name the deadline that ended a run ───────────────────────────────
// An Orbit-initiated deadline (the commit guard's 60s limit, a run's finalization
// budget, an idle-kill, the max-runtime cap) ends a run with SIGTERM: exit 0,
// signal 15 — the same shape a healthy exit or a provider refusal has. The
// downstream classifier then names WHAT it found in the tree (e.g.
// CONCURRENT_CHANGE_UNATTRIBUTED, GUARD_DEADLINE_EXCEEDED) without saying a
// deadline fired at all, so an operator has to reconstruct that one did. The
// classification is correct and must stay; it just arrived without the timeout
// context that produced it. These helpers stamp the deadline onto the resulting
// reason so the classification is ACCOMPANIED by — never replaced by — which
// deadline fired, its limit, and where the work is. isGenericTerminalReasonObject
// treats any stamped reason as specific, so a bare "Failed" can never overwrite it.
export const ORBIT_DEADLINE_KINDS = Object.freeze({
  COMMIT_GUARD: 'commit-guard',
  FINALIZATION: 'finalization',
  IDLE: 'idle',
  MAX_RUNTIME: 'max-runtime',
});

const ORBIT_DEADLINE_LABELS = Object.freeze({
  'commit-guard': "Orbit's commit safety check",
  finalization: "Orbit's finalization deadline",
  idle: "Orbit's idle-session deadline",
  'max-runtime': "Orbit's maximum-runtime deadline",
});

export function describeOrbitDeadline({ kind = null, limitMs = null, workState = null } = {}) {
  const label = ORBIT_DEADLINE_LABELS[kind] || 'an Orbit deadline';
  const ms = Number(limitMs);
  const limitText = Number.isFinite(ms) && ms > 0 ? ` (${Math.round(ms / 1000)}s limit)` : '';
  const workText = workState ? ` ${String(workState).trim()}` : '';
  return `Ended on ${label}${limitText}.${workText}`.replace(/\s+/g, ' ').trim();
}

// Stamp a terminal reason object with the Orbit deadline that ended the run. Keeps the
// downstream classification's headline and adds the deadline sentence after it; records
// a structured `evidence.orbitDeadline` marker that the specific-reason preference reads.
export function withOrbitDeadlineContext(reason, { kind = null, limitMs = null, workState = null } = {}) {
  const base = reason && typeof reason === 'object'
    ? reason
    : { state: TERMINAL_STATES.FAILED, headline: 'Failed' };
  const sentence = describeOrbitDeadline({ kind, limitMs, workState });
  const headline = String(base.headline || '').trim();
  const alreadyNamed = /deadline|\blimit\b|timed out|time.?out/i.test(headline);
  const nextHeadline = !headline ? sentence : (alreadyNamed ? headline : `${headline} — ${sentence}`);
  return {
    ...base,
    headline: nextHeadline,
    evidence: {
      ...(base.evidence && typeof base.evidence === 'object' ? base.evidence : {}),
      orbitDeadline: {
        kind: kind || null,
        limitMs: Number.isFinite(Number(limitMs)) ? Number(limitMs) : null,
        workState: workState || null,
      },
    },
  };
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[DENOM78]/g;

function _stripAnsi(text) {
  return String(text ?? '')
    .replace(ANSI_RE, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function _cap(text, max = EVIDENCE_CAP_BYTES) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

function _firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
}

function _truncForHeadline(text, max = 80) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// The #N (or #Na) a commit message explicitly tags. Used to report the number a
// run's work ACTUALLY committed under, which — under #3410 offset/orphan
// recovery — can differ from the row's own number.
function _committedUnderNumber(message) {
  const m = String(message || '').match(/(?:^|\W)(?:Prompt\s*#|prompt\s*#|#)(\d+(?:[a-z]+)?(?:~\d+)?)(?![a-z\d~])/i);
  return m ? m[1].toLowerCase() : null;
}

function _sameHash(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  return !!left && !!right && (left === right || left.startsWith(right) || right.startsWith(left));
}

// #4998 — gather a run's actual changed files across every fetched commit
// (attached commit.files, else the injected git-backed listCommitFiles) and run
// the stale-bundle detection. Bounded (first 50 commits) so a manual recheck
// spawns at most a handful of `git diff-tree` calls; inert when no files resolve.
function _detectStaleBundleFromCommits({ commits = [], projectMeta = null, listCommitFiles = () => [], bundleIdentities = null } = {}) {
  const changedFiles = [];
  for (const commit of (Array.isArray(commits) ? commits : []).slice(0, 50)) {
    const attached = [commit?.files, commit?.touchedFiles, commit?.changedFiles, commit?.paths].find(Array.isArray);
    if (attached && attached.length) {
      for (const file of attached) changedFiles.push(file);
    } else if (commit?.hash) {
      try {
        const fetched = listCommitFiles(commit.hash);
        if (Array.isArray(fetched)) for (const file of fetched) changedFiles.push(file);
      } catch { /* best-effort — a missing diff never blocks a ship */ }
    }
  }
  if (!changedFiles.length) return { stale: false, bundles: [] };
  // #7173 — when the caller can supply source→bundle identity evidence, it wins:
  // a run that touched dist can still have shipped a bundle built from older
  // source. Without evidence this stays the pre-#7173 changed-file heuristic.
  return combineBundleFreshness({ changedFiles, projectMeta, identities: bundleIdentities });
}

function _promptNumberOf(row) {
  return row?.promptNumber ?? row?.prompt_number ?? row?.number ?? null;
}

function _claimCheckOf(row) {
  const raw = row?.claimCheck ?? row?.claim_check ?? row?.terminalReason?.claimCheck ?? null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!raw.manifest) return null;
  const rawList = Array.isArray(raw.claimedNotModified)
    ? raw.claimedNotModified
    : (Array.isArray(raw.hallucinated) ? raw.hallucinated : []);
  const claimedNotModified = rawList.map(p => String(p || '').trim()).filter(Boolean);
  const hallucinatedCount = Number.isFinite(Number(raw.hallucinatedCount))
    ? Number(raw.hallucinatedCount)
    : claimedNotModified.length;
  const ignoredCount = Number.isFinite(Number(raw.ignoredCount)) ? Number(raw.ignoredCount) : 0;
  return {
    manifest: true,
    hallucinatedCount,
    claimedNotModified,
    ignoredCount,
  };
}

export function applyClaimIntegrity(reason, row = {}) {
  if (!reason || reason.state !== TERMINAL_STATES.SHIPPED) return reason;
  const claimCheck = _claimCheckOf(row);
  if (!claimCheck) return reason;
  const next = { ...reason };
  next.claimCheck = {
    manifest: true,
    hallucinatedCount: claimCheck.hallucinatedCount,
    claimedNotModified: claimCheck.claimedNotModified,
    ignoredCount: claimCheck.ignoredCount,
  };
  if (claimCheck.hallucinatedCount > 0) {
    next.claimIntegrity = 'mismatch';
    next.claimedNotModified = claimCheck.claimedNotModified;
  } else {
    next.claimIntegrity = 'clean';
    delete next.claimedNotModified;
  }
  return next;
}

function _spawnTimeOf(row) {
  return row?.startedAt ?? row?.started_at ?? row?.spawnTimeIso ?? null;
}

function _metadataObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Strictly metadata/outcome based. Never infer this from prompt title or text.
function _isDeclaredReadOnlyAudit(row, expectedOutcome) {
  const metadata = _metadataObject(row?.metadata);
  const promptType = String(row?.promptType ?? row?.prompt_type ?? row?.type
    ?? metadata.promptType ?? metadata.prompt_type ?? metadata.type ?? '').trim().toLowerCase();
  const outcome = String(expectedOutcome || '').trim().toLowerCase();
  return promptType === 'audit' || isCommitlessExpectedOutcome(outcome);
}

function _isAuditArtifactOnlyCommit(commit) {
  const files = [commit?.files, commit?.touchedFiles, commit?.changedFiles, commit?.paths]
    .find(Array.isArray) || [];
  return files.length > 0 && files.every(file => /^context\/audits\//i.test(String(file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')));
}

// A parked question, if the agent emitted the NEEDS_INPUT sentinel. Prefer the
// structured column (#2352) over re-scraping; fall back to needsInput object.
function _questionOf(row) {
  const direct = row?.needsInputQuestion ?? row?.needs_input_question ?? null;
  if (direct && String(direct).trim()) return String(direct).trim();
  const ni = row?.needsInput;
  if (ni && typeof ni === 'object') {
    const q = ni.question ?? ni.text ?? null;
    if (q && String(q).trim()) return String(q).trim();
  }
  return null;
}

function _hasNeedsInput(row) {
  if (_questionOf(row)) return true;
  const ni = row?.needsInput ?? row?.needs_input ?? null;
  if (!ni) return false;
  if (typeof ni === 'object') return Object.keys(ni).length > 0;
  return !!ni;
}

// ── Pure reason builders (exported for unit tests) ──────────────────────────

export function shippedReason({ hash, commitRecord = null, source = 'tag', rowNumber = null }) {
  const shortHash = String(commitRecord?.shortHash || hash || '').trim().slice(0, 7);
  const subject = _firstLine(commitRecord?.message) || '';
  const committedUnder = _committedUnderNumber(commitRecord?.message) || (rowNumber != null ? String(rowNumber).toLowerCase() : null);
  const label = committedUnder ? `#${committedUnder}` : (shortHash || hash || '');
  return {
    state: TERMINAL_STATES.SHIPPED,
    headline: shortHash ? `Shipped as ${label} · ${shortHash}` : `Shipped as ${label}`,
    evidence: {
      commit: String(hash || '').trim() || null,
      shortHash: shortHash || null,
      subject: _cap(subject),
      committedUnder: committedUnder || null,
      source,
    },
  };
}

export function artifactShippedReason({ summary = null } = {}) {
  const headline = summary ? `Completed — ${_truncForHeadline(summary)}` : 'Completed — no commit expected';
  return {
    state: TERMINAL_STATES.SHIPPED,
    headline,
    evidence: { commit: null, noCommitExpected: true, summary: _cap(summary) || null },
  };
}

export function noCommitShippedReason({ files = [] } = {}) {
  const list = (Array.isArray(files) ? files : []).map(f => String(f || '').trim()).filter(Boolean);
  const n = list.length;
  return {
    state: TERMINAL_STATES.SHIPPED,
    headline: `Completed — verified ${n} declared file${n === 1 ? '' : 's'}`,
    noCommit: true,
    evidence: { commit: null, noCommit: true, outcome: 'file_write', files: list, fileCount: n },
  };
}

export function completedUnverifiedReason() {
  return {
    state: TERMINAL_STATES.COMPLETED_UNVERIFIED,
    headline: 'Completed unverified — no artifact expected',
    evidence: { commit: null, noCommitExpected: true, verified: false },
  };
}

export function waitingReason(question) {
  const q = _stripAnsi(question).trim();
  return {
    state: TERMINAL_STATES.WAITING_ON_YOU,
    headline: q ? `Waiting on you: ${_truncForHeadline(q)}` : 'Waiting on you',
    evidence: { question: _cap(q) || null },
  };
}

export function workNotCommittedReason({ files = [], diffStat = '' } = {}) {
  const list = (Array.isArray(files) ? files : []).map(f => String(f || '').trim()).filter(Boolean);
  const n = list.length;
  return {
    state: TERMINAL_STATES.WORK_NOT_COMMITTED,
    headline: `Wrote ${n} file${n === 1 ? '' : 's'}, never committed`,
    evidence: { files: list, fileCount: n, diffStat: _cap(diffStat) },
  };
}

export function attributionFailureReason(code = 'ATTRIBUTION_NONE', evidence = {}) {
  const normalized = Object.prototype.hasOwnProperty.call(TERMINAL_STATES, code)
    ? code
    : 'ATTRIBUTION_NONE';
  const headlines = {
    ATTRIBUTION_NONE: 'No task commit was created. Other commits may have appeared during the run, but Orbit did not claim them.',
    ATTRIBUTION_AMBIGUOUS: 'Orbit found a possible task commit but could not verify that this run created it.',
    ATTRIBUTION_CONFLICT: 'This commit already belongs to another queued task.',
  };
  return {
    state: TERMINAL_STATES[normalized],
    headline: headlines[normalized],
    evidence: { commit: null, ...evidence, attributionCode: normalized },
  };
}

export function repositoryOverlapReason(outcome, { paths = [], classifications = [], failureEvidence = null } = {}) {
  const list = (Array.isArray(paths) ? paths : []).map(path => String(path || '').trim()).filter(Boolean);
  const first = list[0] || 'the repository';
  const headlines = {
    SAFE_UNRELATED_DIRTY: `Continued safely. Existing unrelated changes were left untouched: ${list.join(', ') || 'none'}`,
    MERGED_COMPATIBLE_OVERLAP: `Preserved both changes in ${first}.`,
    BLOCKED_OVERLAP: `Stopped because another task changed the same lines in ${first}.`,
    SNAPSHOT_MISSING: failureEvidence?.message || 'No saved starting-state snapshot existed for this run, so Orbit could not safely attribute changes.',
    SNAPSHOT_CORRUPT: failureEvidence?.timedOut
      ? `Orbit could not capture the repository state because git ${failureEvidence.argv?.join(' ') || 'command'} timed out after ${failureEvidence.elapsedMs ?? 'an unknown'}ms.`
      : failureEvidence?.objectReadFailure
        ? `Orbit could not read a git object while capturing repository state. ${failureEvidence.message || ''} Run git fsck only if this object-read failure persists.`.trim()
        : failureEvidence?.message || 'Orbit could not verify the saved repository snapshot artifact.',
    CONCURRENT_CHANGE_UNATTRIBUTED: 'Another change appeared while this task was running. Orbit left it untouched and did not claim it.',
  };
  const state = Object.prototype.hasOwnProperty.call(TERMINAL_STATES, outcome)
    ? TERMINAL_STATES[outcome]
    : TERMINAL_STATES.SNAPSHOT_CORRUPT;
  return {
    state,
    headline: headlines[outcome] || headlines.SNAPSHOT_CORRUPT,
    evidence: {
      outcome: state,
      paths: list,
      classifications: Array.isArray(classifications) ? classifications.slice(0, 200) : [],
      failure: failureEvidence ? structuredClone(failureEvidence) : null,
    },
  };
}

export function contaminatedCommitReason({ commit = null, paths = [], classifications = [] } = {}) {
  const rejectedPaths = [...new Set((paths || []).map(String).filter(Boolean))].slice(0, 100);
  if (!rejectedPaths.length) {
    throw Object.assign(new Error('COMMIT_PATCH_CONTAMINATED requires at least one rejected path'), {
      code: 'COMMIT_CONTAMINATION_EVIDENCE_MISSING',
    });
  }
  if (!/^[0-9a-f]{7,64}$/i.test(String(commit || '').trim())) {
    throw Object.assign(new Error('COMMIT_PATCH_CONTAMINATED requires a verified commit'), {
      code: 'COMMIT_CONTAMINATION_EVIDENCE_MISSING',
    });
  }
  const headline = 'A commit was created outside Orbit’s safety check and included unrelated work. Orbit did not mark it shipped. No files or history were changed automatically. The project is paused for recovery.';
  return {
    state: TERMINAL_STATES.COMMIT_PATCH_CONTAMINATED,
    headline,
    detail: commit ? `Quarantined commit: ${commit}` : 'The contaminated commit was quarantined.',
    evidence: {
      commit,
      rejectedPaths,
      classifications: (classifications || []).slice(0, 100),
    },
  };
}

// #5059 — verified work whose commit the guard blocked because unrelated files
// were staged with it. The card copy carries ZERO internal jargon (no "token
// replayed", "GUARD_BLOCKED", VALIDATING, or lock-file detail — those stay in the
// detail/log view). The affordance re-runs protected staging + guard validation.
export function completedNeedsSafeCommitReason({ rejectedPaths = [], blockedAttempts = 0 } = {}) {
  const list = [...new Set((rejectedPaths || []).map(p => String(p || '').trim()).filter(Boolean))].slice(0, 100);
  return {
    state: TERMINAL_STATES.COMPLETED_NEEDS_SAFE_COMMIT,
    headline: 'Work completed — commit blocked (unrelated files were staged). Your changes are safe.',
    body: "Review and commit only this task's files.",
    affordance: { label: 'Review & Commit Safely', action: 'REVIEW_AND_COMMIT_SAFELY' },
    nextStep: "Review and commit only this task's files.",
    evidence: { commit: null, needsSafeCommit: true, blockedAttempts: Number(blockedAttempts) || 0, unrelatedStagedPaths: list },
  };
}

// #4998 — a real implementation commit was attributed, but it changed a built
// frontend's SOURCE without rebuilding and committing its served bundle. The work
// is committed (carry the commit through as evidence), but the served artifact is
// stale. Distinct from SHIPPED so the row never silently reads "done" with a stale
// bundle, and distinct from FAILED because nothing failed — it just needs a build.
export function needsRebuildReason({ bundles = [], commit = null } = {}) {
  const list = Array.isArray(bundles) ? bundles : [];
  const shortHash = String(commit || '').trim().slice(0, 8) || null;
  const recovery = list.length ? bundleRecoveryAction(list[0]) : null;
  return {
    state: TERMINAL_STATES.NEEDS_REBUILD,
    headline: `Needs rebuild — ${describeStaleBundles(list)}`,
    // One concrete recovery action, in the exact form it can be run (#7173).
    nextStep: recovery ? recovery.instruction : 'Rebuild the served bundle and commit it.',
    affordance: recovery
      ? { label: 'Rebuild the served bundle', action: 'REBUILD_SERVED_BUNDLE', command: recovery.command }
      : undefined,
    evidence: {
      commit: String(commit || '').trim() || null,
      shortHash,
      recovery,
      bundles: list.map((bundle) => ({
        label: bundle.label || null,
        srcDir: bundle.srcDir || null,
        distDir: bundle.distDir || null,
        buildDir: bundle.buildDir || null,
        buildCommand: bundle.buildCommand || null,
        freshnessReason: bundle.freshnessReason || null,
        builtFromSource: bundle.identity?.manifestFingerprint || null,
        integratedSource: bundle.identity?.sourceFingerprint || null,
        srcFiles: Array.isArray(bundle.srcFiles) ? bundle.srcFiles.slice(0, 20) : [],
      })),
    },
  };
}

// A post-spawn deploy that is still building/queued — confirmable later, not now.
// Deliberately NOT WORK_NOT_COMMITTED (which reads as "work not done") and NOT
// SHIPPED. Carries provisional:true so the dashboard re-checks it on expand and a
// later recheck can flip it to SHIPPED once the platform reports READY/SUCCESS.
export function deployInProgressReason({ detail = '' } = {}) {
  const d = String(detail || '').trim();
  return {
    state: TERMINAL_STATES.DEPLOY_IN_PROGRESS,
    headline: 'Deploy in progress — not yet confirmable',
    provisional: true,
    evidence: { outcome: 'deploy', status: 'in_progress', detail: _cap(d) || null },
  };
}

/**
 * @param {object} row
 * @returns {Promise<{ok:boolean, files?:string[], reason?:string}>}
 */
export async function verifyDbChangeOutcome(row = {}) {
  void row;
  // TODO: Verify declared database artifacts deterministically.
  return { ok: false, reason: 'db_change verifier not implemented' };
}

/**
 * @param {object} row
 * @returns {Promise<{ok:boolean, files?:string[], reason?:string}>}
 */
export async function verifyDeployOutcome(row = {}) {
  void row;
  // TODO: Verify declared deploy artifacts deterministically.
  return { ok: false, reason: 'deploy verifier not implemented' };
}

// #3514 — a deploy/push prompt that finished cleanly with no commit and no
// run-scoped dirty work. The deliverable was the push/deploy itself; producing
// no commit is the correct terminal outcome. DONE (maps to 'completed'), never a
// bare WORK_NOT_COMMITTED (which reads as "work not done").
export function deployedReason({ detail = '' } = {}) {
  const d = _stripAnsi(detail).trim();
  return {
    state: TERMINAL_STATES.DEPLOYED,
    headline: 'Deployed — no commit expected',
    evidence: { commit: null, noCommitExpected: true, deploy: true, detail: _cap(d) || null },
  };
}

// Orbit held this run's commit because another live run owns one of the same files.
// New holds are parked outside the checkout immediately. Legacy artifacts may not
// have a parking pointer yet, so the headline never claims the tree was cleaned
// unless that durable evidence is present.
export function commitHeldReason({
  paths = [],
  blockedAttempts = null,
  ownerLabel = null,
  parkedWork = null,
} = {}) {
  const list = (Array.isArray(paths) ? paths : []).map(p => String(p?.path || p || '').trim()).filter(Boolean);
  const first = list[0] || 'a shared file';
  const more = list.length > 1 ? ` (+${list.length - 1} more)` : '';
  const owner = ownerLabel ? `${ownerLabel} owns` : 'another running prompt owns';
  const parked = !!(parkedWork?.ref && parkedWork?.manifestPath);
  const disposition = parked
    ? `Work is parked outside the shared tree at ${parkedWork.manifestPath} and will resolve when that run finishes.`
    : 'Staged work must be parked outside the shared tree before another prompt starts, then will resolve when that run finishes.';
  return {
    state: TERMINAL_STATES.COMMIT_HELD,
    headline: `Holding — ${owner} ${first}${more}. ${disposition}`,
    evidence: {
      commit: null,
      heldPaths: list,
      blockedAttempts: blockedAttempts ?? null,
      parkedWork: parked ? parkedWork : null,
      parkingLocation: parked ? parkedWork.manifestPath : null,
      worktreePreserved: !parked,
      sharedTreeCleaned: parked,
      recoverable: true,
      staleContentCommitted: false,
    },
  };
}

export function failedReason({ logTail = '', exitCode = null, signal = null } = {}) {
  // The prompt-log reader may return a combined truncation payload containing a
  // header, the first slice, and the final slice. Always retain the LAST 8KB of
  // cleaned output so terminal evidence describes how the run ended.
  const tail = cleanTerminalLogTail(_stripAnsi(logTail), { maxBytes: LOG_TAIL_EVIDENCE_BYTES });
  // The LAST line is usually report scaffolding, not an explanation. Walk back to the
  // last line that could actually describe a failure; if there is none, say how the
  // process ended instead of quoting a closing tag.
  const lastLine = tail ? lastExplanatoryLine(tail) : '';
  let suffix = lastLine ? sanitizeTerminalHeadlineLine(lastLine) : '';
  if (!suffix) {
    if (signal) suffix = `terminated by ${signal}`;
    else if (exitCode != null && Number(exitCode) !== 0) suffix = `exited ${exitCode}`;
    else suffix = 'session ended unexpectedly';
  }
  return {
    state: TERMINAL_STATES.FAILED,
    headline: `Failed: ${_truncForHeadline(suffix, 100)}`,
    evidence: { logTail: tail || null, exitCode: exitCode ?? null, signal: signal ?? null },
  };
}

// ── #3505 not-shipped taxonomy builders ─────────────────────────────────────
// Each turns a deterministically-classified not-shipped row into a distinct,
// self-explaining reason. Plain-English headlines (no internal slugs) so the
// dashboard pill reads correctly with no further mapping.

// expected_outcome=none — a correct, no-commit-expected outcome. NOT a failure.
export function auditNoCommitReason() {
  return {
    state: TERMINAL_STATES.AUDIT_NO_COMMIT,
    headline: 'Audit completed — no changes were needed',
    evidence: { commit: null, noCommitExpected: true, audit: true },
  };
}

// The agent could not authenticate. Carries the next step (re-login) so the row
// is never a bare red "Failed" — it tells the user exactly what to do.
export function authFailedReason({ detail = '' } = {}) {
  const d = _stripAnsi(detail).trim();
  return {
    state: TERMINAL_STATES.AUTH_FAILED,
    headline: 'Sign-in needed — re-authenticate to run',
    nextStep: 'Re-authenticate the agent CLI (sign in / refresh login), then re-run this prompt.',
    evidence: { commit: null, authFailed: true, detail: _cap(d) || null },
  };
}

// No agent spawn / no captured output — the run never actually happened.
export function neverRanReason() {
  return {
    state: TERMINAL_STATES.NEVER_RAN,
    headline: "Didn't run",
    evidence: { commit: null, neverRan: true },
  };
}

// The agent reported the work was already present — a no-op, not a failure.
export function alreadyDoneReason({ detail = '' } = {}) {
  const d = _stripAnsi(detail).trim();
  return {
    state: TERMINAL_STATES.ALREADY_DONE,
    headline: 'Already done — no change',
    evidence: { commit: null, alreadyDone: true, detail: _cap(d) || null },
  };
}

/**
 * Resolve a terminal row to one definitive outcome. The four states are tested
 * in strict precedence: SHIPPED > WAITING_ON_YOU > WORK_NOT_COMMITTED > FAILED.
 *
 * All git/log/fs access is injected via `deps` so this stays the single
 * classifier across finalize / recheck / reconcile and is unit-testable.
 *
 * @param {object} row  the terminal queue row. Recognised fields:
 *   promptNumber|prompt_number|number, startedAt|started_at, exitCode, signal,
 *   needsInput|needsInputQuestion, expectsCommit (default true), agentSummary,
 *   expectedOutcome|expected_outcome, outcomePaths|outcome_paths.
 * @param {object} deps
 *   @param {(row)=>Promise<Array>} deps.fetchCommits      newest-first git log
 *   @param {(row)=>Promise<{files,diffStat}>} deps.scopedDirty  run-scoped dirt
 *   @param {(row)=>Promise<string>} deps.readLogTail      tail of the prompt log
 *   @param {(hash:string)=>boolean} [deps.isClaimedByOther]
 *   @param {(num:string)=>boolean} [deps.isTagOwnerKnown]
 *   @param {(hash:string,commitRecord?:object)=>boolean} [deps.isCommitReachable]
 *   @param {(row)=>Promise<{ok:boolean,files?:Array<string>,reason?:string}>} [deps.verifyFileWriteOutcome]
 *   @param {(row)=>Promise<{ok:boolean,reason?:string}>} [deps.verifyDbChangeOutcome]
 *   @param {(row)=>Promise<{ok:boolean,reason?:string}>} [deps.verifyDeployOutcome]
 *   @param {Function} deps.resolveAttributedCommit  from queue-finalization.js
 * @returns {Promise<{state, headline, evidence}>}
 */
export async function resolveTerminalReason(row = {}, deps = {}) {
  const {
    fetchCommits = async () => [],
    scopedDirty = async () => ({ files: [], diffStat: '' }),
    readLogTail = async () => '',
    isClaimedByOther = () => false,
    isTagOwnerKnown = () => false,
    isCommitReachable = () => true,
    verifyFileWriteOutcome = async () => ({ ok: false, reason: 'file_write verifier unavailable' }),
    verifyDbChangeOutcome: verifyDbChange = verifyDbChangeOutcome,
    verifyDeployOutcome: verifyDeploy = verifyDeployOutcome,
    resolveAttributedCommit,
    // #4998 — built-bundle freshness. projectMeta supplies extra src→dist pairs
    // (defaults always include orbit-mobile); listCommitFiles returns a commit's
    // ACTUAL changed files (git). Both default to inert so unwired callers keep
    // the exact prior behavior (no stale-bundle diversion without file evidence).
    projectMeta = null,
    listCommitFiles = () => [],
    // #7173 — optional Map of pair key → source/bundle identity classification
    // (see bundle-freshness-evidence.js). Null keeps the changed-file heuristic.
    bundleIdentities = null,
  } = deps;

  const promptNumber = _promptNumberOf(row);
  const spawnTimeIso = _spawnTimeOf(row);
  const expectsCommit = row?.expectsCommit !== false;
  const expectedOutcome = String(row?.expectedOutcome ?? row?.expected_outcome ?? (expectsCommit ? 'commit' : 'none')).trim() || 'commit';
  const declaredReadOnlyAudit = _isDeclaredReadOnlyAudit(row, expectedOutcome);

  // 1) SHIPPED — an attributed commit (tag → run-window/offset recovery) holds
  //    this row's work. The commit signal cannot lie, so it wins outright.
  let commits = [];
  try { commits = await fetchCommits(row); } catch { commits = []; }
  let attributionMiss = null;
  if (typeof resolveAttributedCommit === 'function') {
    let attr = { hash: null, source: 'none' };
    try {
      // A report-only audit commit is qualifying work only for an explicitly
      // declared read-only audit. Do not let title words weaken this gate.
      const attributionCommits = (Array.isArray(commits) ? commits : []).filter(commit =>
        declaredReadOnlyAudit || !_isAuditArtifactOnlyCommit(commit));
      attr = resolveAttributedCommit({
        promptNumber,
        confirmed: row?.commitVerifiedHash || row?.commit_verified_hash
          ? { hash: row?.commitVerifiedHash || row?.commit_verified_hash }
          : null,
        recentCommits: attributionCommits,
        spawnTimeIso,
        isClaimedByOther,
        isTagOwnerKnown,
      });
    } catch { attr = { hash: null, source: 'none' }; }
    if (attr && attr.hash) {
      const rec = (Array.isArray(commits) ? commits : []).find(c => _sameHash(c?.hash, attr.hash)) || null;
      let reachable = false;
      try { reachable = isCommitReachable(attr.hash, rec) === true; } catch { reachable = false; }
      if (reachable) {
        // #4998 — withhold SHIPPED when this ship changed a built frontend's
        // SOURCE without rebuilding its committed, served bundle. Ground-truth is
        // the run's ACTUAL changed files across every fetched commit (attached, or
        // via the injected git-backed listCommitFiles) — never the agent's report.
        // Inert (returns SHIPPED) when no file evidence is available, so the
        // perf-sensitive projection path is unchanged.
        const staleBundle = _detectStaleBundleFromCommits({
          commits: Array.isArray(commits) ? commits : [],
          projectMeta,
          listCommitFiles,
          bundleIdentities,
        });
        if (staleBundle.stale) {
          return needsRebuildReason({ bundles: staleBundle.bundles, commit: attr.hash });
        }
        return applyClaimIntegrity(shippedReason({ hash: attr.hash, commitRecord: rec, source: attr.source, rowNumber: promptNumber }), row);
      }
    }
    attributionMiss = attr;
  }

  if (expectedOutcome === 'file_write') {
    let verified = { ok: false, reason: 'file_write verifier failed' };
    try { verified = await verifyFileWriteOutcome(row); } catch { verified = { ok: false, reason: 'file_write verifier failed' }; }
    if (verified?.ok) return applyClaimIntegrity(noCommitShippedReason({ files: verified.files || [] }), row);
    return workNotCommittedReason({ files: verified?.files || [], diffStat: verified?.reason || 'Declared file_write outcome was not verified.' });
  }

  if (expectedOutcome === 'db_change') {
    let verified = { ok: false, reason: 'db_change verifier failed' };
    try { verified = await verifyDbChange(row); } catch { verified = { ok: false, reason: 'db_change verifier failed' }; }
    if (verified?.ok) return applyClaimIntegrity(noCommitShippedReason({ files: verified.files || [] }), row);
    return workNotCommittedReason({ files: [], diffStat: verified?.reason || 'Declared db_change outcome was not verified.' });
  }

  if (expectedOutcome === 'deploy') {
    let verified = { ok: false, reason: 'deploy verifier failed' };
    try { verified = await verifyDeploy(row); } catch { verified = { ok: false, reason: 'deploy verifier failed' }; }
    if (verified?.ok) return applyClaimIntegrity(noCommitShippedReason({ files: verified.files || [] }), row);
    // Post-spawn but still building → provisional, re-resolvable (never stamp
    // WORK_NOT_COMMITTED on an in-progress deploy — that reads as "work not done").
    if (verified?.provisional) return deployInProgressReason({ detail: verified.reason });
    // #3514 — an UNVERIFIABLE deploy (no platform metadata to confirm against,
    // e.g. a bare `git push`). The deliverable is the push itself, so a clean
    // finish with no run-scoped dirty work is DONE — render it "Deployed", never a
    // bare WORK_NOT_COMMITTED. Only genuine undelivered work (run-scoped dirt) or a
    // hard failure (non-zero exit / signal) falls through to the miss states.
    const _deployHardFail = (row?.exitCode != null && Number(row.exitCode) !== 0) || !!row?.signal;
    let _deployDirty = { files: [], diffStat: '' };
    try { _deployDirty = (await scopedDirty(row)) || { files: [], diffStat: '' }; } catch { _deployDirty = { files: [], diffStat: '' }; }
    if (Array.isArray(_deployDirty.files) && _deployDirty.files.length > 0) return workNotCommittedReason(_deployDirty);
    if (!_deployHardFail) return deployedReason({ detail: verified?.reason });
    return workNotCommittedReason({ files: [], diffStat: verified?.reason || 'Declared deploy outcome was not verified.' });
  }

  // #3447 GAP-8 — a no-commit / audit run is judged by its EXIT, not by leftover
  // needsInput residue. Two exit predicates, used for different decisions:
  //   • _hardFailExit — the process exited with a NON-zero code or a signal. A
  //     genuine failure; never promote it to a positive outcome.
  //   • _strictCleanExit — the process exited with code EXACTLY 0 (no signal). This
  //     must be STRICT: a genuine park is still RUNNING with NO exit code
  //     (null/undefined), so a null exit must NOT count as clean — otherwise we
  //     would steal a live WAITING.
  const _hardFailExit = (row?.exitCode != null && Number(row.exitCode) !== 0) || !!row?.signal;
  const _strictCleanExit = row?.exitCode != null && Number(row.exitCode) === 0 && !row?.signal;

  // A no-commit audit/artifact run that produced a usable summary is a real
  // completion, not a failure — fold it into SHIPPED so it is never mislabelled.
  // The summary IS the deliverable, so it promotes regardless of expected_outcome
  // (covers bare 'none' audits too — #3447 GAP-8) and regardless of a null/unknown
  // exit (legacy/reconcile rows carry no exit code). It is blocked ONLY by a hard
  // failure, so a genuinely failed run is never coerced to SHIPPED.
  if (!expectsCommit && !_hardFailExit) {
    const summary = row?.agentSummary ?? row?.summary ?? null;
    if (summary && String(summary).trim()) return applyClaimIntegrity(artifactShippedReason({ summary }), row);
  }

  // 2) WAITING_ON_YOU — the agent parked on a question. Skipped ONLY for a no-commit
  //    run that STRICTLY exited cleanly: its needsInput is stale residue, not a live
  //    park, so it must not freeze an audit row at ⚠️ Partial+needsInput (GAP-8). A
  //    null exit (still parked) keeps WAITING.
  const question = _questionOf(row);
  if ((_hasNeedsInput(row) || question) && !(!expectsCommit && _strictCleanExit)) {
    return waitingReason(question);
  }

  // 3) WORK_NOT_COMMITTED — uncommitted changes attributable to THIS run only.
  //    Scoped (run-window) so repo-ambient dirt and prior-run leftovers never
  //    count. The injected scopedDirty does the baselining.
  let dirty = { files: [], diffStat: '' };
  try { dirty = (await scopedDirty(row)) || { files: [], diffStat: '' }; } catch { dirty = { files: [], diffStat: '' }; }
  if (Array.isArray(dirty.files) && dirty.files.length > 0) {
    return workNotCommittedReason(dirty);
  }

  // COMPLETED_UNVERIFIED — a clean exit with nothing objective to confirm work.
  // Covers the declared 'none' outcome AND any no-commit/audit run that exited
  // cleanly without a summary or scoped dirt (#3447 GAP-8), so a bare audit lands
  // here rather than falling through to FAILED. Lenient exit handling preserved
  // from the original 'none' branch (a null exit on a clean legacy 'none' row still
  // reads unverified, not failed); it sits AFTER WAITING/dirty so it never steals a
  // live park or genuine uncommitted work.
  if (Number(row?.exitCode ?? 0) === 0 && !row?.signal && (expectedOutcome === 'none' || !expectsCommit)) {
    return completedUnverifiedReason();
  }

  // 4) FAILED — nothing shipped, nothing parked, nothing scoped-dirty.
  let tail = '';
  try { tail = (await readLogTail(row)) || ''; } catch { tail = ''; }
  const hardFailure = (row?.exitCode != null && Number(row.exitCode) !== 0) || !!row?.signal;
  if (expectedOutcome === 'commit' && !hardFailure && !String(tail || '').trim()) {
    return attributionFailureReason(attributionMiss?.reasonCode || 'ATTRIBUTION_NONE', {
      rejectedCommit: attributionMiss?.rejectedCommit || null,
      unrelatedCommitObserved: attributionMiss?.reasonCode === 'ATTRIBUTION_NONE' && (Array.isArray(commits) && commits.length > 0),
    });
  }
  return failedReason({ logTail: tail, exitCode: row?.exitCode ?? null, signal: row?.signal ?? null });
}
