// ============================================================
// Orbit — Secret redaction (Sprint 4.1)
// ============================================================
// Replaces sensitive patterns in arbitrary text with labeled
// `[REDACTED:label]` markers before the text reaches an output
// sink (log file, completion log, MCP response, stdout).
//
// The hex-secret pattern (/\b[0-9a-f]{32,}\b/gi) is INTENTIONALLY
// OMITTED — it produced false positives on git commit hashes,
// file hashes, and bare UUIDs, which are useful debugging signal
// in COMPLETION_LOG entries. If a session-token leak is observed,
// add a more targeted pattern in a follow-up.

const GITHUB_TOKEN_RE = /\b(?:gh[opusr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const HTTPS_USERINFO_RE = /\b(https:\/\/)[^\s/@]+@(?=[^\s/]+)/gi;

const PATTERNS = [
  { re: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,        label: 'bearer-token' },
  { re: GITHUB_TOKEN_RE,                              label: 'github-token' },
  { re: /sk-[A-Za-z0-9_\-]{20,}/g,                  label: 'sk-key' },
  { re: /eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+(?:\.[A-Za-z0-9\-_.+/=]*)?/g, label: 'jwt' },
  { re: /(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Z]:\\Users\\[^\\/\s]+|~)[/\\]\.orbit[/\\][^\s"'\x60]*/gi, label: 'orbit-path' },
];

/**
 * Scrub credentials that can appear in Git argv, errors, and remote URLs.
 * URL structure is retained for diagnostics, but the complete userinfo segment
 * is replaced so usernames, passwords, and tokens cannot reach a sink.
 */
export function redactGitCredentials(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(GITHUB_TOKEN_RE, '[REDACTED:github-token]')
    .replace(HTTPS_USERINFO_RE, '$1***@');
}

export function containsGitCredentials(text) {
  if (typeof text !== 'string') return false;
  GITHUB_TOKEN_RE.lastIndex = 0;
  HTTPS_USERINFO_RE.lastIndex = 0;
  if (GITHUB_TOKEN_RE.test(text)) {
    GITHUB_TOKEN_RE.lastIndex = 0;
    HTTPS_USERINFO_RE.lastIndex = 0;
    return true;
  }
  let urlMatch;
  let found = false;
  while ((urlMatch = HTTPS_USERINFO_RE.exec(text)) !== null) {
    const userinfo = urlMatch[0].slice('https://'.length, -1);
    if (userinfo !== '***') { found = true; break; }
  }
  GITHUB_TOKEN_RE.lastIndex = 0;
  HTTPS_USERINFO_RE.lastIndex = 0;
  return found;
}

export function redact(text) {
  if (typeof text !== 'string') return text;
  let out = redactGitCredentials(text);
  for (const { re, label } of PATTERNS) {
    try {
      out = out.replace(re, `[REDACTED:${label}]`);
      re.lastIndex = 0;
    } catch {
      // Redaction must never crash an output sink. These patterns are static,
      // so a failure is non-actionable here and must not recurse into logger.js.
      re.lastIndex = 0;
    }
  }
  return out;
}
