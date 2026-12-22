export const PROMPT_NUM_RE = /(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)\s*[-\u2013\u2014:]\s*(.*)/i;
export const PROMPT_TITLE_IDENTITY_RE = /^\s*(?:\[[^\]]+\]\s*)?(?:Prompt\s*)?#(?:\d+(?:[a-z]+)?(?:~\d+)?|NEXT)\b\s*(?:[-\u2013\u2014:]\s*)?/i;

const SEMANTIC_DIFF_MATCHES = new Set(['full', 'partial', 'mismatch', 'unreadable']);

export function normalizeSemanticDiffMatch(value) {
  const match = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SEMANTIC_DIFF_MATCHES.has(match) ? match : 'unreadable';
}

export function isPromptCommitSubject(subject, promptNumber) {
  const number = String(promptNumber ?? '').trim().replace(/^#/, '');
  if (!number) return false;
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\b)Prompt\\s*#${escaped}(?:\\s|$)`, 'i').test(String(subject || ''));
}

export function resolveSemanticDiffCommitRange({ commitHash, promptNumber, parents = [], commits = [] } = {}) {
  const promptCommit = parents.length > 2
    ? commits.find((entry) => entry && isPromptCommitSubject(entry.subject, promptNumber))
    : null;
  const target = promptCommit?.hash || commitHash;
  return {
    base: promptCommit ? `${target}^1` : `${commitHash}~1`,
    target,
    semanticCommitHash: target,
    resolvedPromptCommit: Boolean(promptCommit),
  };
}
