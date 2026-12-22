export const DEFAULT_AUTO_PUSH_RETRY_DELAYS_MS = Object.freeze([1_000, 3_000]);

const RETRYABLE_CATEGORIES = new Set([
  'timeout',
  'remote-unavailable',
  'unknown',
  // A missing tracked upstream can be a stale/ref-discovery failure. Retry it
  // within this run, but keep the attempt cap so a real configuration problem
  // is surfaced promptly.
  'no-upstream',
]);

const PERSISTENT_CATEGORIES = new Set([
  'auth-failed',
  'branch-protected',
  'detached-head',
  'hook-refused',
  'non-fast-forward',
]);

export function autoPushFailureCategory(result) {
  const structured = String(result?.push?.category || '').trim().toLowerCase();
  if (structured) return structured;
  const text = String(result?.statusMessage || result?.stderr || result?.fullStderr || '').toLowerCase();
  if (/publish target unresolved|no upstream|has no upstream branch/.test(text)) return 'no-upstream';
  if (/timed?\s*out/.test(text)) return 'timeout';
  if (/could not resolve host|network is unreachable|connection (?:refused|reset)|remote end hung up|temporary failure/.test(text)) return 'remote-unavailable';
  if (/authentication failed|permission denied|could not read username|invalid credentials|access denied/.test(text)) return 'auth-failed';
  if (/(?:\[pre-push\]|pre-push hook)/.test(text) && /(?:push blocked|failing required checks?|hook (?:refused|declined)|failed)/.test(text)) return 'hook-refused';
  if (/non-fast-forward|fetch first|rejected.*behind|failed to push some refs/.test(text)) return 'non-fast-forward';
  if (/protected branch|pre-receive hook declined|branch is protected/.test(text)) return 'branch-protected';
  if (/detached head|not currently on a branch/.test(text)) return 'detached-head';
  return 'unknown';
}

export function autoPushFailureAction(result) {
  const category = autoPushFailureCategory(result);
  const checks = Array.isArray(result?.push?.failingChecks)
    ? result.push.failingChecks.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  if (category === 'hook-refused') {
    const target = checks.length > 0 ? `the ${checks.join(', ')} baseline` : 'the named baseline';
    return `regenerate ${target}, review the diff, commit it, then push again`;
  }
  if (category === 'non-fast-forward') return 'inspect the divergence, integrate the tracked upstream safely, then push again';
  if (category === 'no-upstream') return 'configure or repair the tracked upstream, then push again';
  if (category === 'remote-unavailable' || category === 'timeout') return 'check network and remote availability, then retry the push';
  if (category === 'auth-failed') return 'repair Git credentials or remote permissions, then push again';
  if (category === 'branch-protected') return 'review the remote branch policy and use its approved publication path';
  if (category === 'detached-head') return 'configure an explicit publication branch, then push again';
  return 'inspect the push diagnostic above, correct the cause, then push again';
}

export function shouldRetryAutoPush(result, { pushRequired = true } = {}) {
  if (!pushRequired || result?.ok === true) return false;
  const category = autoPushFailureCategory(result);
  if (PERSISTENT_CATEGORIES.has(category)) return false;
  if (result?.skipped === true && category !== 'no-upstream') return false;
  return RETRYABLE_CATEGORIES.has(category);
}

export async function runBoundedAutoPushRetry({
  attempt,
  wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  delaysMs = DEFAULT_AUTO_PUSH_RETRY_DELAYS_MS,
  pushRequired = true,
  onFailure = () => {},
} = {}) {
  if (typeof attempt !== 'function') throw new TypeError('attempt is required');
  const delays = Array.isArray(delaysMs)
    ? delaysMs.map(Number).filter(ms => Number.isFinite(ms) && ms >= 0)
    : [...DEFAULT_AUTO_PUSH_RETRY_DELAYS_MS];
  let result;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    result = await attempt(attempts);
    if (result?.ok === true) return { ...result, autoPushAttempts: attempts };
    onFailure(result, { attempt: attempts, category: autoPushFailureCategory(result) });
    const delayMs = delays[attempts - 1];
    if (delayMs == null || !shouldRetryAutoPush(result, { pushRequired })) {
      return { ...result, autoPushAttempts: attempts };
    }
    await wait(delayMs);
  }
}
