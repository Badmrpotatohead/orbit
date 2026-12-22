// ============================================================
// Orbit — Apollo AsyncLocalStorage Context (Phase 1d)
// ============================================================

import { AsyncLocalStorage } from 'node:async_hooks';

export const apolloAls = new AsyncLocalStorage();

export function withApolloContext({ conversationId, turnId }, callback) {
  if (!conversationId || typeof conversationId !== 'string') {
    throw new TypeError('withApolloContext: conversationId required');
  }
  if (!turnId || typeof turnId !== 'string') {
    throw new TypeError('withApolloContext: turnId required');
  }
  return apolloAls.run({ conversationId, turnId }, () => callback());
}

export function getCurrentApolloContext() {
  return apolloAls.getStore() ?? null;
}
