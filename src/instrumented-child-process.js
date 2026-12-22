// ============================================================================
// Orbit — instrumented synchronous child-process facade
// ----------------------------------------------------------------------------
// Synchronous subprocess creation is the single largest uninstrumented source
// of main-thread holds in the server: a spawnSync blocks the loop for the whole
// life of the child, and idle profiling put process spawn at the top of the
// cost list with bursty stalls a sampling profiler cannot catch.
//
// This is a DROP-IN replacement for the three synchronous node:child_process
// entry points. Same arguments, same return values, same throwing behaviour —
// the only addition is a blocked-section record naming the command, so a hold
// that overlaps the call can be attributed to it.
//
// Deliberately NOT included: the launch-subprocess guard. src/server.js wraps
// its own sync spawns with both the guard and a heavy-op breadcrumb and keeps
// doing so; adding the guard here would newly make modules throw during a
// guarded launch, which is a behaviour change, not instrumentation.
// ============================================================================

import {
  execSync as _execSync,
  execFileSync as _execFileSync,
  spawnSync as _spawnSync,
} from './managed-child-process.js';
import { beginBlockedSection, endBlockedSection } from './blocked-section-recorder.js';
// #7185 - the enforcement half of this instrumentation. Outside a fenced region
// this is a no-op; inside one a synchronous subprocess is a defect.
import { assertNoServerThreadSubprocess } from './server-thread-subprocess-tripwire.js';
// #7617 - attribution half. `beginGitSpawn` returns null unless
// ORBIT_GIT_SPAWN_TRACE=1, in which case one JSONL line is appended under
// .orbit/tmp naming the caller's file:line, the duration and whether the same
// question of the same ref was already in flight. It adds no cache, no
// throttle and no control flow: with the flag off these wrappers are the same
// functions they were before.
import { beginGitSpawn, endGitSpawn, gitProgramOf } from './git-spawn-attribution.js';

const SECTION_KIND = 'sync-subprocess';
const MAX_COMMAND_LENGTH = 100;
const MAX_ARG_PREVIEW = 3;

// #7486 — a synchronous child with no timeout can hold the server forever.
// 2026-09-13 19:46-20:12 ET the server was offline 25.6 min: an exited git
// probe's stdout pipe was inherited by a helper spawned the same second, so
// spawnSync never saw EOF. Measured the same day (orbit.log + rotations, 41
// recorded sync-subprocess holds on the server thread): max 720 ms, all others
// <= 350 ms. 60 s matches defaultRunGit in worktree-run-isolation.js. A caller
// that legitimately runs longer passes its own `timeout`; an explicit value,
// including 0, is always honoured.
export const DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS = 60_000;

function withDefaults(options) {
  const base = options || {};
  return {
    ...base,
    timeout: base.timeout ?? DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS,
  };
}

// Module-level builders, not closures: the recorder calls these only when a
// section clears the duration threshold, so the label costs nothing otherwise.
function spawnSyncOwner(command, args) {
  return `spawnSync:${commandOf(command)}${argPreview(args)}`;
}

function execFileSyncOwner(command, args) {
  return `execFileSync:${commandOf(command)}${argPreview(args)}`;
}

function execSyncOwner(command) {
  const raw = String(command || 'unknown').trim();
  return /^git(\s|$)/i.test(raw)
    ? `git-execSync:${raw.slice(0, MAX_COMMAND_LENGTH)}`
    : `execSync:${raw.slice(0, MAX_COMMAND_LENGTH) || 'unknown'}`;
}

function commandOf(command) {
  return String(command || 'unknown').slice(0, MAX_COMMAND_LENGTH);
}

function argPreview(args) {
  if (!Array.isArray(args) || args.length === 0) return '';
  let preview = '';
  for (let index = 0; index < args.length && index < MAX_ARG_PREVIEW; index += 1) {
    preview += ` ${String(args[index])}`;
  }
  return preview.slice(0, MAX_COMMAND_LENGTH);
}

export function spawnSync(command, args, options) {
  assertNoServerThreadSubprocess('spawnSync', commandOf(command));
  const started = beginBlockedSection();
  const handle = gitProgramOf(command) ? beginGitSpawn({ argv: args, cwd: options?.cwd, phase: 'sync' }) : null;
  try {
    const result = _spawnSync(command, args, { ...withDefaults(options), shell: options?.shell ?? false });
    endGitSpawn(handle, { status: result?.status });
    return result;
  } catch (error) {
    endGitSpawn(handle, { status: error?.status, error: error?.message });
    throw error;
  } finally {
    endBlockedSection(started, SECTION_KIND, spawnSyncOwner, command, args);
  }
}

