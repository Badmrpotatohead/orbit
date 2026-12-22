import { parentPort } from 'node:worker_threads';
import { execFile } from './managed-child-process.js';

// Only the version probe runs here. Command policy evaluation stays unchanged.
parentPort.on('message', ({ id, binary, timeout, env }) => {
  const reply = (error, stdout = '', stderr = '') => parentPort.postMessage({
    id, stdout, stderr,
    error: error ? {
      name: error.name, message: error.message, code: error.code,
      signal: error.signal, killed: error.killed,
    } : null,
  });
  try {
    execFile(binary, ['--version'], {
      encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 64 * 1024, env,
    }, reply);
  } catch (error) { reply(error); }
});
