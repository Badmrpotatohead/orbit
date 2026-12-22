import { parentPort } from 'node:worker_threads';

import {
  awaitVaultReady,
  deleteSecret,
  disableSecret,
  getSecretStatus,
  listSecrets,
  setSecret,
} from './vault.js';
import { ensurePrimedForCacheGen } from './vault-key.js';

async function ready(reason, timeoutMs) {
  return awaitVaultReady({ reason, timeoutMs });
}

async function runOperation(op, args = {}) {
  if (op === 'ready') return ready(args.reason, args.timeoutMs);

  if (op === 'set') {
    // Preserve the route's cache-generation coherence check, but perform its
    // verification and any scrypt work on this worker thread.
    try { await ensurePrimedForCacheGen(); } catch { /* saveVault keeps the sync write gate */ }
  }

  const readiness = await ready(args.reason || `vault-worker:${op}`, args.timeoutMs);
  if (!readiness?.ok) return { readiness };

  if (op === 'status') {
    return { readiness, result: getSecretStatus(args.service, args.projectId ?? null) };
  }
  if (op === 'list') {
    return { readiness, result: listSecrets() };
  }
  if (op === 'set') {
    return {
      readiness,
      result: await setSecret(args.service, args.key, args.label, { project_id: args.projectId ?? null }),
    };
  }
  if (op === 'disable') {
    return {
      readiness,
      result: await disableSecret(args.service, args.disabled, args.projectId ?? null),
    };
  }
  if (op === 'delete') {
    return { readiness, result: await deleteSecret(args.service, args.projectId ?? null, args.sessionReason) };
  }
  throw new Error(`unknown vault worker operation: ${op || 'missing'}`);
}

// Serialize all vault operations. This matches the request-thread ordering that
// existed before the worker and prevents overlapping full-vault writes.
let operationQueue = Promise.resolve();

parentPort.on('message', (message) => {
  const { id, op, args } = message || {};
  operationQueue = operationQueue
    .then(async () => {
      try {
        const result = await runOperation(op, args);
        parentPort.postMessage({ id, result });
      } catch (error) {
        parentPort.postMessage({
          id,
          error: {
            name: error?.name || 'Error',
            message: error?.message || String(error),
            code: error?.code || null,
            vaultLocked: error?.vaultLocked === true,
          },
        });
      }
    })
    .catch(() => {});
});