export function execFileSync(command, args, options) {
  assertNoServerThreadSubprocess('execFileSync', commandOf(command));
  const started = beginBlockedSection();
  const handle = gitProgramOf(command) ? beginGitSpawn({ argv: args, cwd: options?.cwd, phase: 'sync' }) : null;
  try {
    const result = _execFileSync(command, args, { ...withDefaults(options), shell: options?.shell ?? false });
    endGitSpawn(handle, { status: result?.status });
    return result;
  } catch (error) {
    endGitSpawn(handle, { status: error?.status, error: error?.message });
    throw error;
  } finally {
    endBlockedSection(started, SECTION_KIND, execFileSyncOwner, command, args);
  }
}

export function execSync(command, options) {
  assertNoServerThreadSubprocess('execSync', commandOf(command));
  const started = beginBlockedSection();
  // execSync takes a shell string, not an argv: record the string's own first
  // argument so the subcommand is still comparable with the argv paths.
  const handle = /^\s*git(\.exe)?\s/i.test(String(command || ''))
    ? beginGitSpawn({ argv: String(command || '').trim().split(/\s+/).slice(1), cwd: options?.cwd, phase: 'sync-shell' })
    : null;
  try {
    const result = _execSync(command, withDefaults(options));
    endGitSpawn(handle, { status: 0 });
    return result;
  } catch (error) {
    endGitSpawn(handle, { status: error?.status, error: error?.message });
    throw error;
  } finally {
    endBlockedSection(started, SECTION_KIND, execSyncOwner, command);
  }
}

// ── #7216b — the asynchronous half ──────────────────────────────────────────
// `execFile` does not block the event loop waiting for the child to EXIT, but
// on Windows it still runs CreateProcess to completion on the calling thread
// before it returns a handle, and a discovery sweep over four candidate paths
// pays that cost four times on the server thread. There is no blocked-section
// record to add here — the hold is inside libuv, not around a call this module
// can bracket — so these wrappers exist purely to give the main-thread fence
// something to see. Outside a fence opened with `includeAsync` they are a
// direct pass-through.
import {
  execFile as _execFile,
  exec as _exec,
  spawn as _spawn,
} from './managed-child-process.js';
import { assertNoMainThreadSubprocess } from './server-thread-subprocess-tripwire.js';

export function execFile(command, ...rest) {
  assertNoMainThreadSubprocess('execFile', commandOf(command));
  if (!gitProgramOf(command)) return _execFile(command, ...rest);
  const options = rest.length > 1 ? rest[1] : null;
  const handle = beginGitSpawn({ argv: rest[0], cwd: options?.cwd, phase: 'async' });
  // Only 'close' is observed. Listening for 'error' would newly consume an
  // event the caller may have been crashing on, which is a behaviour change;
  // 'close' always follows 'error' on a failed spawn, so the record still
  // closes with the status the child reported.
  const child = _execFile(command, ...rest);
  child?.once?.('close', code => endGitSpawn(handle, { status: code }));
  return child;
}

export function exec(command, ...rest) {
  assertNoMainThreadSubprocess('exec', commandOf(command));
  if (!/^\s*git(\.exe)?\s/i.test(String(command || ''))) return _exec(command, ...rest);
  const options = rest.length > 1 ? rest[1] : null;
  const handle = beginGitSpawn({
    argv: String(command || '').trim().split(/\s+/).slice(1),
    cwd: options?.cwd,
    phase: 'async-shell',
  });
  const child = _exec(command, ...rest);
  child?.once?.('close', code => endGitSpawn(handle, { status: code }));
  return child;
}

export function spawn(command, ...rest) {
  assertNoMainThreadSubprocess('spawn', commandOf(command));
  if (!gitProgramOf(command)) return _spawn(command, ...rest);
  const options = rest[0];
  const handle = beginGitSpawn({ argv: rest[1], cwd: options?.cwd, phase: 'async' });
  const child = _spawn(command, ...rest);
  child?.once?.('close', code => endGitSpawn(handle, { status: code }));
  return child;
}
