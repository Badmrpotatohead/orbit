import { join } from 'node:path';

import { parseCompletionEntriesAsync, buildStatusForProjectAsync } from './parser.js';
import { listActive as queueListActive } from './queue.js';

const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 40;
const DEFAULT_TIMEOUT_MS = 2000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parsePromptNumber(content) {
  const match = (content || '').match(/Prompt\s*#(\d+[a-z]?)/i);
  return match ? match[1] : null;
}

const SNAPSHOT_QUEUE_LIMIT = 25;

// Keep only small, scalar metadata keys. Full metadata blobs (heartbeat configs,
// collisionSource, outcome objects) can be large; embedding the whole active queue
// with full metadata bloated the queue_prompt response past the MCP transport limit,
// so the object-fallback truncator dropped top-level keys (id/assignedNumber) — the
// write landed but the confirmation did not.
function compactSnapshotMetadata(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const out = {};
  for (const k of ['sourceNode', 'complexity', 'submittedAs']) {
    if (meta[k] !== undefined) out[k] = meta[k];
  }
  return out;
}

export function formatQueueSnapshotRows(rows, { limit = SNAPSHOT_QUEUE_LIMIT } = {}) {
  const list = rows || [];
  // Rows arrive newest-first and already bounded by SQL; take the head. (The read is
  // issued with limit+1 purely to detect that more exist — see buildQueueStatusSnapshot.)
  const capped = list.length > limit ? list.slice(0, limit) : list;
  return capped.map(r => ({
    id: r.id,
    project: r.project,
    status: r.status,
    promptNumber: parsePromptNumber(r.content),
    description: (r.content || '').split('\n')[0].substring(0, 120),
    createdAt: r.created_at,
    metadata: compactSnapshotMetadata(r.metadata),
  }));
}

function formatLastCompleted(entry) {
  if (!entry) return null;
  return {
    number: entry.number != null ? String(entry.number) : null,
    description: entry.description || entry.title || '',
    status: entry.status || null,
  };
}

async function runWithRetries(fn, {
  retries = DEFAULT_RETRIES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  deadlineAt = Date.now() + DEFAULT_TIMEOUT_MS,
} = {}) {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    if (Date.now() >= deadlineAt) break;
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < retries - 1 && Date.now() + retryDelayMs < deadlineAt) {
        await sleep(retryDelayMs);
      }
    }
  }
  throw lastError || new Error('status snapshot timed out');
}

export async function buildQueueStatusSnapshot(projectSlug, projectConfig, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const dependencies = {
    parseCompletionEntriesAsync: options.parseCompletionEntriesAsync || parseCompletionEntriesAsync,
    queueListActive: options.queueListActive || queueListActive,
    buildStatusForProjectAsync: options.buildStatusForProjectAsync || buildStatusForProjectAsync,
  };

  const build = async () => {
    const logPath = join(projectConfig.path, projectConfig.completion_log);
    const [completionEntries, queueRows, status] = await Promise.all([
      runWithRetries(
        () => dependencies.parseCompletionEntriesAsync(logPath, 1),
        { retries: options.retries, retryDelayMs: options.retryDelayMs, deadlineAt },
      ),
      // Bounded in SQL: the snapshot only ever renders a small window, so there is no
      // reason to materialize the whole active queue to build it.
      runWithRetries(
        () => dependencies.queueListActive(projectSlug, null, { limit: SNAPSHOT_QUEUE_LIMIT + 1, newestFirst: true, authoritative: true }),
        { retries: options.retries, retryDelayMs: options.retryDelayMs, deadlineAt },
      ),
      runWithRetries(
        () => dependencies.buildStatusForProjectAsync(projectSlug, projectConfig),
        { retries: options.retries, retryDelayMs: options.retryDelayMs, deadlineAt },
      ),
    ]);

    const queueRowsArr = queueRows || [];
    const snapshot = {
      last_completed: formatLastCompleted((completionEntries || [])[0] || null),
      queue: formatQueueSnapshotRows(queueRowsArr),
      code_status: status?.code_status || null,
    };
    // The read asks for one row more than we render purely as a probe: getting it back
    // means more rows exist, so the snapshot is a window and must say so. Omitted
    // otherwise to keep the common shape stable. (A COUNT would be exact but this
    // costs nothing and the snapshot only needs to avoid implying completeness.)
    if (queueRowsArr.length > SNAPSHOT_QUEUE_LIMIT) {
      snapshot.queue_truncated = true;
    }
    return snapshot;
  };

  try {
    return await Promise.race([
      build(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('status snapshot timed out')), timeoutMs)),
    ]);
  } catch {
    return null;
  }
}

export async function attachQueueStatusSnapshot(response, projectSlug, projectConfig, options = {}) {
  return {
    ...response,
    status_snapshot: await buildQueueStatusSnapshot(projectSlug, projectConfig, options),
  };
}
