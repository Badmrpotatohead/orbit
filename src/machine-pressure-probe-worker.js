import { parentPort } from 'node:worker_threads';
import { collectMachinePressureProbe } from './machine-pressure-probe.js';

const controller = new AbortController();
let running = null;
parentPort.on('message', message => {
  if (message.type === 'stop') {
    controller.abort();
    void Promise.resolve(running).finally(() => parentPort.close());
    return;
  }
  if (message.type !== 'sample' || running) return;
  running = collectMachinePressureProbe({ ...message, signal: controller.signal })
    .then(result => parentPort.postMessage({ id: message.id, result }))
    .catch(error => parentPort.postMessage({ id: message.id, error: error.message }))
    .finally(() => { running = null; });
});
