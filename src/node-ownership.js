import { readFileSync } from 'node:fs';

import { configPath } from './paths.js';

function normalized(value) {
  return String(value || '').trim() || null;
}

/**
 * Read the canonical persisted ownership for this node.
 *
 * An "owned node" is a node whose persisted node-registration record names
 * the caller's account. Visibility in a roster, a cached renderer identity,
 * or access to a shared/other-account node is not ownership. This accessor
 * deliberately rereads config.json on every call so a node transfer takes
 * effect without a process restart or stale boot-time cache.
 */
export function readCanonicalNodeOwnership({ configFile = configPath } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(configFile, 'utf8'));
    const registration = parsed?.tunnel || {};
    return {
      accountId: normalized(registration.accountId ?? registration.account_id),
      nodeId: normalized(registration.nodeId ?? registration.node_id),
    };
  } catch {
    return { accountId: null, nodeId: null };
  }
}
