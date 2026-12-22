import { isQueueChurnPath } from './paths.js';
import { assessCommitContaminationEvidence, CONTAMINATION_EVIDENCE_STATES } from './commit-contamination-evidence.js';

const SOURCE_PATH = /(^|\/)(src|app|lib|server|client|tests?)\/|\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|cs|php|vue|svelte)$/i;
const BOOKKEEPING_PATH = /^(?:COMPLETION_LOG(?:\.archive)?\.md|context\/(?:audits|handoffs|salvage)\/|orbit-mobile\/dist\/|\.gitattributes$|(?:scratchpad\/)?read-[^/]+\.cjs$|\.orbit-artifacts\/|results\/)/i;

export const QUARANTINE_VERDICTS = Object.freeze({
  SAFE_TO_RESUME: 'SAFE_TO_RESUME',
  NEEDS_ATTENTION: 'NEEDS_ATTENTION',
  CANNOT_TELL: 'CANNOT_TELL',
});

function pathOf(item) { return String(item?.path || '').trim(); }
function unique(values) { return [...new Set(values.filter(Boolean))]; }

// Orbit-managed bookkeeping paths (COMPLETION_LOG*, context/audits, context/salvage,
// .orbit-artifacts, results). Canonical predicate — the staged-patch guard imports
// this so the two layers cannot drift on what counts as bookkeeping.
export function isBookkeepingPath(path) {
  return BOOKKEEPING_PATH.test(String(path || ''));
}

export function isRejectedSourcePath(path) {
  return !BOOKKEEPING_PATH.test(String(path || '')) && SOURCE_PATH.test(String(path || ''));
}

