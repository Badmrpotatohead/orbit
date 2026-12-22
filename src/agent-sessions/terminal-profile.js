// ─── Agent Sessions — approved terminal reply profile ────────────────────────
// A real coding CLI queries its terminal. If nothing answers, curses-style TUIs
// and full-screen modes deadlock, so spec v0.4 section 7.2 permits a MINIMAL set
// of emulator replies — and constrains them hard, because a reply is the one
// channel where hostile PTY output can cause bytes to be written back INTO the
// PTY's foreground input buffer.
//
// The constraints implemented here, each traceable to the spec:
//
//   * Replies travel the same sole-writer path as human input (I5), but under a
//     broker-owned reply generation, never the human input lease (section 7.3).
//     That separation lives in the broker; this module owns the byte contract.
//   * Only exact approved request/reply pairs exist. An unrecognised query gets
//     no reply at all — silence, not a guess.
//   * No reply may contain CR, LF or NUL, and none may contain user, host,
//     clipboard, account or secret data. That rules out XTVERSION (emits the
//     terminal's version string), OSC 52 (clipboard), OSC 10/11/12 (colours),
//     and the title-report sequences, all of which are explicitly BLOCKED below
//     rather than merely absent.
//   * Every emitted reply is re-validated against its pair's exact grammar
//     immediately before the PTY write. The emulator proposes; this profile
//     disposes.
//   * Query floods are rate limited. Past the burst budget the profile stops
//     answering for the rest of the epoch instead of emitting unbounded input.
//
// CPR (cursor position report) is the single pair whose bytes are not constant:
// its answer necessarily carries the cursor row and column. Those are terminal
// geometry rather than user content, but because the spec's wording is "fixed
// sequences", CPR ships DISABLED by default and must be turned on by an explicit
// recorded Phase 0 decision (`allowCursorPositionReport`). Its grammar is still
// pinned to digits so it cannot become a carrier for anything else.

const ESC = '';

// Exact constant answers. These are the conservative VT220-class identities;
// they advertise no capability Orbit does not actually render.
const DA1_REPLY = `${ESC}[?62;1;6;22c`;
const DA2_REPLY = `${ESC}[>1;10;0c`;
const DSR_OK_REPLY = `${ESC}[0n`;

export const TERMINAL_PROFILE_REVISION = 'agent-sessions/terminal-profile@1';

/**
 * The closed set of approved request/reply pairs.
 *
 * `request`  — the exact query bytes as the CLI writes them to the PTY.
 * `kind`     — `constant` (byte-identical every time) or `computed` (grammar-bound).
 * `grammar`  — every emitted reply must match this before it reaches the PTY.
 * `default`  — whether the pair is enabled without an explicit recorded decision.
 */
