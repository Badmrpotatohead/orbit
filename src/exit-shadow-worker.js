import { parentPort } from 'node:worker_threads';
import { appendExitObservation } from './exit-shadow-store.js';

parentPort.on('message', fact => {
  try { appendExitObservation(fact.queuePath, fact); }
  catch (error) { console.warn('[exit-shadow] observation failed:', fact.kind, fact.rowId, fact.attempt, error.message); }
});
