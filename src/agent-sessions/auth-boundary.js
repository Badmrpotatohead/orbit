// ============================================================
// Orbit — Agent Sessions authentication boundary (spec v0.4, invariant I2)
// ============================================================
// This is the strictest control in the Agent Sessions spec. Invariant I2
// (section 6) and section 8 (8.1 preflight, 8.2 setup and auth loss, 8.3
// version drift) require that Orbit never read, render, log, store, forward,
// or index vendor login prompts, device codes, URLs, account identifiers,
// passwords, tokens, or authentication terminal output — and that when auth
// state changes mid-Session, EVERY Orbit content buffer closes before the
// first auth byte can enter any of them. Section 5.4 and acceptance 17.5 both
// require this causal ordering to be provable, not merely documented, and
// section 8.2 is explicit about the consequence of failure: "If the auth event
// and first auth byte can race, arrive out of order, or enter any Orbit reader
// or buffer first, the tuple is blocked for both recorded and raw-unrecorded
// Sessions." Post-capture redaction is never an acceptable substitute boundary.
//
// WHY "SOURCE" IS A CLOSED, GATED ENUM
//
// Not every signal that LOOKS like an auth event is trustworthy enough to shut
// off every Orbit content buffer. src/claude-auth-recovery.js's
// `isClaudeAuthLoss(text)` is a real, useful, already-shipped function — but it
// classifies auth loss by pattern-matching PTY/stdout TEXT ("please run
// /login", "401", "invalid_grant", etc.). That is precisely the shape
// invariants I2 and I3 forbid as Session-capture authority: I3 says PTY content
// (any string, pattern, or timing signal within it) can never create Orbit
// authority, and I2 says Orbit must not even be reading auth-adjacent output in
// the first place. `isClaudeAuthLoss` remains legitimate for its original job —
// deciding whether Orbit's queue runner should transparently retry a headless,
// non-Session prompt — because that caller already reads the stream for other
// reasons and sits entirely outside this spec's Session-capture path. Inside
// Agent Sessions it is, AT MOST, `AUTH_SIGNAL_SOURCES.UNTRUSTED_TERMINAL_HINT`:
// something that may prompt Orbit to run a fresh trusted preflight sooner, and
// nothing more. `createAuthGate().signalAuthLoss` below REJECTS that source
// outright — it can never itself close the gate.
//
// THE TRUSTED ALTERNATIVE this module provides instead is content-free by
// construction:
//
//   - `runContentFreePreflight` spawns the CLI with stdout/stderr wired to an
//     OS discard sink and reads back nothing but the process EXIT CODE — a
//     small integer the OS hands to the parent, not stream content.
//   - `observeCredentialFileSignal` follows the shape src/codex-auth-status.js
//     already models: `getCodexAuthStatus` reads a credentials FILE rather than
//     terminal output, which is the acceptable content-free pattern. This
//     implementation goes one step further and never even opens the file —
//     `stat()` alone (existence + mtime) is enough to detect a credential
//     appearing, disappearing, or going stale, without ever reading what is
//     inside it.
//
// See this module's final export, `authBoundaryInventory`, and the honesty
// note above `AUTH_SIGNAL_SOURCES` for which of these is actually verified
// against the real Claude CLI today versus merely modeled and ready for Phase 0
// to confirm.

import { spawn } from '../managed-child-process.js';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { PROCESS_STATES } from './schema.js';
// Section 9 asks a question this module owns ("is observing that credential worth
// anything?") about a fact another module owns ("where does this runner keep it?").
// Importing the id normaliser rather than re-deriving one keeps the two spellings —
// `claude`/`claude-code` and `agy`/`antigravity` — resolved in exactly one place.
import { normaliseRunnerId } from '../agent-config-isolation.js';

// schema.js already owns the closed process-state enum (invariant: one closed
// enum, one place). Reuse it rather than re-declaring the string here, so a
// future rename of the state is a schema.js change this module cannot silently
// drift out of sync with.
const AUTH_BLOCKED_PROCESS_STATE = 'auth_blocked';
if (!PROCESS_STATES.includes(AUTH_BLOCKED_PROCESS_STATE)) {
  throw new Error('agent-sessions/auth-boundary: schema.js PROCESS_STATES no longer includes auth_blocked');
}

// ── 1. Auth signal sources ──────────────────────────────────────────────────
//
// Only the first three may EVER close the gate in `createAuthGate().signalAuthLoss`.
// `UNTRUSTED_TERMINAL_HINT` exists in this enum specifically so a caller can name
// what `isClaudeAuthLoss`-style text sniffing produced — and so `signalAuthLoss`
// has something concrete to reject by name instead of silently ignoring an
// unrecognised string.
export const AUTH_SIGNAL_SOURCES = Object.freeze({
  // A Phase 0-approved preflight whose result is derived only from a process
  // exit code and/or filesystem metadata — see `runContentFreePreflight`.
  CONTENT_FREE_PREFLIGHT: 'content_free_preflight',
  // Filesystem metadata about a vendor credential file — existence and mtime
  // only, never content. See `observeCredentialFileSignal`.
  CREDENTIAL_FILE_OBSERVATION: 'credential_file_observation',
  // An authenticated, process- and epoch-bound metadata channel from the CLI
  // itself (invariant I4's "Phase 0-approved authenticated process-bound
  // metadata channel"). Modeled here as a closed source name for when such a
  // channel is defined; see the honesty note below — no such channel is known
  // to exist for the Claude CLI today.
  AUTHENTICATED_PROCESS_CHANNEL: 'authenticated_process_channel',
  // PTY/stdout TEXT pattern-matching (e.g. src/claude-auth-recovery.js's
  // `isClaudeAuthLoss`). Advisory only. `signalAuthLoss` always rejects this
  // source; it exists in the enum so that rejection is explicit rather than
  // "unrecognised string, defaults to no-op."
  UNTRUSTED_TERMINAL_HINT: 'untrusted_terminal_hint',
});

