import { parentPort } from 'node:worker_threads';
import { resolveVersionAvailability } from './version-availability.js';

parentPort.on('message', async (message) => {
  try {
    const availability = await resolveVersionAvailability(message);
    parentPort.postMessage({ id: message.id, availability });
  } catch (error) {
    parentPort.postMessage({ id: message?.id, error: error?.message || String(error) });
  }
});
