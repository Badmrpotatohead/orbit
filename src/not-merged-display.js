// Display-only (#8640). A run that finished complete, verified and pushed to a
// non-canonical remote branch is waiting to be merged; it did not fail. This
// reads evidence already recorded on the row. It never writes a verdict,
// delivery state or settlement field: Git still gates Shipped, and the row's
// existing settlement turns it Shipped once the commit reaches the canonical branch.
import { completionVerdictForRow } from './completion-verdict-authority.js';

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const CANONICAL_BRANCHES = new Set(['master', 'main', 'trunk', 'develop', 'head']);

function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim().startsWith('{')) return {};
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}

function branchName(ref) {
  const text = String(ref || '').trim();
  if (!text) return null;
  const name = text.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, '').replace(/^(?:origin|upstream)\//, '');
  return name && !CANONICAL_BRANCHES.has(name.toLowerCase()) ? name : null;
}

function firstBranch(candidates) {
  for (const candidate of candidates) {
    const name = branchName(candidate);
    if (name) return name;
  }
  return null;
}

function textOf(item) {
  return [item.notes, item.reportSummary, item.report_summary, item.displaySummary, item.summary]
    .filter(value => typeof value === 'string').join('\n');
}

export function notMergedDisplay(item) {
  if (!item || typeof item !== 'object') return null;
  const completion = completionVerdictForRow(item);
  if (completion.verdict !== 'failed' || completion.implementationCompleteness !== 'complete') return null;
  const commit = [item.commitVerifiedHash, item.commit_verified_hash, item.reportedCommitHash, item.reported_commit_hash]
    .map(value => String(value || '').trim()).find(value => COMMIT_RE.test(value));
  if (!commit) return null;

  const reason = asObject(item.terminalReason ?? item.terminal_reason);
  const evidence = asObject(reason.evidence);
  const provenance = asObject(asObject(item.runTruth).provenance);
  const text = textOf(item);
  const branch = firstBranch([
    ...(Array.isArray(provenance.candidateRefs) ? provenance.candidateRefs : []),
    ...(Array.isArray(evidence.candidateRefs) ? evidence.candidateRefs : []),
    provenance.ref, evidence.remoteBranch, evidence.pushedBranch, evidence.branch,
    item.pushedBranch, item.remoteBranch,
    (text.match(/\borigin\/([\w][\w./-]*[\w])/) || [])[1],
    (text.match(/\bbranch\s+`?([\w][\w./-]*\/[\w./-]*[\w])`?/i) || [])[1],
  ]);
  if (!branch) return null;

  const prUrl = item.prUrl || evidence.prUrl || (text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/) || [])[0] || null;
  const prNumber = item.prNumber ?? evidence.prNumber
    ?? (prUrl ? (String(prUrl).match(/\/pull\/(\d+)/) || [])[1] : null)
    ?? (text.match(/\bPR\s*#(\d+)/i) || [])[1] ?? null;
  return Object.freeze({
    branch, commit,
    prNumber: prNumber == null ? null : Number(prNumber),
    prUrl: prUrl || null,
    label: 'Not merged',
    detail: `Pushed to ${branch}${prNumber != null ? ` · PR #${prNumber}` : ''} — waiting to be merged`,
  });
}