const TRUSTED_AUTH_SIGNAL_SOURCES = Object.freeze(new Set([
  AUTH_SIGNAL_SOURCES.CONTENT_FREE_PREFLIGHT,
  AUTH_SIGNAL_SOURCES.CREDENTIAL_FILE_OBSERVATION,
  AUTH_SIGNAL_SOURCES.AUTHENTICATED_PROCESS_CHANNEL,
]));

// ── 2. Content-free preflight (section 8.1) ─────────────────────────────────

const DEFAULT_AUTH_CHECK_ARGS = Object.freeze(['auth', 'status']);
const DEFAULT_VERSION_CHECK_ARGS = Object.freeze(['--version']);
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 4000;

function spawnAndWaitForExit(spawnImpl, command, args, options, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawnImpl(command, args, options);
    } catch (error) {
      finish({ exited: false, code: null, reason: `preflight-spawn-error:${error?.code || error?.message || 'spawn'}` });
      return;
    }
    const timer = timeoutMs > 0 ? setTimeout(() => {
      try { child?.kill?.('SIGKILL'); } catch { /* best effort */ }
      finish({ exited: false, code: null, reason: 'preflight-timeout' });
    }, timeoutMs) : null;
    try {
      child?.on?.('error', (error) => {
        if (timer) clearTimeout(timer);
        finish({ exited: false, code: null, reason: `preflight-spawn-error:${error?.code || error?.message || 'spawn'}` });
      });
      child?.on?.('exit', (code) => {
        if (timer) clearTimeout(timer);
        finish({ exited: true, code, reason: 'preflight-exited' });
      });
    } catch (error) {
      if (timer) clearTimeout(timer);
      finish({ exited: false, code: null, reason: `preflight-listener-error:${error?.code || error?.message || 'listener'}` });
    }
  });
}

function statCliIdentity(cliPath) {
  try {
    const stat = statSync(cliPath);
    return Object.freeze({ path: cliPath, sizeBytes: stat.size, mtimeMs: stat.mtimeMs, unreadable: null });
  } catch (error) {
    // Keep the reason. "The binary is not there" and "we are not allowed to look
    // at it" lead to different user-facing messages and different Phase 0
    // conclusions, and collapsing both to null erases that distinction. The error
    // CODE only -- never a message, which on Windows can contain the full path.
    return Object.freeze({ path: cliPath, sizeBytes: null, mtimeMs: null, unreadable: error?.code || 'UNKNOWN' });
  }
}

/**
 * Run the Phase 0-approved content-free auth/version preflight (section 8.1).
 *
 * @param {object} opts
 * @param {string} opts.cliPath — resolved CLI executable path (e.g. from
 *   src/agent-detection.js `resolveClaudeCli()`).
 * @param {Function} [opts.spawnImpl] — injectable in place of node:child_process
 *   `spawn`, for tests. Must accept (command, args, options) and return an
 *   object supporting `.on('exit'|'error', cb)` and optionally `.kill()`.
 * @param {'ignore'|number} [opts.discardSink] — the OS discard sink for
 *   stdout/stderr. Defaults to Node's own `'ignore'`, which never allocates a
 *   readable pipe in this process at all. A caller may instead pass a file
 *   descriptor already opened on the null device.
 * @param {number} [opts.timeoutMs] — non-interactive invocations must not hang;
 *   past this the child is killed and the preflight fails closed.
 * @returns {Promise<{ok:boolean, signedIn:boolean, cliIdentity:object|null, cliVersion:'unknown', reason:string}>}
 */
