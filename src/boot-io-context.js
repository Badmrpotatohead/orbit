import { AsyncLocalStorage } from 'node:async_hooks';

const bootIoContext = new AsyncLocalStorage();

export function runWithBootIoContext(runOperation, task) {
  if (typeof runOperation !== 'function') return task();
  // AsyncLocalStorage is inherited by timers and promise chains created by a
  // boot task. Keep a shared, revocable lease in that inherited context so a
  // long-lived child cannot use the boot gate after its owning task settles.
  const lease = { active: true };
  const result = bootIoContext.run({ runOperation, insideOperation: false, lease }, task);
  if (!result || typeof result.then !== 'function') {
    lease.active = false;
    return result;
  }
  return Promise.resolve(result).finally(() => { lease.active = false; });
}

export function runBootIoOperation(name, operation) {
  const context = bootIoContext.getStore();
  // A revoked lease means this operation outlived its bounded boot task. The
  // process-wide I/O governor still applies, but stale boot admission does not.
  if (!context?.runOperation || context.lease?.active === false) return operation();
  // A shared façade may already be inside the one admitted operation (for
  // example audit-backfill -> execGitInWorker -> runGitInWorker). Re-entering
  // the same two-slot gate would let two outer calls occupy both slots while
  // each waits for its own inner admission: a deterministic self-deadlock.
  if (context.insideOperation) return operation();
  return context.runOperation(name, () => bootIoContext.run(
    { ...context, insideOperation: true },
    operation,
  ));
}

// AsyncLocalStorage leaks into timers and promise chains created inside a
// boot task. A long-lived runner started during boot (queue runner, watchdog
// spawns) would otherwise funnel ALL of its git — launch-critical included —
// through the boot gate's narrow ioQueue behind 300s fleet sweeps, for the
// lifetime of the process (observed 2026-08-12: launch-worktree-isolation
// held 300s to governor maxRuntime while standalone git took 90-180ms).
export function runOutsideBootIoContext(task) {
  return bootIoContext.exit(task);
}
