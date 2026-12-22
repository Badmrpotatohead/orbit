import { redact } from './redact.js';
import { redactOrbitLogText, FEEDBACK_LOG_MAX_LINES } from './feedback-log.js';
import { redactVaultSecrets } from './vault-redaction.js';

const USER_HOME_PATH_RE = /(?:\/Users\/[^/\r\n]+|\/home\/[^/\r\n]+|[A-Za-z]:[\\/]Users[\\/][^\\/\r\n]+)/gi;
// #8670 — a drive letter starts a path only when it stands alone (not the last
// letter of a word) and its backslash begins a real segment, not an escape such
// as \n or \t: escaped text like `YOU HOLD:\nTone` in benchmark verification
// output was redacted as "[REDACTED:absolute-path]/n" (benchmark job #133).
// `C:\nodejs\...` is still a path: an escape letter followed by more name
// characters is a segment. `C:/dir/file` (forward slashes) is a path too.
const ABSOLUTE_PATH_RE = /(?:(?<![A-Za-z0-9_])[A-Za-z]:(?:\\(?![ntr0](?:[^A-Za-z0-9._-]|$))|\/(?=[A-Za-z0-9._-]))[^\s"'`<>]+|(?<![:/\w])\/[^\s"'`<>]+)/g;

function summarizeAbsolutePath(value) {
  const normalized = String(value).replace(/\\/g, '/');
  const appRelative = normalized.match(/(?:^|\/)(app\.asar(?:\.unpacked)?\/.*)$/i)
    || normalized.match(/(?:^|\/)(Orbit\/.*)$/i);
  const suffix = appRelative?.[1] || normalized.split('/').filter(Boolean).at(-1) || 'path';
  return `[REDACTED:absolute-path]/${suffix}`;
}

export function redactFeedbackText(value) {
  const text = String(value ?? '');
  if (!text) return '';
  const protectedHomePaths = [];
  let safe = redactOrbitLogText(redact(redactVaultSecrets(text)))
    .replace(USER_HOME_PATH_RE, '[REDACTED:user-home]');
  // Preserve the basename and app-relative suffix after removing the identity-
  // bearing home prefix. Protect these replacements from the generic absolute-
  // path pass so file:/// URLs do not collapse their own diagnostic value.
  safe = safe.replace(/(?:file:\/{2,3})?\[REDACTED:user-home\](?:[\\/][^\s"'`<>]*)?/gi, (match) => {
    const marker = `__ORBIT_REDACTED_HOME_${protectedHomePaths.length}__`;
    protectedHomePaths.push(match);
    return marker;
  });
  safe = safe.replace(ABSOLUTE_PATH_RE, summarizeAbsolutePath);
  return safe.replace(/__ORBIT_REDACTED_HOME_(\d+)__/g, (_match, index) => protectedHomePaths[Number(index)] || '[REDACTED:user-home]');
}

export function prepareFeedbackLogSelection(includeRecentLog) {
  if (includeRecentLog === true) return true;
  if (!includeRecentLog || typeof includeRecentLog !== 'object') return false;
  const content = String(includeRecentLog.content ?? '');
  if (!content) return false;
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const recentLines = lines.slice(-FEEDBACK_LOG_MAX_LINES);
  return {
    source: includeRecentLog.source === 'crash-report' ? 'crash-report' : 'provided',
    content: redactFeedbackText(recentLines.join('\n')) + (recentLines.length ? '\n' : ''),
    lineCount: recentLines.length,
  };
}

export function prepareFeedbackDraft({ title, description, includeRecentLog } = {}) {
  return {
    title: redactFeedbackText(title).trim(),
    description: redactFeedbackText(description).trim(),
    includeRecentLog: prepareFeedbackLogSelection(includeRecentLog),
  };
}
