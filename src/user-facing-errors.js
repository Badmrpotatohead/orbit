import { getGitPreflightRepairGuidance } from './git-preflight.js';
import { log } from './logger.js';

const DEFAULT_PROMPT_ID = 'unknown';
const MAX_RECENT_OPERATOR_ERRORS = 100;
const recentOperatorErrors = new Map();

function referenceId(promptId) {
  const id = promptId === null || promptId === undefined || String(promptId).trim() === ''
    ? DEFAULT_PROMPT_ID
    : String(promptId).trim();
  return id;
}

function fallbackMessage(promptId) {
  return `Something went wrong starting this prompt (ID: ${referenceId(promptId)}). Hit Retry. If the issue persists, contact support with this reference ID.`;
}

function extractErrorText(err) {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message || err.stack || '';
  return '';
}

function readErrorProperty(err, property) {
  if (!err || (typeof err !== 'object' && typeof err !== 'function')) return '';
  try {
    const value = err[property];
    return value === null || value === undefined ? '' : String(value);
  } catch {
    return '';
  }
}

function extractErrorDiagnostics(err) {
  const details = {};
  if (typeof err === 'string') {
    details.message = err;
    return details;
  }

  const message = readErrorProperty(err, 'message');
  const name = readErrorProperty(err, 'name');
  const stack = readErrorProperty(err, 'stack');
  if (message) details.message = message;
  if (name) details.name = name;
  if (stack) details.stack = stack;
  if (!Object.keys(details).length && err !== null && err !== undefined) {
    details.message = String(err);
  }
  return details;
}

function extractErrorContext(err) {
  const context = {};
  for (const [output, properties] of Object.entries({
    channel: ['channel', 'ipcChannel'],
    handler: ['handler', 'ipcHandler'],
  })) {
    for (const property of properties) {
      const value = readErrorProperty(err, property);
      if (value) {
        context[output] = value;
        break;
      }
    }
  }
  return context;
}

function logCollapsedError(err, promptId) {
  try {
    const timestamp = new Date().toISOString();
    const entry = {
      timestamp,
      referenceId: referenceId(promptId),
      ...extractErrorContext(err),
      error: extractErrorDiagnostics(err),
    };
    log(`[user-facing-error] ${JSON.stringify(entry)}`);
    recordOperatorError(entry);
  } catch {
    // Diagnostics must never change the user-facing error path.
  }
}

function sanitizeOperatorDiagnostic(value) {
  return String(value == null ? '' : value)
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\0/g, '')
    .replace(/\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|credential|password|passphrase)\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:gh[opsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[redacted token]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted token]')
    .replace(/([?&](?:token|key|secret|password|signature)=)[^&#\s]+/gi, '$1[redacted]')
    .replace(/\bvault:\/\/[^\s"'<>]+/gi, '[vault reference]')
    .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, '[path]')
    .replace(/(^|[\s(])(?:\/[\w.@+-]+){2,}/g, '$1[path]')
    .replace(/(?:^|\s)~[\\/][^\s"'<>]+/g, match => `${match.startsWith(' ') ? ' ' : ''}[path]`)
    .slice(0, 12_000)
    .trim();
}

function recordOperatorError(entry) {
  const reference = String(entry.referenceId || DEFAULT_PROMPT_ID);
  const cause = sanitizeOperatorDiagnostic(entry.error?.message || '');
  const stack = sanitizeOperatorDiagnostic(entry.error?.stack || '');
  const key = `${reference}|${cause || stack || 'unknown'}`;
  const existing = recentOperatorErrors.get(key);
  recentOperatorErrors.delete(key);
  recentOperatorErrors.set(key, {
    referenceId: reference,
    message: fallbackMessage(reference),
    cause: cause || null,
    stack: stack || null,
    channel: sanitizeOperatorDiagnostic(entry.channel || '') || null,
    handler: sanitizeOperatorDiagnostic(entry.handler || '') || null,
    timestamp: entry.timestamp,
    occurrenceCount: (existing?.occurrenceCount || 0) + 1,
  });
  while (recentOperatorErrors.size > MAX_RECENT_OPERATOR_ERRORS) {
    recentOperatorErrors.delete(recentOperatorErrors.keys().next().value);
  }
}

// Read-only, already-redacted projection for the dashboard notification feed.
// Raw diagnostics remain confined to orbit.log.
export function getUserFacingErrorNotifications() {
  return [...recentOperatorErrors.values()].reverse().map(entry => ({ ...entry }));
}

function containsFilePath(text) {
  return /[A-Za-z]:[\\/][^\s"'<>]+/.test(text)
    || /(?:^|\s)(?:\/[\w.-]+){2,}/.test(text)
    || /(?:^|\s)\.{1,2}[\\/][^\s"'<>]+/.test(text)
    || /(?:^|\s)[\w.-]+(?:[\\/][\w .()[\]-]+){2,}/.test(text);
}

function containsStackTrace(text) {
  return /\bat\s+(?:async\s+)?[\w.$<>]+(?:\s+\(|\s+file:\/\/|\s+[A-Za-z]:[\\/])/.test(text)
    || /\n\s*at\s+/.test(text)
    || /\b(?:Error|TypeError|ReferenceError|SyntaxError):\s+/.test(text);
}

function stripTechnicalDetails(text) {
  return String(text)
    .split(/\r?\n/)
    .filter(line => !containsStackTrace(line))
    .map(line => line
      .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, '[path]')
      .replace(/(?:^|\s)(?:\/[\w.-]+){2,}/g, ' [path]')
      .replace(/(?:^|\s)\.{1,2}[\\/][^\s"'<>]+/g, ' [path]')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

export function toUserFacingError(err, promptId) {
  const raw = extractErrorText(err);
  if (!raw || typeof raw !== 'string') {
    logCollapsedError(err, promptId);
    return fallbackMessage(promptId);
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    logCollapsedError(err, promptId);
    return fallbackMessage(promptId);
  }
  if (containsStackTrace(trimmed) || containsFilePath(trimmed)) {
    logCollapsedError(err, promptId);
    return fallbackMessage(promptId);
  }

  const stripped = stripTechnicalDetails(trimmed);
  if (!stripped || containsFilePath(stripped) || containsStackTrace(stripped)) {
    logCollapsedError(err, promptId);
    return fallbackMessage(promptId);
  }

  if (/\bHit Retry\b/i.test(stripped) && /\bID:\s*[^)]+\)/i.test(stripped)) {
    return stripped;
  }

  logCollapsedError(err, promptId);
  return fallbackMessage(promptId);
}

export function getUserFacingGitPreflightMessage(result) {
  const guidance = getGitPreflightRepairGuidance(result);
  const details = Array.isArray(result?.details) ? result.details.join(' ') : '';
  const diagnostics = result?.diagnostics || {};
  const writeError = diagnostics.tempWriteError || {};
  const writeErrorCode = String(writeError.code || '').toUpperCase();
  const writeErrorText = `${writeErrorCode} ${writeError.message || ''} ${details}`.toLowerCase();

  if (diagnostics.indexLockExists || details.includes('index.lock already exists') || guidance.includes('index.lock')) {
    return 'Another process was writing to git. The lock has cleared — hit Retry and it should work.';
  }

  if (
    writeErrorCode === 'EPERM'
    || writeErrorCode === 'EACCES'
    || writeErrorText.includes('permission')
    || writeErrorText.includes('access is denied')
    || guidance.includes('create files in .git')
  ) {
    return "Orbit couldn't access the project folder. Ensure no other application has the folder locked, then hit Retry.";
  }

  return 'Orbit encountered a temporary git issue. Hit Retry to attempt the operation again.';
}
