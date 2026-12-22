// ============================================================================
// Orbit — server-thread synchronous-subprocess tripwire (#7185)
// ----------------------------------------------------------------------------
// Converting a path off synchronous Git is not the same as PROVING it stays
// off. Every regression in this area has looked identical: an async function
// that still calls a synchronous subprocess somewhere down its call chain, so
// the await reads as non-blocking while the event loop stops for the whole life
// of the child. A code review cannot see that; a runtime fence can.
//
// This is the enforcement half of the instrumentation in
// instrumented-child-process.js. That module already brackets every sync
// spawn/exec with a blocked-section record. Here we add an AsyncLocalStorage
// zone: inside it, a synchronous subprocess is a defect, not a measurement.
//
// Two modes, both of which record:
//   * 'enforce' — throw. Used on paths whose Git work now runs entirely in the
//     Git executor worker, so a sync spawn there means a regression, not a
//     legacy caller.
//   * 'report'  — log and count, do not throw. Used on recovery paths that must
//     not be turned into a crash by a tripwire, and on paths with a documented
//     remaining synchronous caller. The violation is still visible.
//
// AsyncLocalStorage propagates across awaits, so a zone covers everything the
// fenced function reaches on THIS thread — and nothing inside a worker, which
// is exactly the boundary being asserted.
//
// #7216b widened the fence from "synchronous" to "main thread". A profile of
// CLI discovery showed the distinction matters: `execFile` returns a promise,
// but on Windows the CreateProcess call that populates it still runs to
// completion on the calling thread, so an awaited discovery probe stalls the
// event loop exactly like a synchronous one. A fence opened with
// `includeAsync: true` therefore also refuses asynchronous process creation on
// the server thread, and the only way to satisfy it is to create the process
// somewhere else — the Git executor worker or the scan executor worker.
//
// The async half is opt-in. Existing fences keep the synchronous-only contract
// they were written against; nothing that passes today starts failing because
// the tripwire learned a second kind of violation.
// ============================================================================

import { AsyncLocalStorage } from 'node:async_hooks';

const zone = new AsyncLocalStorage();

const violations = [];
const MAX_RETAINED_VIOLATIONS = 50;
let violationCount = 0;
let sink = null;

export class ServerThreadSyncSubprocessError extends Error {
  constructor(region, kind, command) {
    super(`Synchronous subprocess ${kind} (${command}) is forbidden on the server thread inside "${region}". `
      + 'Move the work into the Git executor worker or an awaited asynchronous implementation.');
    this.name = 'ServerThreadSyncSubprocessError';
    this.code = 'SERVER_THREAD_SYNC_SUBPROCESS';
    this.region = region;
    this.kind = kind;
    this.command = command;
  }
}

/**
 * #7216b — asynchronous process creation on the server thread inside a fence
 * that asked for the wider contract. Separate class and code because the fix is
 * different: a synchronous violation is fixed by awaiting something, and this
 * one is not fixable by awaiting anything at all.
 */
export class MainThreadSubprocessError extends Error {
  constructor(region, kind, command) {
    super(`Main-thread subprocess ${kind} (${command}) is forbidden inside "${region}". `
      + 'An asynchronous child-process API still creates the process on the calling thread; '
      + 'submit the work to the Git executor or the scan executor worker instead.');
    this.name = 'MainThreadSubprocessError';
    this.code = 'MAIN_THREAD_SUBPROCESS';
    this.region = region;
    this.kind = kind;
    this.command = command;
  }
}

/** Route violation notices somewhere visible (the server log). */
export function setServerThreadTripwireSink(fn) {
  sink = typeof fn === 'function' ? fn : null;
}

/**
 * Run `fn` with synchronous subprocess creation fenced off.
 *
 * @param {string} region  Name used in the error and the violation record.
 * @param {() => any} fn   The work. May be sync or async.
 * @param {{ mode?: 'enforce' | 'report', includeAsync?: boolean }} options
 *   `includeAsync` widens the fence to asynchronous process creation as well.
 *   Off by default so fences written against the synchronous-only contract keep
 *   it.
 */
export function withoutServerThreadSubprocesses(region, fn, { mode = 'enforce', includeAsync = false } = {}) {
  const context = {
    region: String(region || 'server-thread'),
    mode: mode === 'report' ? 'report' : 'enforce',
    includeAsync: includeAsync === true,
  };
  return zone.run(context, fn);
}

/**
 * #7216b — the wider fence. Alias kept separate from the function above so a
 * call site reads as the contract it is asserting.
 */
export function withoutMainThreadSubprocesses(region, fn, { mode = 'enforce' } = {}) {
  return withoutServerThreadSubprocesses(region, fn, { mode, includeAsync: true });
}

/**
 * Called by the instrumented sync child-process facade before every sync spawn.
 * Outside a fenced region this is a no-op, so ordinary callers are unaffected.
 */
export function assertNoServerThreadSubprocess(kind, command) {
  recordViolation(zone.getStore(), 'sync', kind, command);
}

/**
 * #7216b — called by the instrumented ASYNCHRONOUS child-process facade before
 * every `execFile`/`spawn`/`exec` it forwards. Fires only inside a fence opened
 * with `includeAsync`, so ordinary asynchronous callers are unaffected and the
 * six pre-existing synchronous-only fences keep passing.
 */
export function assertNoMainThreadSubprocess(kind, command) {
  const context = zone.getStore();
  if (!context?.includeAsync) return;
  recordViolation(context, 'async', kind, command);
}

function recordViolation(context, phase, kind, command) {
  if (!context) return;
  const record = Object.freeze({
    region: context.region,
    mode: context.mode,
    phase,
    kind: String(kind || (phase === 'async' ? 'async-subprocess' : 'sync-subprocess')),
    command: String(command || 'unknown').slice(0, 200),
    at: new Date().toISOString(),
  });
  violationCount += 1;
  violations.push(record);
  if (violations.length > MAX_RETAINED_VIOLATIONS) violations.shift();
  const label = phase === 'async' ? 'main-thread-subprocess-tripwire' : 'sync-subprocess-tripwire';
  try {
    sink?.(`[${label}] ${record.mode.toUpperCase()} ${record.region}: ${record.kind} ${record.command}`);
  } catch { /* diagnostics must never change control flow */ }
  if (context.mode !== 'enforce') return;
  throw phase === 'async'
    ? new MainThreadSubprocessError(record.region, record.kind, record.command)
    : new ServerThreadSyncSubprocessError(record.region, record.kind, record.command);
}

/** True while the current async context is inside a fenced region. */
export function insideServerThreadFence() {
  return zone.getStore() != null;
}

export function serverThreadTripwireDiagnostics() {
  return Object.freeze({
    violationCount,
    recentViolations: Object.freeze([...violations]),
  });
}

export function resetServerThreadTripwireForTests() {
  violations.length = 0;
  violationCount = 0;
  sink = null;
}
