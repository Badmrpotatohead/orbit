import { redactFeedbackText } from './feedback-report.js';

const DIAGNOSTIC_TEXT_MAX_CHARS = 16_384;

function bounded(value, maxChars = DIAGNOSTIC_TEXT_MAX_CHARS) {
  return redactFeedbackText(String(value ?? '')).trim().slice(-maxChars);
}

export function deriveStartupFailureIdentity({ reason = '', output = '' } = {}) {
  const evidence = `${reason}\n${output}`;
  const codeMatch = evidence.match(/Error\s*\[([A-Z][A-Z0-9_]+)\]/);
  const classMatch = evidence.match(/\b([A-Z][A-Za-z]+Error)\b/);
  const moduleMatch = evidence.match(/Cannot find (?:package|module)\s+['"]([^'"]+)['"]/i)
    || evidence.match(/module\s+['"]([^'"]+)['"]\s+(?:was not found|could not be resolved)/i);
  const importerMatch = evidence.match(/imported from\s+([^\r\n]+)/i);

  return {
    errorClass: bounded(codeMatch?.[1] || classMatch?.[1] || '', 160) || null,
    offendingModule: bounded(moduleMatch?.[1] || '', 512) || null,
    importer: bounded(importerMatch?.[1] || '', 1_024) || null,
  };
}

export function createStartupFailurePayload(details = {}, fallbackMessage = 'The Orbit server failed to start.') {
  const derived = deriveStartupFailureIdentity(details);
  const identity = {
    ...derived,
    errorClass: bounded(details.errorClass, 160) || derived.errorClass,
    offendingModule: bounded(details.offendingModule, 512) || derived.offendingModule,
    importer: bounded(details.importer, 1_024) || derived.importer,
  };
  const cause = bounded(details.cause, 240) || 'Server process stopped unexpectedly';
  const reason = bounded(details.reason || details.startupError, 2_048)
    .split(/\r?\n(?:Captured child output|\[stderr\])/i)[0]
    .trim() || bounded(fallbackMessage, 2_048);
  const output = bounded(details.output, 4_096);
  const stderr = output
    .split(/\r?\n/)
    .filter(line => /^\[stderr\]/i.test(line) || /(?:Error|Cannot find|exited|fatal)/i.test(line))
    .slice(-8)
    .join('\n');

  return {
    title: 'Startup failed',
    message: reason || fallbackMessage,
    cause,
    errorClass: identity.errorClass || cause,
    offendingModule: identity.offendingModule,
    importer: identity.importer,
    exitCode: details.code ?? null,
    signal: details.signal ?? null,
    stderrPreview: stderr || output || null,
  };
}

export function formatStartupDiagnostics(details = {}) {
  const payload = createStartupFailurePayload(details);
  const exitRecord = {
    version: details.version ?? null,
    generation: details.generation ?? null,
    diedAt: details.diedAt ?? null,
    cause: payload.cause,
    errorClass: payload.errorClass,
    offendingModule: payload.offendingModule,
    importer: payload.importer,
    code: payload.exitCode,
    signal: payload.signal,
    reason: bounded(details.reason || details.startupError, 2_048) || null,
    supervisorFailure: bounded(details.supervisorFailure, 2_048) || null,
  };
  const output = bounded(details.output, 8_192);
  return bounded([
    'Orbit startup diagnostics',
    `Failure: ${payload.errorClass}${payload.offendingModule ? ` — ${payload.offendingModule}` : ''}`,
    `Exit: code=${payload.exitCode ?? 'null'} signal=${payload.signal ?? 'null'}`,
    '',
    'Exit record:',
    JSON.stringify(exitRecord, null, 2),
    '',
    'Captured child output (bounded, redacted):',
    output || '(none captured)',
  ].join('\n'));
}

export const STARTUP_DIAGNOSTIC_TEXT_MAX_CHARS = DIAGNOSTIC_TEXT_MAX_CHARS;
