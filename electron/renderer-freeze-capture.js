import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { retainFreezeCaptures } from '../src/freeze-capture.js';

export const RENDERER_CAPTURE_INTERVAL_MS = 15000;
export const RENDERER_CAPTURE_MAX = 4;
const CAPTURE_TIMEOUT_MS = 5000;
const PROFILE_MS = 1000;

// Pauses the dashboard renderer through webContents.debugger while Electron
// reports it unresponsive, and saves the call frames in the same record shape
// as src/freeze-capture.js (role "renderer"). It runs only from the
// 'unresponsive' event and repeats while the window stays stuck.
export function createRendererFreezeCapture({
  getWebContents,
  directory,
  log = () => {},
  now = Date.now,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
  intervalMs = RENDERER_CAPTURE_INTERVAL_MS,
  maxCaptures = RENDERER_CAPTURE_MAX,
  timeoutMs = CAPTURE_TIMEOUT_MS,
  profileMs = PROFILE_MS,
  pid = process.pid,
} = {}) {
  let stuck = false;
  let count = 0;
  let timer = null;
  let running = null;

  function withTimeout(promise, label) {
    let handle;
    const deadline = new Promise((_, reject) => {
      handle = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(handle));
  }

  async function captureOnce(index, firstUnresponsiveAt) {
    const contents = getWebContents?.();
    if (!contents || contents.isDestroyed?.()) return null;
    const dbg = contents.debugger;
    const wasAttached = dbg.isAttached();
    let attached = false;
    let pauseRequested = false;
    let record = null;
    let waiter;
    try {
      if (!wasAttached) { dbg.attach('1.3'); attached = true; }
      await withTimeout(dbg.sendCommand('Debugger.enable'), 'Debugger.enable');
      const pausedEvent = new Promise((resolve) => {
        waiter = (_event, method, params) => { if (method === 'Debugger.paused') resolve(params); };
        dbg.on('message', waiter);
      });
      const pauseRequestAtMs = now();
      pauseRequested = true;
      const pauseCommand = dbg.sendCommand('Debugger.pause');
      pauseCommand.catch(() => {});
      const event = await withTimeout(Promise.race([pausedEvent, pauseCommand.then(() => pausedEvent)]), 'Debugger.pause');
      const pausedAtMs = now();
      record = {
        role: 'renderer',
        processGeneration: null,
        healthMissAt: new Date(firstUnresponsiveAt).toISOString(),
        captureIndex: index,
        pauseRequestAtMs,
        pausedAtMs,
        pauseRequestToPausedMs: pausedAtMs - pauseRequestAtMs,
        landed: 'during-block',
        frames: (event?.callFrames || []).slice(0, 30).map(frame => ({
          functionName: frame.functionName || '(anonymous)',
          url: frame.url || '',
          line: (frame.location?.lineNumber ?? -1) + 1,
          column: (frame.location?.columnNumber ?? -1) + 1,
        })),
        resumeAtMs: null,
        eventLoopBlockedLine: null,
        profileFile: null,
      };
    } catch (error) {
      log(`capture ${index} failed: ${error?.message || error}`);
    } finally {
      // Never leave the window paused: resume whenever a pause was requested.
      if (pauseRequested) {
        try { await withTimeout(dbg.sendCommand('Debugger.resume'), 'Debugger.resume'); }
        catch (error) { log(`capture ${index} resume failed: ${error?.message || error}`); }
        if (record) record.resumeAtMs = now();
      }
      if (waiter) { try { dbg.removeListener('message', waiter); } catch { /* ignore */ } }
    }

    let profile = null;
    if (record && profileMs > 0) {
      try {
        await withTimeout(dbg.sendCommand('Profiler.enable'), 'Profiler.enable');
        await withTimeout(dbg.sendCommand('Profiler.start'), 'Profiler.start');
        await new Promise(resolve => setTimeout(resolve, profileMs));
        profile = (await withTimeout(dbg.sendCommand('Profiler.stop'), 'Profiler.stop'))?.profile || null;
        await withTimeout(dbg.sendCommand('Profiler.disable'), 'Profiler.disable').catch(() => {});
      } catch (error) {
        log(`capture ${index} cpu profile failed: ${error?.message || error}`);
      }
    }
    // Detach unless DevTools already owned the session.
    if (attached) { try { dbg.detach(); } catch { /* ignore */ } }
    if (!record) return null;

    mkdirSync(directory, { recursive: true });
    const stem = `${new Date(record.pausedAtMs).toISOString().replace(/[:.]/g, '-')}-${pid}-renderer`;
    if (profile) {
      const profileFile = join(directory, `${stem}.cpuprofile`);
      writeFileSync(profileFile, JSON.stringify(profile));
      record.profileFile = profileFile;
    }
    const file = join(directory, `${stem}.json`);
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    try { retainFreezeCaptures(directory); } catch { /* retention is best effort */ }
    const top = record.frames.slice(0, 3).map(frame =>
      `${frame.functionName}@${frame.url.split(/[\\/]/).pop() || '(unknown)'}:${frame.line}`).join(', ');
    log(`capture ${index} frames=${top || '(none)'} file=${file}`);
    return { record, file };
  }

  function step(firstUnresponsiveAt) {
    timer = null;
    if (!stuck || count >= maxCaptures) return running;
    count += 1;
    const index = count;
    // The next capture is due intervalMs after this one starts, not finishes.
    if (count < maxCaptures) timer = schedule(() => step(firstUnresponsiveAt), intervalMs);
    const previous = running;
    running = Promise.resolve(previous).then(() => captureOnce(index, firstUnresponsiveAt))
      .catch(error => { log(`capture ${index} failed: ${error?.message || error}`); });
    return running;
  }

  return {
    reportUnresponsive() {
      if (stuck) return running;
      stuck = true;
      count = 0;
      return step(now());
    },
    reportResponsive() {
      stuck = false;
      if (timer !== null) { cancel(timer); timer = null; }
    },
    snapshot() { return { stuck, count }; },
  };
}
