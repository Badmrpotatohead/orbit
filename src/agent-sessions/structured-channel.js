// ============================================================
// Orbit — Agent Sessions structured channel (the spawn half of structured mode)
// ============================================================
// Spawns the agent CLI over stdio pipes rather than a PTY, decodes its NDJSON output
// into classified events, and exposes the ONE function that writes to its stdin.
//
// There is no terminal in this mode. Audit-017 corrected the mental model: the vendor's
// own desktop application is not prettifying terminal output, there is no PTY in that
// process tree at all — it is a structured JSON conversation over stdio. So this module
// does not load node-pty, does not allocate a console, and has no geometry. A Session
// running this way cannot be sent a keystroke, and `session-runtime.js` refuses to try.
//
// WHAT THIS MODULE IS NOT ALLOWED TO DECIDE. It spawns, decodes and writes. It does not
// know what a permission ask means, never answers one, and holds no authority state.
// The single writable handle it exposes is handed to `message-broker.js` and to nothing
// else, which is what makes "sole writer" checkable by reading one call site.
//
// WHY `writeLine` REPORTS THE WAY IT DOES. The broker distinguishes three outcomes and
// each one has to be produced honestly:
//
//   `{ok:false}`  nothing was delivered, and we know that for certain, because the
//                 stream was already destroyed or non-writable before we touched it.
//                 The broker rejects the message and the epoch stays healthy.
//   returns       accepted into an ordered stream. `stream.write()`'s own boolean is
//                 BACKPRESSURE and is deliberately not forwarded — treating it as a
//                 failure would fence a Session dead the first time the agent produced
//                 output faster than the pipe drained.
//   throws        ambiguous. The broker blocks the epoch and never retries.
//
// EPIPE DOES NOT THROW HERE. Writing to a stdin whose reader has gone emits an
// asynchronous `'error'` rather than throwing at the call site, so the synchronous
// return above cannot catch it. That is what `onChannelFault` is for: anything already
// written may or may not have arrived, which is the ambiguous case, so the fault is
// reported and the epoch is blocked by the caller. Without this the failure mode would
// be a Session that silently stopped hearing anything.

import { spawn } from '../managed-child-process.js';

import { createStructuredStreamDecoder } from './structured-stream.js';

// Diagnostics only. Bounded because stderr is agent-controlled and a Session may run
// for hours; the tail is what a person actually needs when a launch misbehaves.
const STDERR_RETAIN_BYTES = 16 * 1024;

/**
 * Spawn the agent in structured mode.
 *
 * @param {function} options.onEvent        one classified event from structured-stream.js
 * @param {function} options.onExit         ({exitCode, signal})
 * @param {function} options.onChannelFault (reason) — the write channel became
 *                                          unreliable. Ambiguous by nature; the caller
 *                                          must block the epoch, never retry.
 */
export function spawnStructuredChannel({
  command,
  args = [],
  cwd,
  env,
  onEvent = null,
  onExit = null,
  onChannelFault = null,
  maxLineBytes,
} = {}) {
  const decoder = createStructuredStreamDecoder(maxLineBytes ? { maxLineBytes } : {});
  let stderrTail = '';
  let faulted = false;

  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  function fault(reason) {
    if (faulted) return;
    faulted = true;
    if (typeof onChannelFault === 'function') {
      try { onChannelFault(reason); } catch { /* the fault report must never itself throw */ }
    }
  }

  function emit(events) {
    if (typeof onEvent !== 'function') return;
    for (const event of events) {
      // One bad event handler must not stop the rest of the stream being delivered.
      try { onEvent(event); } catch { /* a consumer fault is not a channel fault */ }
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { emit(decoder.push(chunk)); });
  child.stdout.on('end', () => { emit(decoder.end()); });
  // A read-side error loses output, which is bad, but it says nothing about whether
  // anything we WROTE arrived. Not a write-channel fault, and deliberately not
  // conflated with one.
  child.stdout.on('error', () => { emit(decoder.end()); });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_RETAIN_BYTES);
  });
  child.stderr.on('error', () => { /* diagnostics only */ });

  child.stdin.on('error', (error) => { fault(`stdin-error:${error?.code || 'unknown'}`); });
  child.stdin.on('close', () => { fault('stdin-closed'); });

  child.on('error', (error) => { fault(`spawn-error:${error?.code || 'unknown'}`); });
  child.on('exit', (exitCode, signal) => {
    if (typeof onExit === 'function') {
      try { onExit({ exitCode, signal }); } catch { /* teardown must complete regardless */ }
    }
  });

  return {
    child,
    pid: child.pid,
    // The launch state machine calls this stage `pty_bound`. There is no PTY here, and
    // renaming a durable state would break reconciliation of every existing row, so the
    // identity string says plainly what was actually bound.
    ptyIdentity: `stdio:${child.pid}`,
    startIdentity: null,
    jobGroupIdentity: null,

    /**
     * The single write path. One complete NDJSON line per call, framing included.
     * Never retries, never buffers, never splits a message across calls.
     */
    writeLine(line) {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
        return { ok: false, reason: 'stdin-not-writable' };
      }
      if (faulted) return { ok: false, reason: 'stdin-faulted' };
      stdin.write(line);
      // The boolean is backpressure. Not forwarded — see the header.
      return { ok: true };
    },

    /** Diagnostics for a launch that misbehaved. Agent-controlled text; never authority. */
    get stderrTail() { return stderrTail; },
    get decoderState() { return decoder.state; },

    kill(signal) {
      try { child.kill(signal); return { ok: true }; }
      catch (error) { return { ok: false, reason: `kill-failed:${error?.code || 'unknown'}` }; }
    },
  };
}