export async function runContentFreePreflight({
  cliPath,
  spawnImpl = spawn,
  discardSink = 'ignore',
  timeoutMs = DEFAULT_PREFLIGHT_TIMEOUT_MS,
} = {}) {
  const resolvedCliPath = String(cliPath || '').trim();
  if (!resolvedCliPath) {
    return { ok: false, signedIn: false, cliIdentity: null, cliVersion: 'unknown', reason: 'cli-path-required' };
  }

  // ── I2, the whole reason this function exists ─────────────────────────────
  // stdout/stderr point at `discardSink` for BOTH invocations below, on BOTH
  // stream positions. That is not a logging preference — it is the control.
  // Section 8.1: "Before creating a productive transcript, Orbit runs only the
  // Phase 0-approved content-free auth/version preflight. Its raw output goes
  // to an OS discard sink that Orbit cannot read." Reading stdout "just to
  // parse the version" would violate I2, because a re-auth prompt, a device
  // code, or an account email can legitimately appear on that exact stream if
  // the CLI decides mid-command that it needs one — there is no way to read
  // "only the version part" of a stream this module does not control. So
  // neither child below ever has a pipe attached to stdout/stderr, and nothing
  // derived from their content is buffered, parsed, logged, or returned. The
  // only two things this function reads from either child are its EXIT CODE (a
  // small integer the OS itself returns to the parent, never stream content)
  // and, for identity, a stat() of the CLI's own executable file on disk — file
  // metadata about the binary, not about the user's account.
  const stdio = ['ignore', discardSink, discardSink];
  const spawnOptions = { stdio, windowsHide: true };

  const authProbe = await spawnAndWaitForExit(
    spawnImpl, resolvedCliPath, DEFAULT_AUTH_CHECK_ARGS.slice(), spawnOptions, timeoutMs,
  );

  // A second, separate, explicitly non-interactive invocation for version.
  // Its output is unread for the identical I2 reason as above, which means it
  // can never upgrade `cliVersion` past 'unknown' — see the field comment
  // below. A failure here is not fatal to the auth result; version simply stays
  // unknown, which it always does regardless of this probe's outcome.
  await spawnAndWaitForExit(
    spawnImpl, resolvedCliPath, DEFAULT_VERSION_CHECK_ARGS.slice(), spawnOptions, timeoutMs,
  ).catch(() => null);

  const cliIdentity = statCliIdentity(resolvedCliPath);

  if (!authProbe.exited) {
    return { ok: false, signedIn: false, cliIdentity, cliVersion: 'unknown', reason: authProbe.reason };
  }

  // HONESTY NOTE (see the module header and the final report this module ships
  // with): src/claude-auth-recovery.js's `_probeDefaultClaudeAuth` is today's
  // only production caller of `claude auth status`, and it still has to parse
  // the command's JSON stdout to read `loggedIn` — a zero exit code there is
  // only KNOWN to mean "the command ran," not "the command reports signed-in."
  // Until a Phase 0 vendor bakeoff confirms the exit code alone reliably
  // encodes signed-in state for this CLI, this result should be treated as
  // best-effort, not as proof on its own. `AUTH_SIGNAL_SOURCES.
  // CREDENTIAL_FILE_OBSERVATION` (`observeCredentialFileSignal`, below) is the
  // one signal in this module that is verifiably content-free today without
  // that caveat.
  const signedIn = authProbe.code === 0;
  return {
    ok: true,
    signedIn,
    cliIdentity,
    // Never guessed. This function has, by construction, no channel through
    // which a real version string could reach it without reading output — so
    // it always reports 'unknown' rather than a value that looks authoritative
    // but is not.
    cliVersion: 'unknown',
    reason: signedIn ? 'preflight-exit-code-zero' : 'preflight-exit-code-nonzero',
  };
}

/**
 * The trusted, content-free alternative to text-sniffing PTY output for auth
 * state: filesystem METADATA about a credential file, never its content. Mirrors
 * the acceptable shape src/codex-auth-status.js models (`getCodexAuthStatus`
 * reads a credentials FILE, not terminal output) and goes one step further by
 * never opening the file at all — existence and mtime alone are enough to
 * notice a credential appearing, disappearing, or going stale.
 *
 * @param {object} opts
 * @param {string} opts.credentialPath — absolute path to the vendor credential
 *   file (e.g. `~/.claude/.credentials.json`, as used by
 *   src/claude-auth-recovery.js).
 * @param {Function} [opts.statImpl] — injectable in place of node:fs `statSync`.
 * @param {Function} [opts.now] — injectable clock, for tests.
 */
export function observeCredentialFileSignal({
  credentialPath,
  statImpl = statSync,
  now = () => Date.now(),
} = {}) {
  const path = String(credentialPath || '').trim();
  if (!path) {
    return { ok: false, present: false, mtimeMs: null, ageMs: null, reason: 'credential-path-required' };
  }
  try {
    const stat = statImpl(path);
    return {
      ok: true,
      present: true,
      mtimeMs: stat.mtimeMs,
      ageMs: Math.max(0, Number(now()) - Number(stat.mtimeMs)),
      reason: 'credential-file-observed',
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: true, present: false, mtimeMs: null, ageMs: null, reason: 'credential-file-absent' };
    }
    return { ok: false, present: false, mtimeMs: null, ageMs: null, reason: `credential-file-stat-error:${error?.code || 'unknown'}` };
  }
}

// ── 3. The causal-ordering gate (section 8.2) ───────────────────────────────
//
// The exhaustive, ordered list of every Orbit-owned buffer/surface this gate
// closes. `pty_output_admission` is listed first because it is closed FIRST —
// via the single synchronous boolean flip in `closeAdmissionFirst`, strictly
// before any of the other ten surfaces below it. The other ten are closed in
// exactly the order section 8.2 specifies: "revokes composer, human input, and
// terminal replies; closes renderer/transcript/snapshot/scrollback/search/
// clipboard/log/diagnostic admission."
export const AUTH_BOUNDARY_SURFACES = Object.freeze([
  'pty_output_admission',
  'composer',
  'human_input',
  'terminal_replies',
  'renderer',
  'transcript',
  'snapshot_scrollback',
  'search',
  'clipboard_integration',
  'logs',
  'diagnostics',
]);

