// Provider CLI sign-in state for the Usage drawer.
//
// Orbit reads subscription usage by starting each provider's CLI hidden. When
// that CLI is signed out, the hidden session starts the provider's browser
// sign-in, then Orbit kills it on its probe timeout, leaving the operator with a
// stream of sign-in tabs whose localhost callback is already gone. This module
// keeps one signed-out record per provider so a probe never starts a hidden
// CLI that cannot succeed. Scheduled polls only repeat the cheap,
// non-interactive status command; an operator Retry clears the record and
// probes once.

export const PROVIDER_CLI_SIGNIN_PROVIDERS = Object.freeze(['claude', 'codex', 'antigravity', 'grok']);

const PROVIDER_LABELS = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  grok: 'Grok',
});

// Non-interactive status commands. Each prints and exits without opening a
// browser. Antigravity and Grok have no such command, so their signed-out
// state comes only from the sign-in screen of the hidden session.
const STATUS_COMMANDS = Object.freeze({
  claude: Object.freeze(['auth', 'status']),
  codex: Object.freeze(['login', 'status']),
});

// The command the operator runs in a visible terminal to sign in.
const SIGN_IN_COMMANDS = Object.freeze({
  claude: Object.freeze(['auth', 'login']),
  codex: Object.freeze(['login']),
  antigravity: Object.freeze([]),
  grok: Object.freeze([]),
});

export function providerCliLabel(provider) {
  return PROVIDER_LABELS[provider] || String(provider || 'Provider');
}

export function providerCliStatusArgs(provider) {
  return STATUS_COMMANDS[provider] ? [...STATUS_COMMANDS[provider]] : null;
}

export function providerCliSignInArgs(provider) {
  return SIGN_IN_COMMANDS[provider] ? [...SIGN_IN_COMMANDS[provider]] : null;
}

/**
 * Read a status command's result.
 * @returns {'signed_in'|'signed_out'|'unknown'}
 */
export function interpretProviderCliStatus(provider, { code = null, stdout = '', stderr = '' } = {}) {
  const out = String(stdout || '');
  const text = `${out}\n${String(stderr || '')}`;
  if (provider === 'claude') {
    const start = out.indexOf('{');
    const end = out.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(out.slice(start, end + 1));
        if (parsed?.loggedIn === true) return 'signed_in';
        if (parsed?.loggedIn === false) return 'signed_out';
      } catch { /* fall through to text */ }
    }
    if (/not\s+logged\s+in|loggedIn"?\s*:\s*false/i.test(text)) return 'signed_out';
    return 'unknown';
  }
  if (provider === 'codex') {
    if (/not\s+logged\s+in/i.test(text)) return 'signed_out';
    if (code === 0 && /logged\s+in/i.test(text)) return 'signed_in';
    return 'unknown';
  }
  return 'unknown';
}

// Sign-in screens shown by a hidden interactive CLI. Matching any of these
// means the CLI is signed out and is about to (or already did) open a browser.
const SIGNED_OUT_FRAME_PATTERNS = Object.freeze({
  claude: [
    /select\s+login\s+method/i,
    /browser\s+didn'?t\s+open/i,
    /paste\s+code\s+here/i,
    /sign\s+in\s+with\s+your\s+(?:claude|anthropic)/i,
    /please\s+run\s+\/login/i,
    /not\s+logged\s+in/i,
  ],
  codex: [
    /sign\s+in\s+with\s+chatgpt/i,
    /not\s+logged\s+in/i,
    /codex\s+login/i,
  ],
  antigravity: [
    /signing\s+in/i,
    /sign\s+in\s+with\s+google/i,
    /authorize/i,
    /enter.*code/i,
    /not\s+(?:signed|logged)\s+in/i,
  ],
  grok: [
    /sign\s+in/i,
    /log\s*in\s+to\s+(?:grok|x\.ai|xai)/i,
    /not\s+(?:signed|logged)\s+in/i,
    /authorize/i,
  ],
});

export function frameShowsProviderSignIn(provider, frame) {
  const text = String(frame || '');
  if (!text.trim()) return false;
  const patterns = SIGNED_OUT_FRAME_PATTERNS[provider] || [];
  return patterns.some(re => re.test(text));
}

const _state = new Map();

function _blank() {
  return { signedOut: false, since: null, checkedAt: null, source: null, message: null };
}

export function markProviderCliSignedOut(provider, { source = 'status', message = null, now = Date.now() } = {}) {
  const prev = _state.get(provider) || _blank();
  const next = {
    signedOut: true,
    since: prev.signedOut ? prev.since : now,
    checkedAt: now,
    source,
    message: message || `${providerCliLabel(provider)} CLI is signed out.`,
  };
  _state.set(provider, next);
  return { ...next, changed: !prev.signedOut };
}

export function markProviderCliSignedIn(provider, { now = Date.now() } = {}) {
  const prev = _state.get(provider) || _blank();
  const next = { ..._blank(), checkedAt: now };
  _state.set(provider, next);
  return { ...next, changed: prev.signedOut };
}

export function isProviderCliSignedOut(provider) {
  return _state.get(provider)?.signedOut === true;
}

export function getProviderCliSignInState(provider) {
  return { ...(_state.get(provider) || _blank()) };
}

/** Drawer payload: one entry per provider that has been checked. */
export function providerCliSignInSnapshot() {
  const out = {};
  for (const provider of PROVIDER_CLI_SIGNIN_PROVIDERS) {
    const entry = _state.get(provider);
    if (!entry) continue;
    out[provider] = {
      ...entry,
      label: providerCliLabel(provider),
      signInCommand: providerCliSignInArgs(provider),
    };
  }
  return out;
}

export function _resetProviderCliSignInStateForTests() {
  _state.clear();
}

/**
 * Run the provider's non-interactive status command and record the result.
 * Providers without a status command report 'unknown' and change nothing.
 */
export async function checkProviderCliSignIn(provider, {
  bin,
  execFile,
  env = process.env,
  cwd,
  prefixArgs = [],
  timeoutMs = 15_000,
} = {}) {
  const args = providerCliStatusArgs(provider);
  if (!args || !bin || typeof execFile !== 'function') return { state: 'unknown', changed: false };
  let code = 0;
  let stdout = '';
  let stderr = '';
  try {
    const result = await execFile(bin, [...prefixArgs, ...args], {
      env, cwd, timeout: timeoutMs, windowsHide: true, encoding: 'utf8',
    });
    stdout = String(result?.stdout || '');
    stderr = String(result?.stderr || '');
  } catch (err) {
    // Both CLIs exit non-zero when signed out; the output still says why.
    code = typeof err?.code === 'number' ? err.code : null;
    stdout = String(err?.stdout || '');
    stderr = String(err?.stderr || '');
    if (err?.killed || err?.signal) return { state: 'unknown', changed: false };
  }
  const state = interpretProviderCliStatus(provider, { code, stdout, stderr });
  if (state === 'signed_out') return { state, ...markProviderCliSignedOut(provider, { source: 'status' }) };
  if (state === 'signed_in') return { state, ...markProviderCliSignedIn(provider) };
  return { state, changed: false };
}
