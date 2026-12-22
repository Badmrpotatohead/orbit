import { parentPort } from 'node:worker_threads';
import { parseCompletionEntriesAsync } from './parser.js';
import { readCompletionLog } from './completion-log.js';

async function parseStableOverlay(logPath, count) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = readCompletionLog(logPath, { includeContent: false }).signature;
    const entries = await parseCompletionEntriesAsync(logPath, count, undefined, { cache: true, caller: 'completion-overlay' });
    const archiveNotes = new Map(entries.map(entry => [String(entry.number), entry.notes || '']));
    const after = readCompletionLog(logPath, { includeContent: false }).signature;
    if (before === after || attempt === 1) return { signature: after, entries, archiveNotes };
  }
  return { signature: 'absent|absent', entries: [], archiveNotes: new Map() };
}

parentPort.on('message', async ({ id, logPath, count }) => {
  try {
    parentPort.postMessage({ id, result: await parseStableOverlay(logPath, count) });
  } catch (error) {
    parentPort.postMessage({ id, error: error?.message || String(error) });
  }
});
