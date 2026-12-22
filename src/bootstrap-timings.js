// Duration-only diagnostics. Never put config, credentials or writer arguments
// in this object: it crosses the launch worker boundary and enters the log.
import { AsyncLocalStorage } from 'node:async_hooks';

const activeBootstrapTimings = new AsyncLocalStorage();
export const currentBootstrapTimings = () => activeBootstrapTimings.getStore();
export const withBootstrapTimings = (timings, operation) => activeBootstrapTimings.run(timings, operation);

export function createBootstrapTimings() {
  return Object.fromEntries(['loadConfig', 'pathStat', 'credential', 'writer',
    'scanCapacityWait', 'workerRoundTrip', 'healthCheck', '_readTomlObject',
    'ensureCodexRemoteToken', 'persistToken', 'loadConfigAndValidateHashedToken',
    'resolveLocalMcpCredential', '_writeTomlAtomic', '_writeJsonAtomic']
    .map(name => [name, null]));
}

export function addBootstrapDuration(timings, name, durationMs) {
  if (timings) timings[name] = Math.round(((timings[name] || 0) + durationMs) * 1000) / 1000;
}

export async function timeBootstrapPart(timings, name, operation) {
  const started = performance.now();
  try { return await operation(); }
  finally { addBootstrapDuration(timings, name, performance.now() - started); }
}
