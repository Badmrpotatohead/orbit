import { spawn } from './managed-child-process.js';
import { constants as osConstants, setPriority } from 'node:os';
import { parentPort } from 'node:worker_threads';

let child = null;
const queuedWrites = [];

function send(message) {
  try { parentPort?.postMessage(message); } catch { /* parent is already gone */ }
}

function writeToHelper(writeId, data) {
  if (!child) {
    queuedWrites.push({ writeId, data });
    return;
  }
  if (!child.stdin?.writable) {
    send({ type: 'write-result', writeId, error: 'inspector helper stdin is unavailable' });
    return;
  }
  child.stdin.write(String(data || ''), error => {
    send({ type: 'write-result', writeId, error: error?.message || null });
  });
}

function start(helperPath) {
  if (child) return;
  try {
    child = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', String(helperPath || ''),
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    try { if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_NORMAL); } catch { /* best-effort */ }
    send({ type: 'started', pid: child.pid || null });
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => send({ type: 'stdout', chunk: String(chunk || '') }));
    child.stderr?.on('data', chunk => send({ type: 'stderr', chunk: String(chunk || '') }));
    child.once('error', error => send({ type: 'error', code: error?.code || null, detail: error?.message || null }));
    child.once('exit', (code, signal) => send({ type: 'exit', code, signal }));
    child.once('close', (code, signal) => {
      send({ type: 'close', code, signal });
      parentPort?.close();
    });
    for (const queued of queuedWrites.splice(0)) writeToHelper(queued.writeId, queued.data);
  } catch (error) {
    send({ type: 'error', code: error?.code || null, detail: error?.message || String(error) });
    parentPort?.close();
  }
}

parentPort?.on('message', message => {
  if (message?.type === 'start') {
    start(message.helperPath);
    return;
  }
  if (message?.type === 'write') {
    writeToHelper(message.writeId, message.data);
    return;
  }
  if (message?.type === 'end') {
    try { child?.stdin?.end?.(); } catch { /* best-effort */ }
    return;
  }
  if (message?.type === 'kill') {
    try { child?.kill?.(message.signal || undefined); } catch { /* task-tree reaper is the fallback */ }
  }
});