// This is deliberately deterministic. Apollo's role here is a named, bounded
// safety check, not an open-ended chat that can suggest destructive git work.
export function decideCommitQuarantineVerdict(evidence = {}) {
  const assessed = assessCommitContaminationEvidence(evidence, { requireCommit: false });
  const classifications = Array.isArray(evidence.classifications)
    ? evidence.classifications.filter(item => !isQueueChurnPath(pathOf(item)))
    : [];
  const rejectedPaths = Array.isArray(evidence.rejectedPaths)
    ? unique(evidence.rejectedPaths.map(String)).filter(path => !isQueueChurnPath(path))
    : [];
  const hasCommitPathEvidence = Array.isArray(evidence.commitPaths);
  const commitPaths = new Set(unique((hasCommitPathEvidence ? evidence.commitPaths : []).map(String)));
  const ownersByPath = evidence.liveRunOwnership?.byPath || {};
  const concurrentPaths = unique(classifications
    .filter(item => item?.classification === 'CONCURRENT_CHANGED')
    .map(pathOf));
  // Never infer absence from a missing file list. Older quarantine records need
  // the historical fail-closed behavior until the commit list is available.
  const inCommitConcurrentPaths = hasCommitPathEvidence
    ? concurrentPaths.filter(path => commitPaths.has(path))
    : concurrentPaths;
  const outOfCommitConcurrentPaths = hasCommitPathEvidence
    ? concurrentPaths.filter(path => !commitPaths.has(path))
    : [];
  const unknownEvidence = classifications.length === 0
    || classifications.some(item => ['SNAPSHOT_UNKNOWN', 'UNCLASSIFIED'].includes(String(item?.classification || '')));
  // A concurrent change outside the commit proves the staging boundary held. It
  // is useful context, but it cannot contaminate this commit or identify a run.
  const missingOwners = inCommitConcurrentPaths.filter(path => !Array.isArray(ownersByPath[path]) || ownersByPath[path].length === 0);
  const rejectedSourcePaths = rejectedPaths.filter(isRejectedSourcePath);
  const commitPrompt = String(evidence.commitSubject || '').match(/\bPrompt\s*#(\d+)\b/i)?.[1] || null;
  const ownedRejectedSourcePaths = rejectedSourcePaths.filter(path => Array.isArray(ownersByPath[path]) && ownersByPath[path].length > 0);
  // An active owner proves there is a second actor, not that the quarantined
  // source change is safe. Only a git-verified Prompt tag can resolve a source
  // commit automatically; concurrent source edits always remain evidence.
  const unattributableSourcePaths = rejectedSourcePaths.filter(path => !commitPrompt);
  const result = {
    commitPaths: [...commitPaths], concurrentPaths, inCommitConcurrentPaths, outOfCommitConcurrentPaths,
    rejectedPaths, rejectedSourcePaths, missingOwners, commitPrompt, ownedRejectedSourcePaths,
    unattributableSourcePaths, evidenceState: assessed.state,
  };

  if (assessed.state === CONTAMINATION_EVIDENCE_STATES.COMMIT_MISMATCH) {
    return { verdict: QUARANTINE_VERDICTS.CANNOT_TELL, rule: 'contamination-evidence-missing', ...result };
  }
  if (assessed.state === CONTAMINATION_EVIDENCE_STATES.CHURN_ONLY) {
    return { verdict: QUARANTINE_VERDICTS.SAFE_TO_RESUME, rule: 'queue-churn-only', ...result };
  }
  // Missing ownership for a concurrent file inside the commit is genuine
  // source evidence even if this old marker did not persist rejected paths.
  if (missingOwners.length > 0) {
    return { verdict: QUARANTINE_VERDICTS.CANNOT_TELL, ...result };
  }
  if (assessed.state === CONTAMINATION_EVIDENCE_STATES.MISSING) {
    if (hasCommitPathEvidence && concurrentPaths.length > 0 && inCommitConcurrentPaths.length === 0) {
      return { verdict: QUARANTINE_VERDICTS.SAFE_TO_RESUME, rule: 'out-of-commit-boundary-held', ...result };
    }
    return { verdict: QUARANTINE_VERDICTS.CANNOT_TELL, rule: 'contamination-evidence-missing', ...result };
  }
  // Bookkeeping-only quarantines are safe even when old markers lack the
  // original classification list: git has already verified the commit files.
  if (rejectedPaths.every(isBookkeepingPath)) {
    return { verdict: QUARANTINE_VERDICTS.SAFE_TO_RESUME, rule: 'bookkeeping-only', ...result };
  }
  if (rejectedSourcePaths.length > 0 && commitPrompt && inCommitConcurrentPaths.length === 0) {
    return { verdict: QUARANTINE_VERDICTS.SAFE_TO_RESUME, rule: 'commit-tagged-known-prompt', ...result };
  }
  if (unattributableSourcePaths.length > 0 || unknownEvidence) return { verdict: QUARANTINE_VERDICTS.CANNOT_TELL, ...result };
  return { verdict: QUARANTINE_VERDICTS.CANNOT_TELL, ...result };
}

export function buildQuarantineInvestigationBrief({ projectPath, evidence = {}, decision = {} } = {}) {
  const classifications = Array.isArray(evidence.classifications) ? evidence.classifications : [];
  const listed = classifications.length
    ? classifications.map(item => `- ${pathOf(item) || 'Unknown path'}: ${String(item?.classification || 'UNCLASSIFIED')}`).join('\n')
    : '- No classification data was recorded.';
  const rejected = Array.isArray(evidence.rejectedPaths) && evidence.rejectedPaths.length
    ? evidence.rejectedPaths.map(path => `- ${path}`).join('\n')
    : '- None recorded.';
  return [
    'Orbit commit-quarantine investigation',
    `Project path: ${projectPath || 'unknown'}`,
    `Quarantined commit hash: ${evidence.commitHash || 'unknown'}`,
    'Guard classification list:', listed,
    'Rejected paths:', rejected,
    `Files with missing live-run ownership: ${(decision.missingOwners || []).join(', ') || 'none'}`,
    'Question to answer: is this commit safe to attribute and resume?',
    'Do not change files or run write commands; report your conclusion and the evidence that supports it.',
  ].join('\n');
}