// Every surface except the boolean-flip one, in the exact required order.
const ORDERED_SURFACE_CLOSERS = Object.freeze(AUTH_BOUNDARY_SURFACES.slice(1));

/**
 * Build the causal-ordering gate for one Session's PTY output admission and
 * per-surface content buffers.
 *
 * @param {object} opts
 * @param {(surface:string)=>void} [opts.onCloseAdmission] — called once per
 *   surface, in order, as each closes. Errors from this callback are caught and
 *   logged — a broken closer must never stop the remaining, more important
 *   closers from running, and must never reopen `admitting`.
 * @param {(line:string)=>void} [opts.log]
 */
export function createAuthGate({ onCloseAdmission = () => {}, log = () => {} } = {}) {
  // THE master boolean. `admitOutput` reads this and nothing else. Every other
  // piece of state below exists for audit/inventory purposes; this one line is
  // the actual control.
  let admitting = true;
  let authBlocked = false;
  let closedAt = null;
  let closedEpochId = null;
  let closedAuthGeneration = null;
  const closedSurfaces = [];

  /**
   * A single synchronous function whose ONLY job is to flip the master
   * boolean, before any per-surface closer runs. This is what makes "before
   * the first auth byte" a property of the code rather than a hope about
   * scheduling: there is no `await`, no callback, no I/O anywhere near this
   * assignment. By the time `signalAuthLoss` returns — indeed, by the time
   * this function itself returns — every subsequent `admitOutput()` call sees
   * `false`, including one racing in on another turn of the event loop.
   */
  function closeAdmissionFirst() {
    admitting = false;
  }

  function closeSurface(name) {
    closedSurfaces.push(name);
    try {
      onCloseAdmission(name);
    } catch (error) {
      try {
        log(`auth-boundary-surface-close-error surface=${name} error=${error?.message || error}`);
      } catch { /* never throw from logging */ }
    }
  }

  return {
    /**
     * May PTY bytes be read into user space right now? Reads the master
     * boolean only — no derived state, no async lookup.
     */
    admitOutput(chunkMeta) {
      void chunkMeta; // content-free by construction: never inspected, never stored.
      return admitting;
    },

    /**
     * Accept a mid-Session auth-loss signal. Rejects any source that is not one
     * of the three trusted `AUTH_SIGNAL_SOURCES`. On acceptance, closes every
     * surface in `AUTH_BOUNDARY_SURFACES`, in order, synchronously, before
     * returning — see `closeAdmissionFirst` above for why that ordering is
     * enforced in code rather than left as a comment.
     *
     * Routing subsequent PTY output to an OS discard sink, or ending the exact
     * process, and directing the user to the separate auth terminal, are all
     * Supervisor responsibilities that happen AFTER this call returns
     * `{ok:true}` — this gate owns no PTY and performs none of that itself.
     */
    signalAuthLoss({ source, epochId, authGeneration } = {}) {
      if (!TRUSTED_AUTH_SIGNAL_SOURCES.has(String(source || ''))) {
        return { ok: false, reason: `auth-signal-source-untrusted:${source}` };
      }
      const epoch = String(epochId ?? '').trim();
      if (!epoch) return { ok: false, reason: 'auth-signal-epoch-required' };
      const generation = Number(authGeneration);
      if (!Number.isSafeInteger(generation) || generation < 0) {
        return { ok: false, reason: 'auth-signal-generation-invalid' };
      }

      if (authBlocked) {
        // Idempotent: a second trusted signal for an already-closed gate is a
        // no-op, not a re-run of every closer.
        return { ok: true, alreadyBlocked: true, reason: 'auth-already-blocked', closedSurfaces: [...closedSurfaces] };
      }

      // ── Everything from here to `authBlocked = true` runs synchronously, in
      // this exact order, with no `await` anywhere in between.
      closeAdmissionFirst();
      closedSurfaces.push('pty_output_admission');
      for (const surface of ORDERED_SURFACE_CLOSERS) closeSurface(surface);

      authBlocked = true;
      closedAt = new Date().toISOString();
      closedEpochId = epoch;
      closedAuthGeneration = generation;

      try {
        log(`auth-boundary-closed source=${source} epoch=${epoch} generation=${generation}`);
      } catch { /* never throw from logging */ }

      return { ok: true, alreadyBlocked: false, reason: 'auth-loss-admitted', closedSurfaces: [...closedSurfaces] };
    },

    get state() {
      return Object.freeze({
        admitting,
        authBlocked,
        closedAt,
        closedEpochId,
        closedAuthGeneration,
        closedSurfaces: [...closedSurfaces],
      });
    },
  };
}

// ── 4. Provability gate ─────────────────────────────────────────────────────

/**
 * Section 8.2: "If the auth event and first auth byte can race, arrive out of
 * order, or enter any Orbit reader or buffer first, the tuple is blocked for
 * both recorded and raw-unrecorded Sessions." This function is the single place
 * that decision gets made, and it does not soften the consequence: when any of
 * the three properties is false, `blockedTuple` is TRUE, which per the spec
 * blocks the entire embedded tuple — including raw-unrecorded mode. There is no
 * partial-credit "disable composer but keep raw" outcome.
 */
