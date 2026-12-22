import { AsyncLocalStorage } from 'node:async_hooks';

// #7185 — defaultRunGit spawns through node:child_process directly rather than
// through the instrumented facade, and it is the central synchronous Git seam
// for ~80 call sites. Asserting here is what makes the server-thread tripwire
// cover the integration and recovery paths, not just the modules that happen to
// import instrumented-child-process.js.
import { assertNoServerThreadSubprocess } from './server-thread-subprocess-tripwire.js';

const launchContext = new AsyncLocalStorage();

export async function withLaunchSubprocessGuard(run) {
  const context = { active: true };
  return launchContext.run(context, async () => {
    try {
      return await run();
    } finally {
      context.active = false;
    }
  });
}

export function runSynchronousSubprocess(kind, command, invoke) {
  assertNoServerThreadSubprocess(kind, command);
  const context = launchContext.getStore();
  if (context?.active) {
    throw new Error(`Synchronous subprocess ${String(kind || 'call')} (${String(command || 'unknown')}) is forbidden during queued launch`);
  }
  return invoke();
}

/**
 * Catch unbounded synchronous fs / crypto during a guarded launch. spawnSync
 * is not the only way to pin the main thread: a recursive readdirSync +
 * SHA-256 walk has no child process and used to hold the loop for ~31s.
 */
export function runSynchronousFsOrCrypto(kind, target, invoke) {
  const context = launchContext.getStore();
  if (context?.active) {
    throw new Error(`Synchronous ${String(kind || 'fs')} (${String(target || 'unknown')}) is forbidden during queued launch`);
  }
  return invoke();
}
