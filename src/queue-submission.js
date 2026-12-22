import { createHash } from 'node:crypto';

// #8408: replace the unbounded pre-insert wait, not the authority checks.
// The incident had two 90s caller failures with queueDbMs=0, followed by
// two successful inserts 27ms apart. 20s is the requested queue-path budget,
// leaving 70s before the existing MCP boundary; implicit retries last 15min.
export const QUEUE_SUBMISSION_GIT_BUDGET_MS = 20_000;
export const QUEUE_SUBMISSION_WINDOW_MS = 15 * 60_000;
export const queueSubmissionContext = Symbol('queueSubmissionContext');

export function submissionIdentity(args, submitter = {}) {
  const callerKey = submitter?.callerKey;
  const caller = callerKey && !['unauthenticated:unknown', 'loopback:anonymous'].includes(callerKey)
    ? callerKey : submitter?.sessionId || 'local';
  const explicit = args.idempotency_key != null;
  if (explicit && (typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim() || args.idempotency_key.length > 512)) {
    throw new Error('idempotency_key must be a non-empty string of at most 512 characters.');
  }
  const content = String(args.content || '').replace(/\r\n?/g, '\n').trim();
  const retryKey = explicit ? args.idempotency_key : `orbit-auto:${createHash('sha256').update(content).digest('hex')}`;
  const digest = createHash('sha256').update(JSON.stringify([caller, args.project, retryKey])).digest('hex');
  return { key: digest, retryKey, explicit };
}

export function findQueueSubmission(db, project, identity, now = Date.now()) {
  const since = identity.explicit ? null : new Date(now - QUEUE_SUBMISSION_WINDOW_MS).toISOString().replace('T', ' ').replace('Z', '');
  return db.prepare(`SELECT id, prompt_number, status FROM (
    SELECT id, prompt_number, status, project, submission_key, created_at FROM prompts
    UNION ALL
    SELECT id, prompt_number, status, project, submission_key, created_at FROM prompts_archive
  ) WHERE project = ? AND submission_key = ? AND (? IS NULL OR created_at >= ?)
    ORDER BY id DESC LIMIT 1`).get(project, identity.key, since, since);
}

export function duplicateSubmissionResult(row, key) {
  return { content: [{ type: 'text', text: JSON.stringify({
    queued: !['failed', 'cancelled', 'pending_confirmation'].includes(row.status),
    id: row.id, assignedNumber: row.prompt_number, status: row.status,
    duplicate: true, idempotency_key: key,
  }) }] };
}

export function submissionResult(result, key, duplicate = false) {
  const first = result?.content?.[0];
  if (first?.type !== 'text') return result;
  let payload;
  try { payload = JSON.parse(first.text); } catch { payload = { message: first.text }; }
  return { ...result, content: [{ ...first, text: JSON.stringify({ ...payload, idempotency_key: key, ...(duplicate && (payload.id || payload.confirm_id) ? { duplicate: true } : {}) }) }, ...result.content.slice(1)] };
}

export function createQueueSubmissions(getDb) {
  const inFlight = new Map();
  return {
    async run(args, submitter, invoke) {
      const identity = submissionIdentity(args, submitter);
      const existing = findQueueSubmission(getDb(), args.project, identity);
      if (existing) return duplicateSubmissionResult(existing, identity.retryKey);
      const joined = inFlight.get(identity.key);
      if (joined) return submissionResult(await joined, identity.retryKey, true);
      const context = { ...identity, controller: new AbortController(), rowId: null };
      const pending = Promise.resolve().then(() => invoke(context));
      inFlight.set(identity.key, pending);
      try {
        const result = await pending;
        return submissionResult(result, identity.retryKey);
      }
      finally { if (inFlight.get(identity.key) === pending) inFlight.delete(identity.key); }
    },
  };
}

export function assertSubmissionActive(context) {
  if (!context) return;
  context.controller.signal.throwIfAborted();
  if (context.gitDeadline != null && performance.now() >= context.gitDeadline) {
    const error = Object.assign(new Error('Queue Git evidence budget exceeded; no row was created. Retry with the same idempotency_key.'), {
      code: 'QUEUE_GIT_BUDGET_EXCEEDED', retryable: true,
    });
    context.controller.abort(error);
    throw error;
  }
}

export async function waitForSubmissionGit(context, fn, { budgetMs = QUEUE_SUBMISSION_GIT_BUDGET_MS } = {}) {
  if (!context) return fn();
  context.gitDeadline ??= performance.now() + budgetMs;
  assertSubmissionActive(context);
  const signal = context.controller.signal;
  let timer;
  let onAbort;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          context.controller.abort(Object.assign(new Error('Queue Git evidence budget exceeded; no row was created. Retry with the same idempotency_key.'), {
            code: 'QUEUE_GIT_BUDGET_EXCEEDED', retryable: true,
          }));
        }, Math.max(0, context.gitDeadline - performance.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
