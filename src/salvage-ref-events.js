import { resolve } from 'node:path';

const listeners = new Set();

export function onSalvageRefChanged(listener) {
  if (typeof listener !== 'function') throw new TypeError('A salvage-ref listener is required.');
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifySalvageRefChanged(projectRoot) {
  if (!projectRoot) return;
  const root = resolve(String(projectRoot));
  for (const listener of listeners) {
    try { listener(root); } catch { /* cache invalidation must never break ref preservation */ }
  }
}
