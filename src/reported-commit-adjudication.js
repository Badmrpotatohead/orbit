// A reported hash can briefly race a freshly-written ref.  Keep this retry small:
// it matches the existing single 500ms reflection retry used by relay-client.
export const REPORTED_COMMIT_REFLECTION_RETRY_MS = 500;

/**
 * Check the named object twice before calling a reported commit claim false.
 * This deliberately never looks for a replacement commit: only the hash the
 * agent supplied may proceed to ownership verification.
 */
export async function adjudicateReportedCommitObject({
  reportedCommit,
  objectExists,
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  retryMs = REPORTED_COMMIT_REFLECTION_RETRY_MS,
} = {}) {
  const hash = String(reportedCommit || '').trim().toLowerCase();
  if (!/^[a-f0-9]{7,64}$/i.test(hash)) {
    return { ok: false, reason: 'invalid-reported-commit', hash: hash || null, attempts: 0 };
  }

  const check = async () => {
    try { return (await objectExists?.(hash)) === true; } catch { return false; }
  };

  if (await check()) return { ok: true, hash, attempts: 1, retryMs: 0 };
  await delay(retryMs);
  if (await check()) return { ok: true, hash, attempts: 2, retryMs };
  return {
    ok: false,
    reason: 'reported-commit-not-found',
    hash,
    attempts: 2,
    retryMs,
  };
}
