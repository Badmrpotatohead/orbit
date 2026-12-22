export const NEEDS_INPUT_SENTINEL_RE = /\{"orbit"\s*:\s*"needs_input"\s*,\s*"question"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/;

const PLACEHOLDER_QUESTIONS = new Set([
  'your question here',
  'question here',
]);

export function normalizeNeedsInputQuestion(question) {
  return String(question || '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.?!:;,\s]+$/g, '')
    .trim();
}

export function isIgnoredNeedsInputQuestion(question) {
  const normalized = normalizeNeedsInputQuestion(question);
  return !normalized || PLACEHOLDER_QUESTIONS.has(normalized);
}

export function decodeNeedsInputQuestion(rawQuestion) {
  try {
    return JSON.parse(`"${rawQuestion || ''}"`);
  } catch {
    return String(rawQuestion || '')
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\\\/g, '\\');
  }
}

export function findStandaloneNeedsInputSentinel(text) {
  const source = String(text || '');
  if (!source) return null;
  const lines = source.split(/\r?\n/);
  let offset = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const match = trimmed.match(NEEDS_INPUT_SENTINEL_RE);
    if (match && match[0] === trimmed) {
      const lineStart = source.indexOf(line, offset);
      const leading = line.match(/^\s*/)?.[0]?.length || 0;
      return {
        match,
        raw: match[0],
        question: decodeNeedsInputQuestion(match[1]).trim(),
        index: (lineStart >= 0 ? lineStart : offset) + leading,
      };
    }
    offset += line.length + 1;
  }
  return null;
}

// A live stream can contain tool/file output that happens to include the
// sentinel-shaped JSON. Only treat the sentinel as an input transition when it
// is the final non-empty line, which is the agent's idle-at-prompt signal.
export function findIdleNeedsInputSentinel(text) {
  const source = String(text || '');
  const finalLine = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1);
  return finalLine ? findStandaloneNeedsInputSentinel(finalLine) : null;
}

export function finalNonEmptyLine(text) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

export function isDirectQuestionLine(line) {
  const clean = String(line || '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .trim();
  if (!clean || clean.length > 500) return false;
  return /\?\s*(?:["')\]]+)?\s*$/.test(clean);
}

/**
 * #2904 — A live interactive PTY session genuinely awaiting user input (a real,
 * still-alive PID parked at its input prompt) must be exempt from every
 * age/silence-based monitor: the inactivity / max-runtime kill, the stuck-session
 * kill, the silent-stuck Apollo alert, and the heartbeat-stale flag. Phase 2
 * (#2895) keeps such a session alive as awaiting_input; this predicate is the
 * shared guard those monitors use so they never overwrite it as a runaway,
 * however long the user takes to answer.
 *
 * The live-PID guard is deliberate and load-bearing: once the PID is dead the
 * session is NO LONGER exempt and falls through to the dead-process floor, which
 * reaps it terminally (flag cleared, notification dismissed, row marked failed).
 * No immortal exemption; no notification left pointing at a dead session.
 *
 * isAliveFn is injected (server.js passes its isProcessAlive closure) so this
 * stays a pure, side-effect-free, unit-testable function.
 *
 * @param {object} entry activeCodeProcesses entry
 * @param {(pid:number)=>boolean} isAliveFn OS-level liveness probe
 * @returns {boolean} true → the monitor must skip (exempt) this entry
 */
export function isLiveAwaitingInput(entry, isAliveFn) {
  return !!(
    entry &&
    entry._ptyMode &&
    entry._awaitingInput &&
    entry.pid &&
    typeof isAliveFn === 'function' &&
    isAliveFn(entry.pid)
  );
}
