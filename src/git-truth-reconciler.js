import { execFile } from './managed-child-process.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { verifyResolvedCommitReachability } from './reported-commit-verification.js';
import { runBootIoOperation } from './boot-io-context.js';
import { readCompletionLog } from './completion-log.js';
import { resolvePublicationDestination } from './completion-publication-destination.js';

const execFileAsync = promisify(execFile);

export const GIT_TRUTH_RECONCILER_VERSION = '1';
export const DEFAULT_GIT_TRUTH_WINDOW_HOURS = 48;
const FULL_HASH_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const CANDIDATE_HASH_RE = /\b[a-f0-9]{7,64}\b/ig;
const ELIGIBLE_VERDICTS = new Set(['failed', 'partial', 'evidence_incomplete']);
// F20 (PC rerun 2026-08-07): the stuck-card class is rows parked in `finalizing`
// that never settle — q224/q246 sat 40-90+ min with a subject-matching commit
// reachable on canonical while the sweep reported `scanned=11 healed=0`, because
// neither the SQL nor this predicate ever selected a non-terminal row. They are
// eligible only once their finalization budget is spent, so a live reconciliation
// is never raced.
const STALE_FINALIZING_GRACE_MS = 60_000;
const FINALIZING_FALLBACK_STALE_MS = 10 * 60 * 1000;

export function finalizingStaleAtMs(row) {
  const deadline = Date.parse(row?.finalizing_deadline_at || '');
  if (Number.isFinite(deadline)) return deadline + STALE_FINALIZING_GRACE_MS;
  const started = Date.parse(row?.finalizing_started_at || row?.updated_at || '');
  if (Number.isFinite(started)) return started + FINALIZING_FALLBACK_STALE_MS;
  return null;
}
const CANDIDATE_PRIORITY = Object.freeze({
  commit_verified_hash: 400,
  completion_log_commit: 300,
  reported_commit_hash: 200,
  deterministic_note: 100,
  // Settlement-class fix (2026-08-06, book q372): a canonical-history subject
  // scan. Lowest priority — recorded evidence wins when both are valid — but
  // it is the ONLY source that can heal a row whose recorded hashes are all
  // wrong (q372's report carried the template placeholder 8a4b2c1d while its
  // real commit sat on master, so the reconciler had no valid candidate).
  canonical_subject_match: 50,
});

// Strict form for proactive history scanning: require the literal #N (or
// Prompt #N). The shared verification regex also accepts bare numbers, which
// is fine for checking a recorded hash but over-matches when searching
// subjects (e.g. "gate-54" must not become a candidate for prompt #54).
export function promptCommitSubjectScanRegex(promptNumber) {
  const label = normalizePromptLabel(promptNumber);
  if (!label) return null;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\W)(?:Prompt\\s*)?#0*${escaped}(?![a-z\\d~])`, 'i');
}

async function loadCanonicalSubjectHistory(truth, runGit, limit = 300) {
  const res = await runGit(truth.projectRoot, ['log', `--format=%H%x09%s`, `-${limit}`, truth.canonicalTip]);
  if (res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((line) => {
    const tab = line.indexOf('\t');
    if (tab <= 0) return null;
    return { hash: line.slice(0, tab).trim().toLowerCase(), subject: line.slice(tab + 1) };
  }).filter(Boolean);
}

function parseJson(value, fallback = null) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function boundedText(value, max = 500) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalizeHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  return /^[a-f0-9]{7,64}$/i.test(hash) ? hash : null;
}

function normalizePromptLabel(value) {
  const raw = String(value || '').trim().replace(/^#/, '');
  const match = raw.match(/^0*(\d+)([a-z]*)(?:~(\d+))?$/i);
  if (!match) return raw.toLowerCase() || null;
  return `${Number(match[1])}${String(match[2] || '').toLowerCase()}${match[3] ? `~${Number(match[3])}` : ''}`;
}

export function promptCommitMessageRegex(promptNumber) {
  const label = normalizePromptLabel(promptNumber);
  if (!label) return null;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\W)(?:Prompt\\s*)?#?0*${escaped}(?![a-z\\d~])`, 'i');
}

function currentVerdictSource(row) {
  const evidence = parseJson(row?.verdict_evidence, {});
  if (evidence?.source) return String(evidence.source).trim().toLowerCase();
  if (row?.verdict_source === 'manual') return 'manual';
  return null;
}

