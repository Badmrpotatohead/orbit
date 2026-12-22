import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_SIGN_IN_MESSAGE } from './agent-config-isolation.js';
import { resolveFallbackPolicy } from './fallback-policy.js';
import { extractUsageBlockDetails } from './provider-usage-block.js';

const present = value => typeof value === 'string' && value.trim().length > 0;

// Only presence and locally provable validity leave this boundary. Never return
// provider output or credential contents in a diagnostic.
export function inspectLaunchCredential({ runner, env = {}, home = homedir(), now = Date.now(), read = readFileSync, exists = existsSync, platform = process.platform } = {}) {
  const fail = (credential, reason) => ({ ok: false, failureClass: 'auth', credential,
    message: `Provider authentication unavailable: ${credential} (${reason}).` });
  if (runner === 'claude') {
    if (['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].some(key => present(env[key]))) return { ok: true };
    // Never open the Claude credential. The caller asks the CLI for status against
    // its default config (or an explicit debug override), including OS keychain login.
    return { ...fail('Claude Code login', 'status check required'),
      nativeStorePossible: true, message: CLAUDE_SIGN_IN_MESSAGE };
  }
  if (runner === 'codex') {
    if (['OPENAI_API_KEY', 'OPENAI_CODEX_ACCESS_TOKEN', 'CODEX_ACCESS_TOKEN'].some(key => present(env[key]))) return { ok: true };
    const credential = join(env.CODEX_HOME || join(home, '.codex'), 'auth.json');
    let auth;
    try { auth = JSON.parse(read(credential, 'utf8')); }
    catch { return { ...fail(credential, 'missing, unreadable or malformed'), nativeStorePossible: true }; }
    if (present(auth?.OPENAI_API_KEY)) return { ok: true };
    const token = auth?.tokens?.access_token;
    if (!present(token)) return fail(credential, 'missing access token');
    let expiresAt = null;
    try { expiresAt = Number(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp) * 1000; } catch { /* opaque tokens have no local expiry */ }
    // The shared Codex store can refresh in place; Orbit never copies it.
    if (expiresAt && expiresAt <= now && !present(auth?.tokens?.refresh_token)) return fail(credential, 'expired access token without refresh credential');
    return { ok: true };
  }
  return { ok: true, reason: 'runner-native-preflight' };
}

// #8442 -- decide auth/quota only from provider-owned rows, never from a redraw
// fragment. A TUI repaints with cursor addressing, so "a line" in the ANSI-stripped
// stream is an arbitrary run of unrelated fragments: assistant prose, tool output
// and the thinking pane that merely quote "token expired" or "Authentication
// failed" would start a line whenever the scan window or a cursor jump put them
// there (q13117, q13119, q13120 were all killed this way). So the raw stream is
// turned into rows the way a terminal would: \r, \n, and a cursor move to column 1
// start a row; a cursor move to any other column, and the cut where the bounded
// tail window starts, are REDRAW boundaries. Only the text before a row's first
// boundary is a row start; everything after it is a fragment and is never matched.
export const REDRAW = '\uE000';
const ESCAPE_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[([0-?]*)[ -/]*([@-~]))/g;
const OPEN_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07]{0,255})?$/;
const C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
function markEscape(match, params, final) {
  if (final === undefined) return '';
  const first = parseInt(params.split(';')[final === 'H' || final === 'f' ? 1 : 0], 10);
  if ('HfG`'.includes(final)) return Number.isNaN(first) || first <= 1 ? '\n' : REDRAW;
  if (final === 'E' || final === 'F') return '\n';
  return 'CDda'.includes(final) ? REDRAW : '';
}
export function markRedrawBoundaries(raw, carry = '') {
  const input = carry + String(raw ?? '').replaceAll(REDRAW, '');
  const open = OPEN_ESCAPE_RE.exec(input);
  const body = open ? input.slice(0, open.index) : input;
  return { text: body.replace(ESCAPE_RE, markEscape).replace(C0_RE, '').replace(/\r/g, '\n'), carry: open ? open[0] : '' };
}