export function assertAuthOrderingProvable({
  signalIsAuthenticated,
  signalIsEpochBound,
  signalIsSynchronousWithAdmission,
} = {}) {
  const properties = {
    signalIsAuthenticated: !!signalIsAuthenticated,
    signalIsEpochBound: !!signalIsEpochBound,
    signalIsSynchronousWithAdmission: !!signalIsSynchronousWithAdmission,
  };
  const failed = Object.keys(properties).filter((key) => !properties[key]);
  const provable = failed.length === 0;
  return {
    provable,
    blockedTuple: !provable,
    reason: provable
      ? 'auth-ordering-provable'
      : `auth-ordering-not-provable:${failed.join(',')}`,
  };
}

// ── 5. External auth terminal request (section 8.2) ─────────────────────────

/**
 * Build (never execute) the request Orbit hands the OS to open a SEPARATE
 * terminal running the verified vendor command. Orbit owns no PTY, stdout/
 * stderr pipe, screen buffer, accessibility handle, renderer, logger, or
 * clipboard bridge for that terminal — this function only describes what the OS
 * should launch; it must never itself be invoked with any stdio pipe attached,
 * which would silently reopen exactly the content channel I2 forbids.
 *
 * The command launched is the plain interactive CLI (matching how Orbit's own
 * queue runner already directs a user today — see the `/login` references in
 * src/server.js), not a "login" subcommand: Claude Code's own sign-in flow is
 * the `/login` slash command typed inside its ordinary interactive session, not
 * a separate non-interactive vendor entry point.
 */
export function buildExternalAuthTerminalRequest({ cliPath, platform = process.platform } = {}) {
  const resolvedCliPath = String(cliPath || '').trim();
  if (!resolvedCliPath) {
    return { ok: false, command: null, args: [], disclosure: null, reason: 'cli-path-required' };
  }

  const disclosure = 'Orbit is opening a separate terminal window running the official CLI so you can sign in there. '
    + 'Orbit owns no PTY, output stream, screen buffer, renderer, log, or clipboard bridge for that window — it cannot '
    + 'read anything typed or shown in it. Orbit only learns afterward, through a separate closed status check, whether '
    + 'sign-in succeeded.';

  switch (String(platform || '')) {
    case 'win32':
      // Detaches immediately; `start` does not keep cmd.exe attached to the new
      // console, so Orbit's spawning process holds no handle to it either.
      return {
        ok: true,
        command: 'cmd.exe',
        args: ['/c', 'start', '""', resolvedCliPath],
        disclosure,
        reason: 'external-auth-terminal-request-built',
      };
    case 'darwin':
      return {
        ok: true,
        command: 'open',
        args: ['-a', 'Terminal', resolvedCliPath],
        disclosure,
        reason: 'external-auth-terminal-request-built',
      };
    default:
      return {
        ok: true,
        command: 'x-terminal-emulator',
        args: ['-e', resolvedCliPath],
        disclosure,
        reason: 'external-auth-terminal-request-built',
      };
  }
}

// ── 6. Version drift (section 8.3) ───────────────────────────────────────────

function parseVersionParts(version) {
  return String(version || '').trim().split('.').map((part) => {
    const n = parseInt(part, 10);
    return Number.isFinite(n) ? n : 0;
  });
}