export function isGitTruthEligibleRow(row, { nowMs = Date.now(), windowHours = DEFAULT_GIT_TRUTH_WINDOW_HOURS } = {}) {
  const status = String(row?.status || '').trim().toLowerCase();
  const verdict = String(row?.verdict || '').trim().toLowerCase();
  const effectiveVerdict = verdict || status;
  const terminalState = String(parseJson(row?.terminal_reason, {})?.state || '').trim().toUpperCase();
  if (status === 'cancelled' || row?.cancelled_by_user === 1) return false;
  if (String(row?.expected_outcome || 'commit').trim().toLowerCase() === 'none') return false;
  // A stale `finalizing` row carries no verdict yet, so it can never be an
  // intentional human judgement — admit it once its budget is spent and let the
  // candidate scan decide. A finalizing row still inside its budget is skipped.
  const staleFinalizing = status === 'finalizing' && !verdict;
  if (staleFinalizing) {
    const staleAt = finalizingStaleAtMs(row);
    if (!Number.isFinite(staleAt) || nowMs < staleAt) return false;
  } else if (!ELIGIBLE_VERDICTS.has(effectiveVerdict) && terminalState !== 'REMOTE_STATUS_UNKNOWN') {
    return false;
  }
  // A current manual Failed/Partial is an intentional human verdict. Historical
  // resolve-shipped repair events are not a veto: only the current manual verdict
  // is protected from automation.
  if (currentVerdictSource(row) === 'manual' && (effectiveVerdict === 'failed' || effectiveVerdict === 'partial')) return false;
  const observedAt = Date.parse(row?.completed_at || row?.updated_at || row?.created_at || '');
  const boundedHours = Math.max(1, Math.min(24 * 30, Number(windowHours) || DEFAULT_GIT_TRUTH_WINDOW_HOURS));
  return Number.isFinite(observedAt) && observedAt >= nowMs - boundedHours * 60 * 60 * 1000;
}

export function ensureGitTruthReconciliationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_truth_checks (
      queue_row_id INTEGER PRIMARY KEY,
      last_git_truth_check_at TEXT NOT NULL,
      last_checked_canonical_tip TEXT,
      last_checked_candidate_hash_set TEXT NOT NULL,
      result TEXT NOT NULL,
      diagnostic TEXT,
      FOREIGN KEY(queue_row_id) REFERENCES prompts(id)
    );
    CREATE TABLE IF NOT EXISTS git_truth_correction_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      correction_key TEXT NOT NULL UNIQUE,
      row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      previous_state TEXT NOT NULL,
      corrected_state TEXT NOT NULL,
      candidate_hash TEXT NOT NULL,
      candidate_source TEXT NOT NULL,
      canonical_ref TEXT NOT NULL,
      canonical_tip TEXT NOT NULL,
      corrected_at TEXT NOT NULL,
      reconciler_version TEXT NOT NULL,
      FOREIGN KEY(row_id) REFERENCES prompts(id)
    );
    CREATE INDEX IF NOT EXISTS idx_git_truth_events_corrected_at
      ON git_truth_correction_events(corrected_at, project);
  `);
}

export function getGitTruthCorrectionSummary(db, { since = null } = {}) {
  ensureGitTruthReconciliationSchema(db);
  const rows = since
    ? db.prepare(`SELECT project, COUNT(*) AS count FROM git_truth_correction_events WHERE corrected_at >= ? GROUP BY project ORDER BY project`).all(since)
    : db.prepare(`SELECT project, COUNT(*) AS count FROM git_truth_correction_events GROUP BY project ORDER BY project`).all();
  return {
    total: rows.reduce((sum, row) => sum + Number(row.count || 0), 0),
    projects: rows.map(row => ({ project: row.project, count: Number(row.count || 0) })),
  };
}

export function formatGitTruthCorrectionPattern(summary, projectConfig = {}) {
  if (!summary?.total) return null;
  const breakdown = summary.projects.map(({ project, count }) => {
    const name = projectConfig?.[project]?.display_name || projectConfig?.[project]?.displayName || project;
    return `${name} ${count}`;
  }).join(', ');
  return {
    id: 'git-truth-corrections-today',
    category: 'failure_rate',
    icon: 'published_with_changes',
    tone: 'green',
    text: `${summary.total} verdict${summary.total === 1 ? '' : 's'} corrected from Git today${breakdown ? `: ${breakdown}.` : '.'}`,
  };
}

export function parseRowAttributedCompletionLog(content) {
  const byRow = new Map();
  const blocks = String(content || '').split(/(?=^##\s+PROMPT\s+#)/gmi);
  for (const block of blocks) {
    const rowId = block.match(/^\*\*Queue Row ID:\*\*\s*q?(\d+)\s*$/mi)?.[1];
    const commit = normalizeHash(block.match(/^\*\*Commit:\*\*\s*([a-f0-9]{7,64})\s*$/mi)?.[1]);
    if (!rowId || !commit) continue;
    const promptNumber = normalizePromptLabel(block.match(/^##\s+PROMPT\s+#([^\s—-]+)/mi)?.[1]);
    const key = Number(rowId);
    const entries = byRow.get(key) || [];
    entries.push({ rawHash: commit, promptNumber, rowAttributed: true });
    byRow.set(key, entries);
  }
  return byRow;
}

export async function defaultRunGit(cwd, args) {
  return runBootIoOperation(`git-truth.git:${args?.[0] || 'git'}`, async () => {
    try {
    const { stdout = '', stderr = '' } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { status: 0, stdout, stderr };
    } catch (error) {
      return {
        status: Number.isInteger(error?.code) ? error.code : 1,
        stdout: String(error?.stdout || ''),
        stderr: String(error?.stderr || error?.message || ''),
      };
    }
  });
}

export async function resolveFullCommitHash(runGit, projectRoot, rawHash) {
  const hash = normalizeHash(rawHash);
  if (!hash) return { ok: false, reason: 'invalid_hash' };
  if (FULL_HASH_RE.test(hash)) {
    const exists = await runGit(projectRoot, ['cat-file', '-e', `${hash}^{commit}`]);
    return exists.status === 0 ? { ok: true, hash } : { ok: false, reason: 'nonexistent' };
  }
  const disambiguated = await runGit(projectRoot, ['rev-parse', `--disambiguate=${hash}`]);
  if (disambiguated.status !== 0) return { ok: false, reason: 'nonexistent' };
  const possible = [...new Set(String(disambiguated.stdout || '').split(/\r?\n/).map(value => value.trim().toLowerCase()).filter(FULL_HASH_RE.test.bind(FULL_HASH_RE)))];
  const commits = [];
  for (const fullHash of possible) {
    const type = await runGit(projectRoot, ['cat-file', '-t', fullHash]);
    if (type.status === 0 && String(type.stdout || '').trim() === 'commit') commits.push(fullHash);
  }
  if (commits.length === 0) return { ok: false, reason: 'nonexistent' };
  if (commits.length !== 1) return { ok: false, reason: 'ambiguous_short_hash' };
  return { ok: true, hash: commits[0] };
}

function noteHashes(row) {
  const metadata = parseJson(row?.metadata, {});
  const deterministic = [
    metadata?.deterministicNote,
    metadata?.deterministic_note,
    metadata?.completionNote,
    row?.report_summary,
    row?.error,
    row?.stderr,
  ].filter(Boolean).join('\n');
  return [...new Set((deterministic.match(CANDIDATE_HASH_RE) || []).map(normalizeHash).filter(Boolean))];
}

function rawCandidatesForRow(row, completionEntries = []) {
  const candidates = [];
  const push = (source, rawHash, extra = {}) => {
    const normalized = normalizeHash(rawHash);
    if (!normalized) return;
    candidates.push({ source, rawHash: normalized, priority: CANDIDATE_PRIORITY[source], ...extra });
  };
  push('commit_verified_hash', row.commit_verified_hash);
  for (const entry of completionEntries) push('completion_log_commit', entry.rawHash, entry);
  push('reported_commit_hash', row.reported_commit_hash);
  for (const hash of noteHashes(row)) push('deterministic_note', hash);
  return candidates;
}

async function captureProjectTruth(project, runGit) {
  const configuredRoot = String(project?.path || '').trim();
  if (!configuredRoot || !existsSync(configuredRoot)) return { ok: false, reason: 'missing_project_root' };
  const projectRoot = resolve(configuredRoot);
  const root = await runGit(projectRoot, ['rev-parse', '--show-toplevel']);
  if (root.status !== 0) return { ok: false, reason: 'project_root_not_repository' };
  // #7187 — one destination for the whole pass. The fetched remote ref is the
  // publication truth; the local branch is integration truth. Checkout HEAD is
  // neither, and is only reached when the project configures no canonical
  // branch at all (previously it was the DEFAULT, which is how a checkout 63
  // commits behind origin/main answered publication questions).
  const destination = resolvePublicationDestination(project);
  const candidateRefs = [
    ...destination.integrationRefs,
    ...(destination.configured ? [] : [project?.git?.canonicalBranch, 'HEAD']),
  ].map(value => String(value || '').trim()).filter(Boolean);
  for (const canonicalRef of candidateRefs) {
    // eslint-disable-next-line no-await-in-loop -- ordered by authority; the first resolvable ref wins
    const tip = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
    const canonicalTip = String(tip.stdout || '').trim().toLowerCase();
    if (tip.status === 0 && FULL_HASH_RE.test(canonicalTip)) {
      return { ok: true, projectRoot, canonicalRef, canonicalTip, destination };
    }
  }
  return { ok: false, reason: 'missing_canonical_ref', canonicalRef: candidateRefs[0] || null, destination };
}

function loadCompletionRows(project) {
  const root = String(project?.path || '').trim();
  if (!root) return new Map();
  const merged = new Map();
  const path = resolve(root, project?.completion_log || 'COMPLETION_LOG.md');
  const parsed = parseRowAttributedCompletionLog(readCompletionLog(path).content);
  for (const [rowId, entries] of parsed) merged.set(rowId, entries);
  return merged;
}

function persistedOwnership(db, row, fullHash) {
  try {
    return db.prepare(`
      SELECT * FROM prompt_commit_ownership
       WHERE project = ? AND queue_row_id = ? AND is_task_commit = 1
         AND (LOWER(commit_hash) = LOWER(?) OR LOWER(?) LIKE LOWER(commit_hash) || '%')
       ORDER BY id DESC LIMIT 1
    `).get(row.project, row.id, fullHash, fullHash) || null;
  } catch { return null; }
}

async function resolveAndVerifyCandidate({ candidate, row, truth, db, runGit, verifiedAt }) {
  const resolved = await resolveFullCommitHash(runGit, truth.projectRoot, candidate.rawHash);
  if (!resolved.ok) return { ...candidate, valid: false, reason: resolved.reason };
  const fullHash = resolved.hash;
  const ownership = persistedOwnership(db, row, fullHash);
  const messageResult = await runGit(truth.projectRoot, ['show', '-s', '--format=%B', fullHash]);
  const promptMatcher = promptCommitMessageRegex(row.authoritative_prompt_number || row.prompt_number);
  const promptMatched = messageResult.status === 0 && !!promptMatcher?.test(String(messageResult.stdout || ''));
  const completionRowMatched = candidate.source === 'completion_log_commit' && candidate.rowAttributed === true;
  const attributable = !!ownership || promptMatched || completionRowMatched;
  if (!attributable) return { ...candidate, fullHash, valid: false, reason: 'unattributable' };
  const reachability = await verifyResolvedCommitReachability({
    projectRoot: truth.projectRoot,
    candidateHash: fullHash,
    canonicalTip: truth.canonicalTip,
    isReachable: async (root, hash, tip) => (await runGit(root, ['merge-base', '--is-ancestor', hash, tip])).status === 0,
  });
  return {
    ...candidate,
    fullHash,
    valid: true,
    reachable: reachability.ok,
    attribution: {
      proven: true,
      method: ownership ? 'prompt_commit_ownership' : promptMatched ? 'prompt_number_match' : 'completion_log_queue_row_id',
      queueRowId: Number(row.id),
      promptNumber: normalizePromptLabel(row.authoritative_prompt_number || row.prompt_number),
    },
    verifiedAt,
  };
}

function saveCheck(db, rowId, { checkedAt, canonicalTip = null, candidateHashSet = [], result, diagnostic = null }) {
  db.prepare(`
    INSERT INTO git_truth_checks
      (queue_row_id, last_git_truth_check_at, last_checked_canonical_tip,
       last_checked_candidate_hash_set, result, diagnostic)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(queue_row_id) DO UPDATE SET
      last_git_truth_check_at = excluded.last_git_truth_check_at,
      last_checked_canonical_tip = excluded.last_checked_canonical_tip,
      last_checked_candidate_hash_set = excluded.last_checked_candidate_hash_set,
      result = excluded.result,
      diagnostic = excluded.diagnostic
  `).run(rowId, checkedAt, canonicalTip, JSON.stringify(candidateHashSet), JSON.stringify(result), diagnostic == null ? null : boundedText(diagnostic));
}

function selectWinner(candidates) {
  const valid = candidates.filter(candidate => candidate.valid);
  if (!valid.length) return { winner: null, conflict: false, reason: 'no_attributable_commit' };
  const hashes = new Set(valid.map(candidate => candidate.fullHash));
  const strongest = Math.max(...valid.map(candidate => candidate.priority));
  const strongestCandidates = valid.filter(candidate => candidate.priority === strongest);
  const strongestHashes = new Set(strongestCandidates.map(candidate => candidate.fullHash));
  if (strongestHashes.size !== 1) return { winner: null, conflict: true, reason: 'strongest_candidates_disagree' };
  const winner = strongestCandidates[0];
  if (!winner.reachable) {
    return { winner: null, conflict: hashes.size > 1, reason: valid.some(candidate => candidate.reachable) ? 'weaker_candidate_reachable' : 'not_reachable' };
  }
  return { winner, conflict: hashes.size > 1, reason: hashes.size > 1 ? 'strongest_reachable_with_conflict' : 'reachable' };
}

function eligibleRows(db) {
  return db.prepare(`
    SELECT * FROM prompts
     WHERE status IN ('failed', 'partial', 'evidence_incomplete')
        OR (status = 'finalizing' AND verdict IS NULL)
        OR terminal_reason LIKE '%REMOTE_STATUS_UNKNOWN%'
     ORDER BY project, id
  `).all();
}

export function createGitTruthReconciler({
  db,
  projects,
  setVerdict,
  runGit = defaultRunGit,
  log = () => {},
  now = () => new Date(),
  windowHours = DEFAULT_GIT_TRUTH_WINDOW_HOURS,
} = {}) {
  if (!db || typeof db.prepare !== 'function') throw new Error('git-truth reconciler requires a database');
  if (typeof setVerdict !== 'function') throw new Error('git-truth reconciler requires the canonical verdict writer');
  ensureGitTruthReconciliationSchema(db);

  return {
    async sweep({ windowHours: requestedWindow = windowHours } = {}) {
      const started = now();
      const checkedAt = started.toISOString();
      const currentProjects = typeof projects === 'function' ? projects() : projects || {};
      const rows = eligibleRows(db).filter(row => isGitTruthEligibleRow(row, {
        nowMs: started.getTime(),
        windowHours: requestedWindow,
      }));
      const grouped = new Map();
      for (const row of rows) grouped.set(row.project, [...(grouped.get(row.project) || []), row]);
      const summary = { scanned: rows.length, healed: 0, skipped: 0, conflicts: 0, diagnostics: 0 };

      for (const [projectSlug, projectRows] of grouped) {
        const project = currentProjects?.[projectSlug];
        const truth = project ? await captureProjectTruth(project, runGit) : { ok: false, reason: 'missing_project_config' };
        const completionRows = truth.ok ? loadCompletionRows(project) : new Map();
        const subjectHistory = truth.ok ? await loadCanonicalSubjectHistory(truth, runGit) : [];
        if (!truth.ok) {
          for (const row of projectRows) {
            saveCheck(db, row.id, {
              checkedAt,
              candidateHashSet: rawCandidatesForRow(row).map(candidate => `${candidate.source}:${candidate.rawHash}`).sort(),
              result: { state: 'diagnostic', reason: truth.reason },
              diagnostic: truth.reason,
            });
            summary.diagnostics += 1;
          }
          continue;
        }

        for (const row of projectRows) {
          const rawCandidates = rawCandidatesForRow(row, completionRows.get(Number(row.id)) || []);
          const scanRe = promptCommitSubjectScanRegex(row.authoritative_prompt_number || row.prompt_number);
          if (scanRe && subjectHistory.length) {
            const knownPrefixes = new Set(rawCandidates.map(candidate => candidate.rawHash.slice(0, 8)));
            let scanned = 0;
            for (const entry of subjectHistory) {
              if (scanned >= 2) break;
              if (!scanRe.test(entry.subject)) continue;
              if (knownPrefixes.has(entry.hash.slice(0, 8))) continue;
              rawCandidates.push({ source: 'canonical_subject_match', rawHash: entry.hash, priority: CANDIDATE_PRIORITY.canonical_subject_match });
              knownPrefixes.add(entry.hash.slice(0, 8));
              scanned += 1;
            }
          }
          const resolvedCandidates = [];
          for (const candidate of rawCandidates) {
            resolvedCandidates.push(await resolveAndVerifyCandidate({ candidate, row, truth, db, runGit, verifiedAt: checkedAt }));
          }
          const candidateHashSet = resolvedCandidates.map(candidate => `${candidate.source}:${candidate.fullHash || candidate.rawHash}:${candidate.valid ? 'valid' : candidate.reason}`).sort();
          const previousCheck = db.prepare('SELECT * FROM git_truth_checks WHERE queue_row_id = ?').get(row.id);
          if (previousCheck
            && previousCheck.last_checked_canonical_tip === truth.canonicalTip
            && previousCheck.last_checked_candidate_hash_set === JSON.stringify(candidateHashSet)) {
            summary.skipped += 1;
            continue;
          }

          const selection = selectWinner(resolvedCandidates);
          if (!selection.winner) {
            if (selection.conflict) summary.conflicts += 1;
            // F20: a bare `scanned=N healed=0` is undiagnosable in the field.
            // Name the row and why every candidate lost.
            log(`[git-truth] q${row.id} not-healed reason=${selection.reason} status=${row.status} candidates=${candidateHashSet.length ? candidateHashSet.join(',') : 'none'}`);
            saveCheck(db, row.id, {
              checkedAt,
              canonicalTip: truth.canonicalTip,
              candidateHashSet,
              result: {
                state: selection.conflict ? 'candidate_conflict' : 'not_healed',
                reason: selection.reason,
                candidates: resolvedCandidates.map(candidate => ({
                  source: candidate.source,
                  hash: candidate.fullHash || candidate.rawHash,
                  valid: candidate.valid,
                  reachable: candidate.reachable === true,
                  reason: candidate.reason || null,
                })),
              },
            });
            continue;
          }

          const winner = selection.winner;
          const previousState = String(row.verdict || row.status || '').toLowerCase();
          const verification = {
            projectRoot: truth.projectRoot,
            canonicalRef: truth.canonicalRef,
            attribution: winner.attribution,
            fullHashReachability: { hash: winner.fullHash, reachable: true },
            canonicalTip: truth.canonicalTip,
            candidateSource: winner.source,
            verifiedAt: checkedAt,
          };
          const correctionKey = `${row.id}:canonical_git_contradiction:${winner.fullHash}:${truth.canonicalTip}`;
          const result = setVerdict(row.id, 'shipped', {
            source: 'git_truth_reconciler',
            correctionReason: 'canonical_git_contradiction',
            evidence: {
              writer: 'git-truth-reconciler',
              commit: winner.fullHash,
              candidateProvenance: winner.source,
              gitTruthVerification: verification,
              canonicalVerdict: {
                terminalState: 'SHIPPED',
                commitEvidence: { attributed: true, reachable: true, hash: winner.fullHash },
              },
            },
            terminalReason: {
              state: 'SHIPPED',
              headline: `Shipped — attributed commit is present on ${truth.canonicalRef}`,
              evidence: {
                source: 'git_truth_reconciler',
                candidateSource: winner.source,
                commit: winner.fullHash,
                canonicalRef: truth.canonicalRef,
                canonicalTip: truth.canonicalTip,
              },
            },
            correction: {
              key: correctionKey,
              oldVerdict: previousState,
              newVerdict: 'shipped',
              expectedPreviousVerdict: String(row.verdict || row.status || '').toLowerCase(),
              message: `Status corrected from ${previousState} to shipped because its attributed commit is on the canonical branch.`,
              event: {
                project: projectSlug,
                previousState,
                correctedState: 'shipped',
                candidateHash: winner.fullHash,
                candidateSource: winner.source,
                canonicalRef: truth.canonicalRef,
                canonicalTip: truth.canonicalTip,
                correctedAt: checkedAt,
                reconcilerVersion: GIT_TRUTH_RECONCILER_VERSION,
              },
            },
            error: null,
            stderr: null,
          });
          const healed = result?.changed === true && result?.row?.verdict === 'shipped';
          saveCheck(db, row.id, {
            checkedAt,
            canonicalTip: truth.canonicalTip,
            candidateHashSet,
            result: { state: healed ? 'healed' : 'not_healed', reason: healed ? selection.reason : result?.reason || 'writer_rejected' },
          });
          if (healed) {
            summary.healed += 1;
            log(`[git-truth] q${row.id} ${previousState} -> shipped hash=${winner.fullHash} source=${winner.source} ref=${truth.canonicalRef}`);
          } else {
            log(`[git-truth] q${row.id} writer-rejected reason=${result?.reason || 'unknown'} status=${row.status} hash=${winner.fullHash} source=${winner.source}`);
          }
        }
      }
      return summary;
    },
  };
}
