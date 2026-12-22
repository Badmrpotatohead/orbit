import { Worker } from 'node:worker_threads';

let writer;

function postObservation(fact) {
  try {
    if (!writer) {
      const worker = new Worker(new URL('./exit-shadow-worker.js', import.meta.url));
      worker.on('error', error => console.warn('[exit-shadow] writer failed:', error.message));
      worker.on('exit', () => { if (writer === worker) writer = undefined; });
      worker.unref();
      writer = worker;
    }
    writer.postMessage(fact);
  } catch (error) {
    console.warn('[exit-shadow] observation dropped:', fact.kind, fact.rowId, fact.attempt, error.message);
  }
}

// Neither worker startup nor disk access belongs on the broker's call stack.
// A process crash may lose an enqueued observation.
export function observeExit(queuePath, event, kind, status = '') {
  if (!queuePath || queuePath === ':memory:' || !event?.grant) return;
  const fact = { queuePath, rowId: event.grant.queueRowId, attempt: event.grant.launchAttemptId,
    eventId: event.eventId, kind, status, observedMs: Date.now(),
    exitCode: event.exitCode ?? null, signal: event.signal ?? null };
  setImmediate(postObservation, fact).unref();
}
