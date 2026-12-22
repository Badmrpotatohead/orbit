import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logsDir } from './paths.js';
import { connectInspector, listInspectorTargets } from './inspector-cdp.js';

const CAPTURE_TIMEOUT_MS = 5000;
const KEEP_FILES = 20;

export function retainFreezeCaptures(directory, keep = KEEP_FILES) {
  const files = readdirSync(directory).filter(name => name.endsWith('.json'))
    .map(name => ({ name, mtimeMs: statSync(join(directory, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const file of files.slice(keep)) {
    unlinkSync(join(directory, file.name));
    try { unlinkSync(join(directory, file.name.replace(/\.json$/, '.cpuprofile'))); } catch { /* no profile */ }
  }
}

// Delivery time is retained for call compatibility, but is not causal evidence.
export function attachBlockLine(capture, output, _observedAt, log = () => {}) {
  if (!capture?.file || capture.record.eventLoopBlockedLine) return false;
  if (capture.record.landed !== 'during-block' || !capture.record.processGeneration) return false;
  const line = String(output).split(/\r?\n/).find(part => {
    if (!part.includes('Event loop blocked ')) return false;
    let block;
    try { block = JSON.parse(part.split(' blockEvidence=')[1]); } catch { return false; }
    const pause = capture.record.pausedAtMs;
    return block?.id && block.processGeneration === capture.record.processGeneration
      && Number.isFinite(block.startAtMs) && Number.isFinite(block.endAtMs)
      && Number.isFinite(pause) && block.startAtMs <= pause && pause < block.endAtMs;
  });
  if (!line) return false;
  const block = JSON.parse(line.split(' blockEvidence=')[1]);
  capture.record.eventLoopBlockedLine = line.trim();
  capture.record.blockId = block.id;
  capture.record.evidenceLevel = 'sampled frame';
  writeFileSync(capture.file, `${JSON.stringify(capture.record, null, 2)}\n`);
  log(`[freeze-capture] sampled frame block=${block.id} file=${capture.file}`);
  return true;
}

export async function captureFreeze({
  port,
  expectedWebSocketUrl,
  processGeneration = null,
  healthMissAt,
  isHealthFailing,
  directory = join(logsDir, 'freeze-captures'),
  log = () => {},
  timeoutMs = CAPTURE_TIMEOUT_MS,
} = {}) {
  let session;
  let timedOut = false;
  let deadlineTimer;
  const abort = new AbortController();
  const deadline = new Promise((_, reject) => {
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
      session?.close();
      reject(new Error(`freeze capture timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    deadlineTimer = timer;
  });
  const bounded = promise => Promise.race([promise, deadline]);
  let pauseRequested = false;
  let paused = false;
  let record;
  try {
    const targets = await bounded(listInspectorTargets(port, { timeoutMs }));
    const target = targets?.find(entry => !expectedWebSocketUrl || entry.webSocketDebuggerUrl === expectedWebSocketUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error('server inspector not available');
    session = await bounded(connectInspector(target.webSocketDebuggerUrl, { signal: abort.signal }));
    await bounded(session.send('Debugger.enable'));
    const pausedEvent = session.once('Debugger.paused');
    const pauseRequestAtMs = Date.now();
    pauseRequested = true;
    // The event may precede the command response, so listen before sending.
    const pauseCommand = session.send('Debugger.pause');
    pauseCommand.catch(() => {});
    const event = await bounded(pausedEvent);
    const pausedAtMs = Date.now();
    paused = true;
    record = {
      processGeneration,
      healthMissAt,
      pauseRequestAtMs,
      pausedAtMs,
      pauseRequestToPausedMs: pausedAtMs - pauseRequestAtMs,
      landed: isHealthFailing() ? 'during-block' : 'after-block',
      frames: (event?.callFrames || []).slice(0, 30).map(frame => ({
        functionName: frame.functionName || '(anonymous)',
        url: frame.url || '',
        line: (frame.location?.lineNumber ?? -1) + 1,
        column: (frame.location?.columnNumber ?? -1) + 1,
      })),
      resumeAtMs: null,
      eventLoopBlockedLine: null,
    };
  } finally {
    // Resume even if frame parsing, timeout, or a command fails. Disconnect is
    // the second safety path; the fixture test proves it unpauses V8.
    if (session) {
      if (pauseRequested) {
        try { await bounded(session.send('Debugger.resume')); } catch { /* disconnect below */ }
      }
      if (paused && record) record.resumeAtMs = Date.now();
      if (!timedOut) {
        try { await bounded(session.send('Debugger.disable')); } catch { /* disconnect below */ }
      }
      session.close();
    }
    clearTimeout(deadlineTimer);
  }
  if (!record) throw new Error('freeze capture did not receive paused frames');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${new Date(record.pausedAtMs).toISOString().replace(/[:.]/g, '-')}-${process.pid}.json`);
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  retainFreezeCaptures(directory);
  const top = record.frames.slice(0, 3).map(frame =>
    `${frame.functionName}@${frame.url.split(/[\\/]/).pop() || '(unknown)'}:${frame.line}`).join(', ');
  log(`[freeze-capture] frames=${top || '(none)'} landed=${record.landed} file=${file}`);
  return { record, file };
}
