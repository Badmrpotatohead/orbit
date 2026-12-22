import { Worker } from 'node:worker_threads';
import { resolveGitExecution } from './git-capability.js';

// Replaces the first-bootstrap shared Git-pool wait. Steady-state cache
// refresh stays in the bounded background pool and is never awaited by issuance.
export function inspectPromptNumberEvidence(projectConfig, refreshRemoteRefs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./git-executor-worker.js', import.meta.url));
    // Preserve the existing evidence scan budget; the request has its own busy
    // response and does not hold a connection for this historical 90s budget.
    const timer = setTimeout(() => finish(new Error('Prompt-number evidence scan timed out.')), 90_000);
    let settled = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error); else resolve(result);
    }
    worker.on('error', error => finish(error));
    worker.on('exit', code => { if (!settled) finish(new Error(`Evidence worker exited (${code}).`)); });
    worker.on('message', message => {
      if (message.id === 1 && message.type !== 'progress') finish(null, message.result);
    });
    worker.postMessage({ id: 1, task: { name: 'prompt-number-authority-evidence',
      payload: { projectConfig, refreshRemoteRefs } }, gitExecution: resolveGitExecution() });
  });
}