export function classifyProviderRefusal(text, { isClean = false } = {}) {
  const marked = isClean ? String(text || '') : markRedrawBoundaries(text).text;
  const clean = marked.replaceAll(REDRAW, '');
  for (const raw of marked.split('\n')) {
    // Assistant, thinking and tool-call rows carry the harness's own bullet
    // (claude/grok: ● ✻), so those markers are not stripped as gutter.
    let line = raw.split(REDRAW, 1)[0].trim().replace(/^[│┃╰─!⚠\s]+/u, '');
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        const event = JSON.parse(line);
        // Tool output and assistant prose can quote errors; only provider error
        // envelopes are authoritative in structured streams.
        if (!['error', 'turn.failed'].includes(event.type) && !(event.type === 'result' && event.is_error)) continue;
        line = event.error?.message || event.message || event.result || '';
      } catch { continue; }
    }
    line = String(line).replace(/^(?:Error|API Error):\s*/i, '');
    // #7657: the incident's "Login expired" frame and the deterministic
    // single-use refresh rejection were absent from the existing auth scanner.
    // Reuse its buffering/envelope rules and lifecycle handling, not a new watcher.
    if (/^(?:login expired\b|invalid_grant\b)/i.test(line)) {
      return { failureClass: 'auth', message: 'Provider refused authentication: sign in or replace the expired credential.' };
    }
    // `individual quota reached` is agy's own wall, not Gemini API's:
    //   "Individual quota reached. Please upgrade your subscription to increase
    //    your limits. Resets in 3h59m54s"
    // (captured 2026-09-17, run q12265). It belongs in THIS classifier rather
    // than in a new scanner because this is the one place that already sees each
    // line on its own with the TUI gutter stripped — the provider-keyed
    // single-line patterns in QUOTA_TERMINAL_SIGNATURES cannot match it once the
    // PTY wraps the sentence or prefixes it with a box-drawing gutter, and both
    // happen in a live agy screen. Classifying it here makes the EXISTING
    // fallback fire: _detectQuotaWall and detectTerminalQuotaSignature both
    // consult this classifier first, so shouldTriggerEarlyQuotaKill and the
    // quota fallback path need no change of their own.
    if (/^(?:you(?:'|’)?ve hit your usage limit\b|you have \d+ usage limit resets? available\b|(?:your )?quota (?:exhausted|exceeded)\b|usage limit reached\b|individual quota reached\b|insufficient[_ ]quota\b)/i.test(line)) {
      return {
        failureClass: 'quota',
        message: 'Provider refused the live session: quota or usage limit exhausted.',
        quotaText: clean.slice(-4096),
        usageBlock: extractUsageBlockDetails(clean, { isClean: true }),
      };
    }
    if (/^(?:(?:your )?(?:oauth |access |authentication )?token (?:has )?expired\b|(?:your )?(?:authentication|credentials?|session) (?:has |have )?expired\b|expired (?:auth|token|credential)\b|(?:(?:you are|you(?:'|’)?re|claude(?: code)?(?: is)?|codex(?: is)?)\s+)?not logged in\b[^\n]*(?:please\s+(?:run\s+)?\/login\b|run\s+(?:claude|codex)\s+(?:login|auth)\b)|authentication (?:failed|required)\b|invalid (?:api[ _-]?key|authentication token|access token)\b|401\s+unauthorized\b|unauthorized(?:\s+request)?(?:[.!:]|$)|authentication_error\b|401\s*\{[^\n]*"(?:authentication_error|invalid_api_key)"|please (?:run \/login|log in|sign in)\b)/i.test(line)) {
      return { failureClass: 'auth', message: 'Provider refused authentication: sign in or replace the expired credential.' };
    }
  }
  return null;
}

const REFUSAL_TAIL = 16384;
export function createProviderRefusalScanner() {
  const tails = new Map();
  const carries = new Map();
  return (chunk, channel = 'stdout', cleanChunk = null) => {
    let marked;
    if (chunk != null && String(chunk) !== '') {
      const parsed = markRedrawBoundaries(chunk, carries.get(channel) || '');
      carries.set(channel, parsed.carry);
      marked = parsed.text;
    } else marked = cleanChunk != null ? String(cleanChunk) : '';
    let text = (tails.get(channel) || '') + marked;
    const start = text.length - REFUSAL_TAIL;
    // A window that starts mid-row must not make its first fragment a row start.
    if (start > 0) text = (text[start - 1] === '\n' ? '' : REDRAW) + text.slice(start);
    tails.set(channel, text);
    return classifyProviderRefusal(text, { isClean: true });
  };
}

export function launchDeliveryFailure(entry, { now = Date.now(), graceMs = 30_000 } = {}) {
  const state = entry?._launchDelivery;
  if (!state || state.delivered !== false || state.acknowledged !== false
      || state.inputAccepting !== true || !Number.isFinite(state.startedAt)
      || now - state.startedAt < graceMs) return null;
  return { failureClass: 'startup_failure', message: 'Launch failed: input accepting, initial prompt never delivered, no harness acknowledgement.' };
}

export function providerFailureTerminalReason(existing = {}, failure) {
  if (resolveFallbackPolicy({ terminal_reason: existing }, { failureReason: failure.failureClass }).preservedWork
      || ['SHIPPED', 'COMPLETED', 'PARTIAL', 'CANCELLED', 'SUPERSEDED'].includes(existing.state)) return existing;
  return { ...existing, state: 'FAILED', failureClass: failure.failureClass, headline: failure.message,
    evidence: { ...existing.evidence, providerFailure: { failureClass: failure.failureClass, credential: failure.credential || null } } };
}