export const APPROVED_TERMINAL_PAIRS = Object.freeze([
  Object.freeze({
    id: 'da1-primary-device-attributes',
    request: `${ESC}[c`,
    alternateRequests: Object.freeze([`${ESC}[0c`]),
    kind: 'constant',
    reply: DA1_REPLY,
    grammar: /^\[\?[0-9;]{1,32}c$/,
    enabledByDefault: true,
    rationale: 'Capability probe. Without it, CLIs assume a dumb terminal and disable colour and cursor addressing.',
  }),
  Object.freeze({
    id: 'da2-secondary-device-attributes',
    request: `${ESC}[>c`,
    alternateRequests: Object.freeze([`${ESC}[>0c`]),
    kind: 'constant',
    reply: DA2_REPLY,
    grammar: /^\[>[0-9;]{1,32}c$/,
    enabledByDefault: true,
    rationale: 'Terminal-class probe. The constant answer carries no build, version or host string.',
  }),
  Object.freeze({
    id: 'dsr-device-status',
    request: `${ESC}[5n`,
    alternateRequests: Object.freeze([]),
    kind: 'constant',
    reply: DSR_OK_REPLY,
    grammar: /^\[0n$/,
    enabledByDefault: true,
    rationale: 'Liveness probe. Answering "terminal ok" unblocks CLIs that wait on it before drawing.',
  }),
  Object.freeze({
    id: 'cpr-cursor-position-report',
    request: `${ESC}[6n`,
    alternateRequests: Object.freeze([]),
    kind: 'computed',
    reply: null,
    grammar: /^\[\d{1,4};\d{1,4}R$/,
    enabledByDefault: false,
    rationale: 'Cursor geometry, not user content — but not byte-constant, so it needs an explicit recorded decision.',
  }),
]);

/**
 * Sequences that are recognised specifically so they can be refused. Listing them
 * makes the refusal auditable instead of relying on "it is not in the allowlist".
 */
export const BLOCKED_TERMINAL_REPLIES = Object.freeze([
  Object.freeze({ id: 'osc-52-clipboard', reason: 'clipboard read/write is never terminal-driven (invariant I7)' }),
  Object.freeze({ id: 'xtversion', reason: 'reply carries the terminal build string (host data)' }),
  Object.freeze({ id: 'osc-10-11-12-colours', reason: 'reply carries host palette configuration' }),
  Object.freeze({ id: 'window-title-report', reason: 'reply can echo attacker-chosen title bytes back as input' }),
  Object.freeze({ id: 'window-geometry-report', reason: 'reply carries host window metrics' }),
  Object.freeze({ id: 'decrqss-status-string', reason: 'DCS-framed reply is unbounded and not grammar-pinnable' }),
]);

const FORBIDDEN_BYTES = Object.freeze([
  { code: 0x00, label: 'NUL' },
  { code: 0x0a, label: 'LF' },
  { code: 0x0d, label: 'CR' },
]);

export const REPLY_BURST_LIMIT = 64;
export const REPLY_WINDOW_MS = 1_000;
export const REPLY_EPOCH_LIMIT = 4_096;

/**
 * Validate a proposed reply against the profile. Called immediately before the
 * single PTY write, on every reply, with no exceptions.
 */
export function validateTerminalReply(pairId, bytes, { allowCursorPositionReport = false } = {}) {
  const pair = APPROVED_TERMINAL_PAIRS.find(entry => entry.id === pairId);
  if (!pair) return { ok: false, reason: 'terminal-reply-pair-unknown' };
  if (!pair.enabledByDefault && !(pair.id === 'cpr-cursor-position-report' && allowCursorPositionReport)) {
    return { ok: false, reason: 'terminal-reply-pair-not-enabled' };
  }

  const text = typeof bytes === 'string' ? bytes : '';
  if (!text) return { ok: false, reason: 'terminal-reply-empty' };
  if (text.length > 64) return { ok: false, reason: 'terminal-reply-too-long' };

  for (const forbidden of FORBIDDEN_BYTES) {
    if (text.includes(String.fromCharCode(forbidden.code))) {
      return { ok: false, reason: `terminal-reply-forbidden-byte:${forbidden.label}` };
    }
  }
  if (!pair.grammar.test(text)) return { ok: false, reason: 'terminal-reply-grammar-mismatch' };
  if (pair.kind === 'constant' && text !== pair.reply) {
    return { ok: false, reason: 'terminal-reply-constant-mismatch' };
  }
  return { ok: true, pairId: pair.id, kind: pair.kind, reason: 'terminal-reply-approved' };
}

/** Match PTY output against the approved requests. Returns the pair id or null. */
export function classifyTerminalRequest(bytes) {
  const text = typeof bytes === 'string' ? bytes : '';
  if (!text) return null;
  for (const pair of APPROVED_TERMINAL_PAIRS) {
    if (text === pair.request) return pair.id;
    if (pair.alternateRequests.includes(text)) return pair.id;
  }
  return null;
}

/**
 * Per-epoch reply budget. A hostile stream that spams queries is answered until
 * the burst budget is spent and then not at all — the epoch's reply authority is
 * withdrawn rather than allowed to emit unbounded bytes into the foreground input
 * buffer. Withdrawal is deliberately irreversible for the epoch.
 */
export function createReplyRateLimiter({
  burstLimit = REPLY_BURST_LIMIT,
  windowMs = REPLY_WINDOW_MS,
  epochLimit = REPLY_EPOCH_LIMIT,
} = {}) {
  let windowStartedAt = 0;
  let windowCount = 0;
  let epochCount = 0;
  let withdrawn = false;
  let withdrawnReason = null;

  return {
    /** @returns {{allowed:boolean, reason:string}} */
    admit(nowMs) {
      if (withdrawn) return { allowed: false, reason: withdrawnReason };
      const now = Number(nowMs);
      if (!windowStartedAt || now - windowStartedAt >= windowMs) {
        windowStartedAt = now;
        windowCount = 0;
      }
      windowCount += 1;
      epochCount += 1;
      if (epochCount > epochLimit) {
        withdrawn = true;
        withdrawnReason = 'terminal-reply-epoch-budget-exhausted';
        return { allowed: false, reason: withdrawnReason };
      }
      if (windowCount > burstLimit) {
        withdrawn = true;
        withdrawnReason = 'terminal-reply-flood-detected';
        return { allowed: false, reason: withdrawnReason };
      }
      return { allowed: true, reason: 'terminal-reply-admitted' };
    },
    withdraw(reason) {
      withdrawn = true;
      withdrawnReason = String(reason || 'terminal-reply-withdrawn');
    },
    get state() {
      return { withdrawn, withdrawnReason, epochCount, windowCount };
    },
  };
}

/**
 * The states in which the reply authority is silent. Mirrors section 7.2: replies
 * stop in auth-blocked, private-input, input-blocked, ownership-uncertain,
 * unsupported-terminal and ended states.
 */
export const REPLY_SILENT_STATES = Object.freeze(new Set([
  'auth_blocked',
  'input_blocked',
  'ownership_uncertain',
  'unsupported_terminal',
  'ended',
  'error',
]));

export function replyAuthorityPermitted({ processState, inputMode, fenceState }) {
  if (REPLY_SILENT_STATES.has(String(processState || ''))) {
    return { permitted: false, reason: `terminal-reply-silent-state:${processState}` };
  }
  if (String(inputMode || '') === 'private_input') {
    return { permitted: false, reason: 'terminal-reply-silent-private-input' };
  }
  if (String(fenceState || '') !== 'open') {
    return { permitted: false, reason: `terminal-reply-fence-closed:${fenceState}` };
  }
  return { permitted: true, reason: 'terminal-reply-permitted' };
}
