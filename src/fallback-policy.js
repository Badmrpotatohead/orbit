const PRESERVED_WORK_FAILURES = new Set([
  'COMMIT_BOUNDARY_MISMATCH',
  'STAGED_PATCH_BLOCKED_PREEXISTING',
  'STAGED_PATCH_BLOCKED_CONCURRENT',
  'ATTRIBUTION_FAILURE',
  'COMMIT_ATTRIBUTION_FAILURE',
]);

const AUTO_FALLBACK_FAILURES = new Set([
  // The PROVIDER declined for capacity, not the account's allowance. Another model is
  // the correct response — but only when nothing was written: the preserved-work gate
  // above still stops a fallback re-running over a run's own uncommitted files.
  'capacity',
  'provider_at_capacity',
  'launch_failed',
  'failed_setup',
  'quota',
  'auth',
  'startup_failure',
  'spawn_error',
]);

function object(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

/**
 * Auto-fallback is intentionally narrow: only failures that prove no work ran
 * may start a new attempt.  Any preserved-work evidence leaves recovery to the
 * operator and the guarded, path-scoped commit flow.
 */
export function resolveFallbackPolicy(row = {}, { failureReason = '', scannedText = '' } = {}) {
  const metadata = object(row.metadata);
  const terminal = object(row.terminal_reason);
  const evidence = terminal.evidence || {};
  const text = [row.error, metadata.notes, metadata.guardNote, terminal.headline, evidence.note, scannedText]
    .filter(Boolean).join('\n');
  const failureClass = String(terminal.failureClass || terminal.code || metadata.failureClass || metadata.failure_class || '').toUpperCase();
  const preserved = [];

  if (row.commit_verified_hash) preserved.push('commit_verified_hash');
  if (PRESERVED_WORK_FAILURES.has(failureClass)) preserved.push(failureClass);
  if (/\b(?:commit[_ -]?boundary[_ -]?mismatch|staged[_ -]?patch[_ -]?blocked[_ -]?preexisting|attribution failure)\b/i.test(text)) preserved.push('failure evidence');
  if (/work is preserved in the worktree|preserved worktree/i.test(text)) preserved.push('worktree guard note');
  // Structured flag beats prose. The regexes above only match phrasings that happened to
  // exist when they were written, so a state that records preservation as DATA — a held
  // commit, a provider refusal — was invisible to them and would have been auto-fallen
  // back over its own uncommitted work. Observed with BLC #1043: 896 lines in the tree
  // and no phrase above matching.
  if (evidence.worktreePreserved === true) preserved.push('worktreePreserved evidence');

  if (preserved.length) return { autoFallback: false, preservedWork: true, evidence: [...new Set(preserved)] };
  // A different provider receives the same prompt and the same byte ceiling.
  // This setup refusal cannot be repaired by cross-provider fallback.
  if (String(row.launch_stage_reason || '').startsWith('Queued spawn payload too large:')) {
    return { autoFallback: false, preservedWork: false, evidence: ['deterministic payload limit'] };
  }
  const normalizedReason = String(failureReason || '').trim().toLowerCase();
  return {
    autoFallback: AUTO_FALLBACK_FAILURES.has(normalizedReason),
    preservedWork: false,
    evidence: AUTO_FALLBACK_FAILURES.has(normalizedReason) ? [normalizedReason] : ['unsupported failure class'],
  };
}

export function fallbackRetryLabel(row = {}) {
  const number = row.authoritative_prompt_number || row.prompt_number || null;
  return number ? `#${number} · retry` : '# TBD · retry';
}
