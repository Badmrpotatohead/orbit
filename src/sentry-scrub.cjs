const SENSITIVE_VALUE_RE = /\b(?:sk|re|tok|xox[abpr]|gh[pousr]|glpat|AIza|ya29|SG)[_A-Za-z0-9-]*[A-Za-z0-9_-]{8,}/g;
const SENSITIVE_PAIR_RE = /\b(api[_-]?key|token|secret|password|authorization|vault[_-]?key)\b\s*[:=]\s*["']?[^"',\s}]+/gi;
const PROMPT_CONTENT_KEYS = new Set([
  'prompt',
  'promptContent',
  'content',
  '_promptContent',
  'completionNotes',
  'stdout',
  'stderr',
  'recentLog',
]);

function shouldDropKey(key) {
  return PROMPT_CONTENT_KEYS.has(String(key || ''));
}

// Home-directory segments carry the OS account name (%USERPROFILE%\...,
// /Users/<name>/..., /home/<name>/...). Stack traces and breadcrumbs include
// them constantly, so the user's name is replaced and the rest of the path
// is kept for debugging.
const HOME_PATH_RE = /([A-Za-z]:[\\/]+Users[\\/]+|(?:^|[\s"'(=:])\/(?:Users|home)\/)([^\\/\s"')]+)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function scrubString(value) {
  return String(value)
    .replace(SENSITIVE_PAIR_RE, (_match, key) => `${key}=<redacted>`)
    .replace(SENSITIVE_VALUE_RE, '<redacted>')
    .replace(HOME_PATH_RE, (_match, prefix) => `${prefix}<user>`)
    .replace(EMAIL_RE, '<email>');
}

function scrubEventData(value, seen = new WeakSet(), key = '') {
  if (typeof value === 'string') {
    return shouldDropKey(key) ? '<redacted>' : scrubString(value);
  }
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubEventData(item, seen));
  }

  const out = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    out[childKey] = shouldDropKey(childKey)
      ? '<redacted>'
      : scrubEventData(childValue, seen, childKey);
  }
  return out;
}

function orbitSentryBeforeSend(event) {
  return scrubEventData(event);
}

function sanitizeOrbitSentryConfig(config) {
  const enabled = config?.enabled === true;
  return {
    dsn: typeof config?.dsn === 'string' ? config.dsn : '',
    environment: typeof config?.environment === 'string' ? config.environment : 'development',
    release: typeof config?.release === 'string' ? config.release : 'orbit@unknown',
    enabled,
  };
}

module.exports = {
  orbitSentryBeforeSend,
  sanitizeOrbitSentryConfig,
  scrubEventData,
  scrubString,
};
