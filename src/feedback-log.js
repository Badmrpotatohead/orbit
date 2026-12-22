import { promises as fsp } from 'node:fs';
import { orbitLog } from './paths.js';
import { redactGitCredentials } from './redact.js';

export const FEEDBACK_LOG_MAX_LINES = 500;

const SECRET_PREFIX_PATTERNS = [
  /\bAIzaSy[A-Za-z0-9_-]{8,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bghp_[A-Za-z0-9_]{12,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[A-Z0-9]{12,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bnpm_[A-Za-z0-9_-]{12,}/g,
  /\bglpat-[A-Za-z0-9_-]{12,}/g,
  /\bSG\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:rk|sk|pk)_live_[A-Za-z0-9]{12,}/g,
  /\bwhsec_[A-Za-z0-9]{12,}/g,
  /\bya29\.[A-Za-z0-9_-]{12,}/g,
];

const SECRET_KEY_NAME_PATTERN = /\b[A-Z0-9_-]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL|CREDENTIALS|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|CLIENT[_-]?SECRET|AUTH[_-]?TOKEN|BEARER)[A-Z0-9_-]*\b/i;

export function redactOrbitLogLine(line) {
  let redacted = redactGitCredentials(String(line ?? ''));

  for (const pattern of SECRET_PREFIX_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED_SECRET]');
  }

  // Redaction labels describe what was removed; they are not raw key names.
  // Searching inside [REDACTED_SECRET] or [REDACTED:bearer-token] caused a
  // second pass to truncate/corrupt the marker itself.
  const keyScanText = redacted.replace(/\[REDACTED(?:_SECRET|:[^\]]+)?\]/g, match => ' '.repeat(match.length));
  const keyMatch = SECRET_KEY_NAME_PATTERN.exec(keyScanText);
  if (!keyMatch) return redacted;

  const keepUntil = keyMatch.index + keyMatch[0].length;
  return `${redacted.slice(0, keepUntil)} [REDACTED]`;
}

export function redactOrbitLogText(text) {
  return String(text ?? '').split(/\r?\n/).map(redactOrbitLogLine).join('\n');
}

export async function readRecentOrbitLogAttachment({ maxLines = FEEDBACK_LOG_MAX_LINES, logPath = orbitLog } = {}) {
  let raw;
  try {
    raw = await fsp.readFile(logPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, found: false, lineCount: 0, content: '' };
    throw err;
  }

  const lines = raw.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const recentLines = lines.slice(-maxLines);
  return {
    ok: true,
    found: true,
    lineCount: recentLines.length,
    content: recentLines.map(redactOrbitLogLine).join('\n') + (recentLines.length ? '\n' : ''),
  };
}
