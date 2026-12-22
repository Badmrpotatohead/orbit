// src/process-command-sanitizer.js
// Sanitized command lines for process-lifetime logging — Prompt #7144
//
// A Windows command line is fully readable by anyone who can enumerate
// processes, and Orbit's agent runners routinely carry API keys, bearer
// tokens, database URLs and pre-signed URLs in argv. Every process-lifetime
// log line (job assignment, run-end close, unowned-process detection) goes
// through this module.
//
// The contract is deliberately one-directional: this module either returns a
// sanitized line, or it withholds the line entirely. There is no path that
// returns the raw input. A caller that cannot get `ok: true` logs the withheld
// marker and the reason, never the original.

export const REDACTED = '[REDACTED]';
export const WITHHELD = '[COMMAND LINE WITHHELD]';

export const SANITIZER_WITHHELD_REASONS = Object.freeze({
  UNSANITIZABLE_RESIDUE: 'unsanitizable-residue',
  SANITIZER_ERROR: 'sanitizer-error',
});

// Argument NAMES whose value is secret-bearing regardless of what the value
// looks like. Matched against the flag name only, never the value.
const SECRET_ARG_NAME_RE = new RegExp([
  'api[-_]?key',
  'access[-_]?key',
  'secret[-_]?access[-_]?key',
  'auth[-_]?token',
  'access[-_]?token',
  'refresh[-_]?token',
  'id[-_]?token',
  'session[-_]?token',
  'bearer',
  '(^|[-_])token($|[-_])',
  '(^|[-_])secret($|[-_])',
  '(^|[-_])password($|[-_])',
  '(^|[-_])passwd($|[-_])',
  '(^|[-_])pwd($|[-_])',
  'credential',
  'private[-_]?key',
  'signing[-_]?key',
  'license[-_]?key',
  'connection[-_]?string',
  'database[-_]?url',
  'signature',
].join('|'), 'i');

// Value SHAPES that are secret regardless of which flag carried them. Ordered
// most specific first; each is applied to the whole line after flag handling.
const SECRET_VALUE_PATTERNS = Object.freeze([
  // Provider keys
  /sk-ant-[A-Za-z0-9_-]{16,}/g,
  /sk-proj-[A-Za-z0-9_-]{16,}/g,
  /sk-[A-Za-z0-9]{32,}/g,
  /xai-[A-Za-z0-9]{24,}/g,
  /gsk_[A-Za-z0-9]{24,}/g,
  // GitHub
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  // Cloud
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bASIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  // Slack / Stripe / Resend
  /xox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bre_[A-Za-z0-9_]{16,}/g,
  // JSON Web Tokens
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  // Authorization headers passed as argv
  /(?<=[Bb]earer\s)[A-Za-z0-9._~+/=-]{12,}/g,
]);

// URL forms that carry credentials in-band.
const URL_USERINFO_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s:@"']+):([^/\s@"']+)@/g;
const URL_SECRET_QUERY_RE = /([?&][A-Za-z0-9_-]*(?:sig|signature|token|key|secret|password|credential)[A-Za-z0-9_-]*=)([^&\s"']+)/gi;

// A residue scan runs on the sanitized output. Anything still matching here
// means the line could not be proven clean, so it is withheld rather than
// logged partially redacted.
const RESIDUE_PATTERNS = Object.freeze([
  /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/, // jwt-shaped
  /:\/\/[^/\s:@"']+:[^/\s@"']+@/,                                    // surviving userinfo
]);

function stripQuotes(value) {
  const text = String(value);
  if (text.length >= 2 && ((text[0] === '"' && text.at(-1) === '"') || (text[0] === "'" && text.at(-1) === "'"))) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * Split a Windows-style command line into tokens, preserving quoted spans as
 * single tokens. Good enough for redaction: it never needs to reconstruct an
 * executable argv, only to find flag/value pairs.
 */
export function tokenizeCommandLine(line) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (const char of String(line)) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) { tokens.push(current); current = ''; started = false; }
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

export function isSecretArgumentName(name) {
  return SECRET_ARG_NAME_RE.test(String(name || ''));
}

function redactValueShapes(text) {
  let out = String(text);
  let hits = 0;
  out = out.replace(URL_USERINFO_RE, (_match, scheme, user) => { hits += 1; return `${scheme}${user}:${REDACTED}@`; });
  out = out.replace(URL_SECRET_QUERY_RE, (_match, prefix) => { hits += 1; return `${prefix}${REDACTED}`; });
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, () => { hits += 1; return REDACTED; });
  }
  return { text: out, hits };
}

/**
 * Produce a loggable command line, or refuse.
 *
 * @returns {{ok:true, sanitized:string, redactions:number, truncated:boolean}
 *          |{ok:false, withheld:true, sanitized:string, reason:string}}
 */
export function sanitizeCommandLine(raw, { maxLength = 2048 } = {}) {
  try {
    if (raw === null || raw === undefined) return { ok: true, sanitized: '', redactions: 0, truncated: false };
    const line = String(raw);
    if (!line.trim()) return { ok: true, sanitized: '', redactions: 0, truncated: false };

    const tokens = tokenizeCommandLine(line);
    const rebuilt = [];
    let redactions = 0;

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      const bare = stripQuotes(token);
      const inlineSplit = bare.indexOf('=');

      // --flag=value / KEY=value
      if (inlineSplit > 0 && isSecretArgumentName(bare.slice(0, inlineSplit))) {
        rebuilt.push(`${bare.slice(0, inlineSplit)}=${REDACTED}`);
        redactions += 1;
        continue;
      }

      // --flag <value>
      if (/^-{1,2}[A-Za-z0-9]/.test(bare) && isSecretArgumentName(bare.replace(/^-+/, ''))) {
        rebuilt.push(token);
        const next = tokens[index + 1];
        if (next !== undefined && !/^-{1,2}[A-Za-z]/.test(stripQuotes(next))) {
          rebuilt.push(REDACTED);
          redactions += 1;
          index += 1;
        }
        continue;
      }

      rebuilt.push(token);
    }

    const shaped = redactValueShapes(rebuilt.join(' '));
    redactions += shaped.hits;
    let sanitized = shaped.text;

    // The residue scan must not re-detect our own markers: a redacted
    // `scheme://user:[REDACTED]@host` still matches the userinfo shape. Scan a
    // copy with every marker removed, so only genuinely unhandled secret
    // material can withhold the line.
    const residueSubject = sanitized.split(REDACTED).join('');
    for (const residue of RESIDUE_PATTERNS) {
      if (residue.test(residueSubject)) {
        return {
          ok: false,
          withheld: true,
          sanitized: WITHHELD,
          reason: SANITIZER_WITHHELD_REASONS.UNSANITIZABLE_RESIDUE,
        };
      }
    }

    let truncated = false;
    if (sanitized.length > maxLength) {
      sanitized = `${sanitized.slice(0, maxLength)}…[truncated]`;
      truncated = true;
    }
    return { ok: true, sanitized, redactions, truncated };
  } catch (error) {
    return {
      ok: false,
      withheld: true,
      sanitized: WITHHELD,
      reason: `${SANITIZER_WITHHELD_REASONS.SANITIZER_ERROR}:${String(error?.message || error).slice(0, 120)}`,
    };
  }
}

/**
 * The single helper every process-lifetime log line uses. Always safe to
 * interpolate: a refusal renders as the withheld marker plus its reason.
 */
export function commandLineForLog(raw, options = {}) {
  const result = sanitizeCommandLine(raw, options);
  if (result.ok) return result.sanitized;
  return `${result.sanitized} reason=${result.reason}`;
}
