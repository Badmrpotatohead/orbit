import { Worker } from 'node:worker_threads';

// Share simultaneous monitor/preflight checks, but never cache a health verdict.
// A hung CreateProcess retains this worker until it responds or exits; a timer
// must not replace it repeatedly and accumulate blocked workers.
export function createGuardHealthProbe({ WorkerImpl = Worker, graceMs = 5_000 } = {}) {
  let worker = null;
  let nextId = 0;
  let stalled = false;
  const pending = new Map();
  const flights = new Map();
  const failAll = error => {
    for (const job of pending.values()) { clearTimeout(job.timer); job.resolve({ error }); }
    pending.clear();
    flights.clear();
  };
  return {
    run(binary, options) {
      if (stalled) return Promise.resolve({ error: { code: 'ETIMEDOUT', killed: true, message: 'Guard health worker is still waiting for its previous probe' } });
      const key = JSON.stringify([binary, options.timeout, options.env]);
      if (flights.has(key)) return flights.get(key);
      if (!worker) {
        try {
          worker = new WorkerImpl(new URL('./guard-health-worker.js', import.meta.url));
          const current = worker;
          current.on('message', message => {
            if (worker !== current) return;
            const job = pending.get(message.id);
            if (!job) return;
            clearTimeout(job.timer);
            pending.delete(message.id);
            flights.delete(job.key);
            job.resolve(message);
            if (pending.size === 0) { stalled = false; current.unref?.(); }
          });
          current.on('error', error => { if (worker === current) failAll(error); });
          current.on('exit', code => {
            if (worker !== current) return;
            worker = null; stalled = false;
            failAll(new Error(`Guard health worker exited ${code}`));
          });
          current.unref?.();
        } catch (error) { worker = null; return Promise.resolve({ error }); }
      }
      const id = ++nextId;
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      const job = { key, resolve, timer: setTimeout(() => {
        stalled = true;
        // Keep the request registered until its child has actually finished.
        for (const request of pending.values()) {
          clearTimeout(request.timer);
          request.resolve({ error: { code: 'ETIMEDOUT', killed: true, message: 'Guard health worker probe timed out' } });
        }
        worker?.unref?.();
      }, options.timeout + graceMs) };
      pending.set(id, job); flights.set(key, promise);
      worker.ref?.();
      try { worker.postMessage({ id, binary, timeout: options.timeout, env: options.env }); }
      catch (error) {
        clearTimeout(job.timer); pending.delete(id); flights.delete(key); resolve({ error });
        if (!pending.size) worker.unref?.();
      }
      return promise;
    },
    async close() {
      const previous = worker;
      worker = null; stalled = false;
      failAll(new Error('Guard health probe closed'));
      await previous?.terminate();
    },
  };
}

const sharedProbe = createGuardHealthProbe();
export function execGuardHealthInWorker(binary, _args, options, callback) {
  sharedProbe.run(binary, options).then(({ error, stdout, stderr }) => callback(error, stdout, stderr));
}