function compareVersions(a, b) {
  const partsA = parseVersionParts(a);
  const partsB = parseVersionParts(b);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (partsA[i] || 0) - (partsB[i] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function inRange(version, range) {
  if (!range || typeof range !== 'object') return false;
  const { min, max } = range;
  if (min != null && compareVersions(version, min) < 0) return false;
  if (max != null && compareVersions(version, max) > 0) return false;
  return true;
}

/**
 * Classify a CLI version against the three Phase 0-recorded ranges from
 * section 8.3. `unknown` is NEVER silently promoted to `raw_compatible` — a
 * caller must pass `allowUnknownAsRaw: true` explicitly, and even then the
 * result carries the exact label section 2.2 requires the product surface to
 * show: "Unverified raw compatibility." That label may only ever be shown when
 * the recorded Phase 0 decision permits the downgrade — this function does not
 * decide that on its own; it only refuses to fabricate a version tier when
 * asked not to.
 */
export function classifyVersionDrift({
  version,
  trustedIntegrationRange = null,
  rawCompatibleRange = null,
  blockedRange = null,
  allowUnknownAsRaw = false,
} = {}) {
  const v = String(version || '').trim();
  if (!v || v.toLowerCase() === 'unknown') {
    return {
      tier: 'unknown',
      composerAllowed: false,
      rawAllowed: !!allowUnknownAsRaw,
      label: allowUnknownAsRaw ? 'Unverified raw compatibility' : null,
      reason: allowUnknownAsRaw
        ? 'version-unknown-raw-permitted-by-explicit-phase0-flag'
        : 'version-unknown-blocked-by-default',
    };
  }

  if (blockedRange && inRange(v, blockedRange)) {
    return { tier: 'blocked', composerAllowed: false, rawAllowed: false, label: null, reason: 'version-in-blocked-range' };
  }
  if (trustedIntegrationRange && inRange(v, trustedIntegrationRange)) {
    return {
      tier: 'trusted_integration', composerAllowed: true, rawAllowed: true, label: null,
      reason: 'version-in-trusted-integration-range',
    };
  }
  if (rawCompatibleRange && inRange(v, rawCompatibleRange)) {
    return {
      tier: 'raw_compatible', composerAllowed: false, rawAllowed: true, label: null,
      reason: 'version-in-raw-compatible-range',
    };
  }
  // Outside every approved range and not blank/unknown: fail closed, the same
  // way an unrecognised state fails closed everywhere else in this spec.
  return { tier: 'blocked', composerAllowed: false, rawAllowed: false, label: null, reason: 'version-outside-all-approved-ranges' };
}

// ── 7. Privacy-acceptance oracle (17.5) ──────────────────────────────────────

/**
 * The frozen, exhaustive list of every Orbit-owned buffer/surface the gate
 * closes on auth loss. This is the oracle the privacy acceptance test (17.5)
 * iterates over — it must remain exhaustive and must stay byte-identical to
 * `AUTH_BOUNDARY_SURFACES` used by `createAuthGate`, which is why this function
 * returns that same frozen array rather than a second, hand-maintained copy.
 */
export function authBoundaryInventory() {
  return AUTH_BOUNDARY_SURFACES;
}

// ── 8. Capture admission gate (spec amendment 001, invariant I2b) ────────────
//
// The amendment inverts the problem this module originally could not solve.
//
// Detecting that an authentication flow has STARTED requires a trusted,
// content-free, epoch-bound signal from the CLI. For the target tuple no such
// signal exists — that finding is recorded in audit-008 and has not changed.
//
// But capture does not actually need to know when a login begins. It needs to
// never record one. Those are different requirements, and the second is
// satisfiable with what the filesystem already tells us: an authentication flow
// happens, by definition, while the Session is NOT authenticated. Gate capture on
// the authenticated state and the flow can never be captured, with no mid-stream
// detection and no race to lose.
//
// The observation is a stat: presence and modification time, never a read. That
// keeps the gate itself inside I2c — the module that decides whether content may
// be stored never touches credential content to decide it.

export const CAPTURE_ADMISSION = Object.freeze({
  ADMITTED: 'admitted',
  REFUSED: 'refused',
});

/**
 * Decide whether Session content capture may be admitted right now.
 *
 * Fails closed on every ambiguity. A stat error that is not a proved absence means
 * we cannot establish the authenticated state, and an unestablished state is
 * treated as unauthenticated — the cost of a false refusal is an unrecorded
 * Session, which is a fully supported product state; the cost of a false admission
 * is a login prompt in a durable store.
 */
export function evaluateCaptureAdmission({ credentialPath, statImpl = statSync, now = () => Date.now() } = {}) {
  const observation = observeCredentialFileSignal({ credentialPath, statImpl, now });

  if (!observation.ok) {
    return {
      admission: CAPTURE_ADMISSION.REFUSED,
      authenticated: false,
      failedClosed: true,
      reason: `capture-refused-unestablished:${observation.reason}`,
    };
  }
  if (!observation.present) {
    return {
      admission: CAPTURE_ADMISSION.REFUSED,
      authenticated: false,
      failedClosed: false,
      reason: 'capture-refused-unauthenticated',
    };
  }
  return {
    admission: CAPTURE_ADMISSION.ADMITTED,
    authenticated: true,
    failedClosed: false,
    mtimeMs: observation.mtimeMs,
    reason: 'capture-admitted-authenticated',
  };
}

/**
 * Watch the authenticated state for one process epoch.
 *
 * On the first observed loss it invokes `onLostAuthentication` exactly once, which
 * the caller wires to the irreversible capture-stop fence (I9). Capture never
 * resumes within an epoch even if authentication returns — that is the fence's
 * contract, not a limitation of this monitor, and it is why the callback is
 * one-shot.
 */
export function createCaptureAuthMonitor({
  credentialPath,
  onLostAuthentication = () => {},
  statImpl = statSync,
  now = () => Date.now(),
} = {}) {
  let authenticated = null;
  let lossReported = false;

  return {
    /** Evaluate once. Safe to call on a timer or on any Session lifecycle event. */
    poll() {
      const decision = evaluateCaptureAdmission({ credentialPath, statImpl, now });
      const wasAuthenticated = authenticated;
      authenticated = decision.authenticated;

      // Only a TRANSITION out of authenticated stops capture. A Session that began
      // unauthenticated was never recording, so there is nothing to stop.
      if (wasAuthenticated === true && decision.authenticated === false && !lossReported) {
        lossReported = true;
        try {
          onLostAuthentication(decision);
        } catch {
          // A failing notifier must not make the gate report success. The decision
          // returned below already refuses capture regardless.
        }
      }
      return decision;
    },
    get state() {
      return Object.freeze({ authenticated, lossReported });
    },
  };
}

// ── 9. Per-runner authenticated state (#7081) ───────────────────────────────
//
// WHY SECTION 8 ALONE IS NOT ENOUGH ANY MORE, and why leaving it as-is would have
// been a silent regression rather than a neutral omission.
//
// `evaluateCaptureAdmission` above gates capture on `observeCredentialFileSignal`,
// which stats one credential file. That was sound while EVERY Session had its own
// isolated configuration directory: the file could only appear inside a directory
// this Session owns if this Session had just authenticated, so its presence really
// did mean "authenticated now, in this epoch."
//
// #7059 removed that premise for four of the five non-Claude runners. Codex, Grok,
// OpenCode and AGY now reuse the operator's real store, where the credential file
// already exists and always will. Statting it there answers a question about the
// COMPUTER, not about the Session — and the answer is "yes" before the Session
// starts, while it runs, and after it ends. A gate whose answer cannot change is
// not a gate.
//
// MEASURED 2026-09-03, and this is the fact that settles it rather than an argument
// from shape: ~/.grok/auth.json exists on the probe machine (1740 bytes), and
// `grok models` on that same machine prints "You are not authenticated." A file-
// presence gate would have admitted capture for a Session that is about to show the
// operator a sign-in flow. That is precisely the recording B2 exists to prevent.
//
// WHAT REPLACES IT. Each runner gets an explicit, recorded answer to one question:
// does the signal available for THIS runner, under THIS Session's isolation plan,
// establish that the Session is authenticated? The registry below answers it per
// runner and per plan, and `evaluateRunnerCaptureAdmission` refuses whenever the
// answer is not a recorded yes. An unmeasured runner therefore refuses capture — it
// does not inherit another runner's proof, and it does not fall back to the stat.
//
// WHAT THIS DELIBERATELY DOES NOT DO. It does not read any credential's contents,
// and it does not read any CLI's auth-status OUTPUT. The exit-code route was
// measured and is dead: `grok models` and `opencode auth list` each exit 0 in BOTH
// the credential-present and credential-absent states
// (negative controls run under a redirected configuration home with every provider
// key cleared), so a content-free exit code cannot encode auth state for any of
// them. Reporting that honestly is the point; inventing a signal that reads their
// stdout would trade the exact protection this module exists to provide for a green
// row.

/**
 * Where each runner's credential file lives RELATIVE to whichever configuration
 * directory the Session will actually use, and whether observing it there
 * establishes an authenticated state.
 *
 * The file names deliberately mirror `RUNNER_CREDENTIAL_MODEL` in
 * src/agent-config-isolation.js rather than restating an absolute path: that module
 * owns where a credential lives, this one owns what observing it is worth.
 */
export const RUNNER_AUTH_STATE_SIGNALS = Object.freeze({
  claude: Object.freeze({
    label: 'Claude Code',
    credentialFileName: '.credentials.json',
    // The isolated directory is created empty by Orbit and nothing is ever copied into it
    // (#7936; a leftover copy is moved aside before launch), so a file inside it is this
    // Session's own.
    isolatedFilePresenceEstablishesState: true,
    sharedStateSignal: 'file-presence',
    // Not established even for Claude. In shared mode the file is the operator's own
    // ~/.claude/.credentials.json, which pre-exists the Session; and Claude Code 2.1+
    // may keep the live OAuth in the OS keychain instead, so its absence does not
    // mean signed out either. Neither direction is informative.
    sharedStateEstablished: false,
    evidence: 'isolated path unchanged since amendment 001; shared path unestablished — the file pre-exists the Session, and 2.1+ may hold the live credential in the OS keychain',
  }),
  codex: Object.freeze({
    label: 'Codex CLI',
    credentialFileName: 'auth.json',
    isolatedFilePresenceEstablishesState: true,
    sharedStateSignal: 'file-presence',
    sharedStateEstablished: false,
    evidence: 'UNMEASURED: one interactive Codex CLI session (the npm shim with no subcommand, owning an Orbit MCP bridge child) was live throughout #7081, and spawning a second while one is open is a recorded failure condition of this work. The Codex desktop app and Orbit\'s own queued `codex exec` runs were also present and are NOT reasons to refuse — an earlier revision counted them and skipped Codex on that basis.',
  }),
  grok: Object.freeze({
    label: 'Grok CLI',
    credentialFileName: 'auth.json',
    isolatedFilePresenceEstablishesState: true,
    sharedStateSignal: 'file-presence',
    // DISPROVED, not merely unmeasured. See the section header.
    sharedStateEstablished: false,
    evidence: 'DISPROVED 2026-09-03 in both directions: ~/.grok/auth.json present (1740 bytes, mtime 23:37:37Z) while `grok models` reported "You are not authenticated."; the operator then signed in and the same command reported "You are logged in with grok.com" with auth.json unchanged at 1740 bytes and mtime 23:37:37Z. The state changed and the file metadata did not. Exit code 0 throughout.',
  }),
  opencode: Object.freeze({
    label: 'OpenCode',
    credentialFileName: 'auth.json',
    isolatedFilePresenceEstablishesState: true,
    sharedStateSignal: 'file-presence',
    sharedStateEstablished: false,
    evidence: 'UNESTABLISHED 2026-09-03: `opencode auth list` reports 1 stored credential and exits 0; with the four XDG roots redirected it reports 0 credentials and also exits 0, so no content-free signal separates the two states',
  }),
  antigravity: Object.freeze({
    label: 'AGY',
    // audit-038-antigravity: there is no credential file anywhere. Redirecting HOME,
    // USERPROFILE, APPDATA and LOCALAPPDATA all failed to move it, because it is not
    // in a file to move.
    credentialFileName: null,
    isolatedFilePresenceEstablishesState: false,
    sharedStateSignal: 'os-keyring',
    sharedStateEstablished: false,
    evidence: 'UNMEASURED: with no credential file to stat, whatever file-shaped answer serves the other four cannot serve it. AGY was NOT blocked by the operator\'s Antigravity IDE, contrary to an earlier revision that matched the desktop application\'s process name; what stops a measurement is that nobody has established whether the AGY CLI can start without a credential, and one that cannot answers by opening a sign-in flow on the operator\'s screen.',
  }),
});

/** The recorded signal for one runner, or null when nothing is recorded for it. */
export function runnerAuthStateSignal(runnerId) {
  return RUNNER_AUTH_STATE_SIGNALS[normaliseRunnerId(runnerId)] || null;
}

/**
 * The credential file THIS Session's child will actually consult, given the
 * configuration directory it was handed.
 *
 * Returns null when the runner keeps no credential in a file (AGY) or when no
 * directory was resolved. A null here becomes a refusal upstream, never a fallback
 * to a Claude-shaped guess — which is what session-runtime.js's old
 * `credentialPathFor` did, joining `.credentials.json` onto every runner's directory
 * and therefore statting a path that cannot exist for four of the six.
 */
export function runnerCredentialPath(runnerId, configDir) {
  const signal = runnerAuthStateSignal(runnerId);
  if (!signal?.credentialFileName || !configDir) return null;
  return join(configDir, ...signal.credentialFileName.split('/'));
}

/**
 * Decide whether Session content capture may be admitted for ONE runner under ONE
 * isolation plan.
 *
 * Fails closed on every ambiguity, exactly as `evaluateCaptureAdmission` does and
 * for the same reason: a false refusal costs an unrecorded Session, which is a fully
 * supported product state; a false admission puts a login prompt in a durable store.
 *
 * @param {object} opts
 * @param {string} opts.runnerId
 * @param {object} opts.decision — `resolveConfigIsolation()`'s result for this Session.
 * @param {object} opts.availability — `credentialAvailability()`'s result, computed
 *   against the environment the child will actually receive. This is the passive
 *   answer preferred over spawning each CLI on a cadence to ask: it already accounts
 *   for files, OS keyrings, and provider keys that neutralisation removed.
 * @param {string|null} opts.configDir — the directory the child will read.
 */
export function evaluateRunnerCaptureAdmission({
  runnerId,
  decision = null,
  availability = null,
  configDir = null,
  statImpl = statSync,
  now = () => Date.now(),
} = {}) {
  const id = normaliseRunnerId(runnerId);
  const signal = runnerAuthStateSignal(id);
  const refuse = (reason, failedClosed = true, plan = null) => Object.freeze({
    admission: CAPTURE_ADMISSION.REFUSED,
    authenticated: false,
    failedClosed,
    runnerId: id,
    plan,
    reason,
  });

  if (!signal) return refuse(`capture-refused-no-recorded-auth-state-signal:${id || '(none)'}`);
  if (!decision) return refuse('capture-refused-no-isolation-decision');

  if (decision.isolate === true) {
    // The historical path, unchanged in meaning. A credential inside a directory
    // Orbit created for this Session can only be this Session's own.
    if (!signal.isolatedFilePresenceEstablishesState) {
      return refuse(`capture-refused-isolated-state-unestablished:${id}`, true, 'isolated');
    }
    const credentialPath = runnerCredentialPath(id, configDir);
    if (!credentialPath) return refuse(`capture-refused-no-credential-path:${id}`, true, 'isolated');
    const base = evaluateCaptureAdmission({ credentialPath, statImpl, now });
    return Object.freeze({ ...base, runnerId: id, plan: 'isolated' });
  }

  // ── Shared login. The store pre-exists the Session, so nothing about the store is
  // by itself a statement about the Session. Two things must both hold.

  // 1. The Session must actually carry a credential once the environment has been
  //    cleaned. This is the half a stat cannot see, and it is the half that catches
  //    a runner whose only credential is a provider key neutralisation removes.
  if (availability?.hasCredential !== true) {
    return refuse(`capture-refused-unauthenticated:${availability?.reason || 'no-availability'}`, false, 'shared');
  }

  // 2. The signal that credential is observed through must be one that establishes an
  //    authenticated STATE. For every runner on this machine it does not — see the
  //    per-runner `evidence` above — so this is where capture stops today, and it
  //    stops for a reason a reader can check rather than a default nobody set.
  if (!signal.sharedStateEstablished) {
    return refuse(
      `capture-refused-shared-login-state-unestablished:${id}:${signal.sharedStateSignal || 'none'}`,
      true, 'shared',
    );
  }

  return Object.freeze({
    admission: CAPTURE_ADMISSION.ADMITTED,
    authenticated: true,
    failedClosed: false,
    runnerId: id,
    plan: 'shared',
    reason: `capture-admitted-authenticated:${availability.sources.join(',')}`,
  });
}
