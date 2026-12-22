import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const PROMPT_AMENDMENT_START = '--- ORBIT PROMPT AMENDMENT ---';
export const PROMPT_AMENDMENT_END = '--- END ORBIT PROMPT AMENDMENT ---';

export const PTY_PASTE_ECHO_TIMEOUT_MS = 15_000;
// This only rechecks session ownership while waiting; it never authorizes a
// submit. Before Enter, non-Windows still requires the exact paste echo.
// After Enter, the same poll is how long a still-holding composer must keep
// holding before that observation counts as "not submitted".
export const PTY_PASTE_LIVENESS_POLL_MS = 100;

// OpenCode collapses a long paste to "[Pasted ~N lines]"; Codex 0.165.0 to
// "[Pasted Content N chars]" (Book q1549, Orbit q13160). Both mean the composer
// is still holding the paste.
const PASTE_PLACEHOLDER_RE = /\[Pasted\s+(?:~?\d+\s+lines?|Content\b[^\]\r\n]*)\]/i;
const ACKNOWLEDGING_INPUT_STATES = new Set(['working', 'streaming', 'responding', 'turn', 'busy', 'thinking']);

const TERMINAL_ESCAPE_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])/g;
const TERMINAL_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function normalizeTerminalEcho(value) {
  return String(value ?? '')
    .replace(TERMINAL_ESCAPE_RE, '')
    .replace(TERMINAL_CONTROL_RE, '')
    .replace(/\r\n?/g, '\n');
}

/**
 * Tracks an exact, normalized terminal echo of one bracketed paste. Output
 * sequencing is deliberately not evidence: a spinner repaint can advance it
 * before the terminal has accepted any input.
 */
export function createPtyPasteEchoObserver(text) {
  const expected = normalizeTerminalEcho(sanitizePromptAmendment(text));
  if (!expected) throw new Error('Paste echo cannot be observed for an empty amendment.');
  const decoder = new StringDecoder('utf8');
  const maxTailLength = expected.length + 4096;
  const waiters = new Set();
  let tail = '';
  let observed = false;

  const wake = () => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };

  return Object.freeze({
    observe(output) {
      if (observed || output == null) return observed;
      const source = Buffer.isBuffer(output) ? decoder.write(output) : String(output);
      if (!source) return false;
      tail = `${tail}${normalizeTerminalEcho(source)}`.slice(-maxTailLength);
      observed = tail.includes(expected);
      wake();
      return observed;
    },
    hasObservedPaste() { return observed; },
    waitForOutput() {
      if (observed) return Promise.resolve();
      return new Promise(resolve => waiters.add(resolve));
    },
  });
}

export function registerPtyPasteEchoObserver(entry, observer) {
  if (!entry || !observer) return () => {};
  entry._orbitPtyPasteEchoObservers ??= new Set();
  entry._orbitPtyPasteEchoObservers.add(observer);
  return () => entry._orbitPtyPasteEchoObservers?.delete(observer);
}

export function observePtyPasteEcho(entry, output) {
  for (const observer of entry?._orbitPtyPasteEchoObservers || []) {
    try { observer.observe(output); } catch { /* one receipt observer must not disrupt terminal output */ }
  }
}

export async function waitForPtyPasteEcho({
  isSessionLive = () => true,
  hasObservedPaste = () => false,
  waitForOutput = () => new Promise(() => {}),
  timeoutMs = PTY_PASTE_ECHO_TIMEOUT_MS,
} = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  while (!hasObservedPaste()) {
    if (!isSessionLive()) throw new Error('The live agent session exited before the submit key was written.');
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error('The terminal did not echo the complete pasted message; Enter was not written to avoid an uncertain or duplicate submission.');
    }
    // Wake for output, the overall deadline, or a liveness recheck. The short
    // poll makes an exited/replaced session actionable without turning elapsed
    // time into evidence that the paste was accepted.
    let livenessTimer = null;
    try {
      await Promise.race([
        Promise.resolve().then(waitForOutput),
        new Promise(resolve => { livenessTimer = setTimeout(resolve, Math.min(remainingMs, PTY_PASTE_LIVENESS_POLL_MS)); }),
      ]);
    } finally {
      if (livenessTimer) clearTimeout(livenessTimer);
    }
  }
}

export function sanitizePromptAmendment(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replaceAll(PROMPT_AMENDMENT_START, '[amendment delimiter removed]')
    .replaceAll(PROMPT_AMENDMENT_END, '[amendment delimiter removed]')
    .trim();
}

export function formatPromptAmendment({ text, actor, timestamp, queueRowId }) {
  const cleanText = sanitizePromptAmendment(text);
  if (!cleanText) throw new Error('Amendment is empty after control characters are removed.');
  const cleanActor = sanitizePromptAmendment(actor).replace(/\n+/g, ' ').trim() || 'unknown operator';
  const at = new Date(timestamp || Date.now()).toISOString();
  return [
    PROMPT_AMENDMENT_START,
    `Timestamp: ${at}`,
    `Sent by: ${cleanActor}`,
    `Queue row: q${Number(queueRowId)}`,
    '',
    cleanText,
    PROMPT_AMENDMENT_END,
  ].join('\n');
}

export function extractPromptAmendments(promptContent) {
  const source = String(promptContent || '');
  const escapedStart = PROMPT_AMENDMENT_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = PROMPT_AMENDMENT_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRe = new RegExp(`${escapedStart}\\n([\\s\\S]*?)\\n${escapedEnd}`, 'g');
  const amendments = [];
  for (const match of source.matchAll(blockRe)) {
    const lines = match[1].split('\n');
    const timestamp = lines.shift()?.replace(/^Timestamp:\s*/, '').trim() || null;
    const actor = lines.shift()?.replace(/^Sent by:\s*/, '').trim() || null;
    const queueRow = lines.shift()?.replace(/^Queue row:\s*/, '').trim() || null;
    if (lines[0] === '') lines.shift();
    amendments.push({ timestamp, actor, queueRow, text: lines.join('\n').trim(), block: match[0] });
  }
  return amendments;
}

export function appendPromptAmendmentDisclosure(summary, promptContent) {
  const amendments = extractPromptAmendments(promptContent);
  if (amendments.length === 0) return summary;
  const disclosure = [
    `Prompt amended mid-run (${amendments.length} amendment${amendments.length === 1 ? '' : 's'}):`,
    ...amendments.flatMap((amendment, index) => [
      `[Amendment ${index + 1} | ${amendment.timestamp || 'unknown time'} | ${amendment.actor || 'unknown operator'}]`,
      amendment.text,
    ]),
  ].join('\n');
  const existing = String(summary || '').trim();
  return existing ? `${existing}\n\n${disclosure}` : disclosure;
}

export function submissionNeedle(text) {
  const clean = sanitizePromptAmendment(text);
  if (!clean) return '';
  const first = clean.split('\n').map(line => line.trim()).find(Boolean) || clean;
  if (!clean.includes('\n') && first.length <= 80) return first;
  return first.slice(0, 48);
}

// The input line is the tail of the rendered screen, starting at the last
// composer prompt. Scrollback above that prompt can still show the message
// after a successful submit, so it is not evidence the harness kept the text.
export function submissionRegion(screen) {
  const lines = String(screen || '').replace(/[ \t]+$/g, '').split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return '';
  let start = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^\s*[›>]/.test(lines[index]) || PASTE_PLACEHOLDER_RE.test(lines[index])) {
      start = index;
      break;
    }
  }
  if (start < 0) return lines[lines.length - 1];
  return lines.slice(start).join('\n');
}

function regionHoldsSubmission(region, needle) {
  const body = String(region || '');
  if (!body.trim()) return false;
  if (PASTE_PLACEHOLDER_RE.test(body)) return true;
  return !!needle && body.includes(needle);
}

function isAgentTurnOutput(output) {
  const clean = normalizeTerminalEcho(output).trim();
  if (!clean) return false;
  if (/\bturn\.started\b/i.test(clean)) return true;
  if (/^(?:working|thinking)\b/im.test(clean)) return true;
  // Codex 0.167.0 prints its running-turn status as "• Working (0s • esc to
  // interrupt)", mid-line behind a bullet, with cursor moves standing in for
  // spaces. Only a running turn prints it, and a held composer is judged first.
  if (/Working\s*\(\s*\d+\s*s?\s*[•·]\s*esc\s*to\s*interrupt/i.test(clean)) return true;
  return false;
}

/**
 * Decide what one post-Enter screen read means.
 * `not-submitted` only when the rendered input line still holds the message
 * (or an OpenCode paste placeholder). A cleared composer, an acknowledging
 * status change, or a turn/working signal means acknowledged. Anything else,
 * including spinner bytes and an unreadable screen, stays pending so a later
 * poll can look again. Pending never authorizes another Enter.
 */
export function classifyPtySubmitObservation({
  text = '',
  beforeText = '',
  afterText = '',
  outputSinceSubmit = '',
  statusBefore = null,
  statusAfter = null,
} = {}) {
  const needle = submissionNeedle(text);
  const afterRegion = submissionRegion(afterText);
  const beforeRegion = submissionRegion(beforeText);
  if (String(afterText || '').trim() && regionHoldsSubmission(afterRegion, needle)) return 'not-submitted';
  if (isAgentTurnOutput(outputSinceSubmit)) return 'acknowledged';
  const previousStatus = String(statusBefore || '').trim().toLowerCase();
  const nextStatus = String(statusAfter || '').trim().toLowerCase();
  if (nextStatus && nextStatus !== previousStatus && ACKNOWLEDGING_INPUT_STATES.has(nextStatus)) return 'acknowledged';
  if (String(beforeText || '').trim()
    && regionHoldsSubmission(beforeRegion, needle)
    && String(afterText || '').trim()
    && !regionHoldsSubmission(afterRegion, needle)) {
    return 'acknowledged';
  }
  return 'pending';
}

async function observePtySubmitResult({
  text,
  before,
  readSubmissionSurface,
  isSessionLive,
  waitForSubmitOutput,
  getOutputSinceSubmit,
  timeoutMs = PTY_PASTE_ECHO_TIMEOUT_MS,
} = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let sawHolding = false;
  while (true) {
    if (!isSessionLive()) throw new Error('The live agent session exited before the submit result was observed.');
    const after = await readSubmissionSurface();
    const verdict = classifyPtySubmitObservation({
      text,
      beforeText: before?.text || '',
      afterText: after?.text || '',
      outputSinceSubmit: typeof getOutputSinceSubmit === 'function' ? getOutputSinceSubmit() : '',
      statusBefore: before?.status ?? null,
      statusAfter: after?.status ?? null,
    });
    if (verdict === 'acknowledged') return 'acknowledged';
    // One unchanged holding read can still be the frame from before the
    // harness handled the key. The next read uses the existing liveness poll.
    if (verdict === 'not-submitted') {
      if (sawHolding) return 'not-submitted';
      sawHolding = true;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return 'pending';
    let livenessTimer = null;
    const outputWait = typeof waitForSubmitOutput === 'function' ? waitForSubmitOutput() : null;
    try {
      await Promise.race([
        outputWait || new Promise(() => {}),
        new Promise(resolve => { livenessTimer = setTimeout(resolve, Math.min(remainingMs, PTY_PASTE_LIVENESS_POLL_MS)); }),
      ]);
    } finally {
      if (livenessTimer) clearTimeout(livenessTimer);
      outputWait?.cancel?.();
    }
  }
}

export async function readLiveSubmissionSurface(entry, pty) {
  const status = entry?._harnessInputState ?? null;
  if (typeof pty?.composer === 'string') {
    return { text: pty.composer ? `› ${pty.composer}` : '› ', status };
  }
  // The screen mirror is fed from the main-thread output batcher. A snapshot
  // taken before that batch lands still shows the pre-Enter line, which would
  // look like a swallowed key after the shell has already run the command.
  const child = entry?._child;
  if (typeof child?._ptyDrainOutput === 'function') {
    try { await child._ptyDrainOutput(); } catch { /* a drain failure is not a submit receipt */ }
  }
  const mirror = child?._ptyScreenMirror;
  if (mirror && typeof mirror.snapshotText === 'function') {
    try {
      const text = await mirror.snapshotText();
      return { text: String(text || ''), status };
    } catch { /* an inactive mirror is not a submit receipt */ }
  }
  if (typeof entry?.readPtyScreen === 'function') {
    try {
      const text = await entry.readPtyScreen();
      return { text: String(text || ''), status };
    } catch { /* a failed screen read stays pending */ }
  }
  return { text: '', status };
}

export function encodePromptAmendmentForPty(text) {
  const cleanText = sanitizePromptAmendment(text);
  if (!cleanText) throw new Error('Amendment is empty after control characters are removed.');
  // Bracketed paste makes embedded newlines data inside agent TUIs. The submit
  // key is deliberately written separately by writePromptAmendmentToPty.
  return `\u001b[200~${cleanText}\u001b[201~`;
}

export async function writePromptAmendmentToPty(
  pty,
  text,
  {
    isSessionLive = () => true,
    hasObservedPaste = () => false,
    waitForOutput,
    timeoutMs,
    waitForPaste = waitForPtyPasteEcho,
    readSubmissionSurface = null,
    waitForSubmitOutput = null,
    getOutputSinceSubmit = null,
    onBeforeSubmitKey = null,
  } = {},
) {
  if (!isSessionLive()) throw new Error('The live agent session exited before the paste was written.');
  pty.write(encodePromptAmendmentForPty(text));
  if (process.platform === 'win32') {
    // Windows ConPTY does not echo the source text: spaces become CSI 1 C,
    // multiline input is cursor-addressed, and large pastes can be collapsed.
    // Replace that impossible receipt gate with a paste-settling interval.
    // Real Codex 0.155.1: immediate Enter and a 50 ms hold (61 ms measured)
    // inserted a newline; 100 ms holds (106/109 ms measured) submitted single
    // and multiline input. Claude 2.1.257 / OpenCode 1.18.18 also accept Enter.
    // Evidence and the real-runner stress matrix: context/qa/7811-pty-submit.md.
    await new Promise(resolve => setTimeout(resolve, 100));
  } else if (!hasObservedPaste()) {
    await waitForPaste({ isSessionLive, hasObservedPaste, waitForOutput, timeoutMs });
  }
  const observing = typeof readSubmissionSurface === 'function';
  let attempts = 0;
  let outcome = 'submitted';
  // One source write of the submit key. A second call happens only after the
  // rendered input line is observed still holding the message. A pending or
  // unreadable screen does not get a blind extra Enter.
  while (attempts < (observing ? 2 : 1)) {
    if (!isSessionLive()) throw new Error('The live agent session exited before the submit key was written.');
    const before = observing ? await readSubmissionSurface() : null;
    if (typeof onBeforeSubmitKey === 'function') onBeforeSubmitKey();
    pty.write('\r');
    attempts += 1;
    if (!observing) break;
    const verdict = await observePtySubmitResult({
      text,
      before,
      readSubmissionSurface,
      isSessionLive,
      waitForSubmitOutput,
      getOutputSinceSubmit,
      timeoutMs,
    });
    if (verdict === 'acknowledged') {
      outcome = 'acknowledged';
      break;
    }
    if (verdict === 'not-submitted' && attempts < 2) continue;
    outcome = 'undelivered';
    break;
  }
  return { attempts, outcome };
}

// Codex 0.165.0 collapses a 1,412-character paste to "[Pasted Content ...]"
// (Book q1549). The literal receipt introduced by e16301985 cannot ever see
// those bytes. Keep that receipt, but send a short file reference instead of
// the full message for queued runs with an authenticated execution root.
// The existing run-owned scratch contract owns disposal; no extra message
// ledger, TTL, delivery timer or optimistic submit condition is introduced.
function codexMessageReference(entry, id, block) {
  const sourceRoot = entry?._executionRoot;
  if (!sourceRoot || !isAbsolute(sourceRoot)) throw new Error('Codex message execution root is unavailable.');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error('Invalid operator input artifact identity.');
  const root = realpathSync(sourceRoot);
  let directory = root;
  for (const component of ['.orbit', 'tmp', 'messages']) {
    directory = join(directory, component);
    try { mkdirSync(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(directory) !== directory) {
      throw new Error('Codex message scratch must remain inside the actual run directory without links.');
    }
  }
  const relativePath = `.orbit/tmp/messages/${id}.md`;
  // Exclusive creation also refuses existing leaf symlinks and never overwrites
  // a prior message. Preserve the full attributed block and attachment paths.
  writeFileSync(join(directory, `${id}.md`), `${block}\n`, { flag: 'wx', mode: 0o600 });
  return `Read ${relativePath}.`;
}

/**
 * Deliver one operator message to the exact live agent PTY through the single
 * paste-then-Enter writer, which owns the platform-specific submit boundary.
 *
 * This is the only supported entry point for typing text into a live agent:
 * every interactive surface (Needs You answers, resume-usage continuations,
 * provider fallback continuations, live messages, prompt amendments) must use
 * it, because writing text and '\r' in one chunk is read by Codex/Claude TUIs
 * as a paste and never submits.
 *
 * Paste encoding, the separate submit write and the post-Enter observation with
 * its single retry stay in writePromptAmendmentToPty. This owns the receipt
 * observers and the queued Codex run-owned file carrier, shared by messages,
 * live answers and automatic continuations. Both the paste echo and the submit
 * observation judge the short reference actually written to the terminal.
 */
export async function submitPromptToLivePty(
  entry,
  text,
  {
    pty = entry?._child?._ptyChild,
    isSessionLive = () => true,
    timeoutMs,
    artifact = null,
    controlInput = false,
  } = {},
) {
  if (!isSessionLive()) throw new Error('The live agent session exited before the paste was written.');
  // All operator messages/answers and continuation surfaces use this carrier.
  // Literal CLI control probes (for example /usage) explicitly retain their
  // original keystroke semantics instead of turning into a conversation.
  const cleanText = sanitizePromptAmendment(text);
  if (!cleanText) throw new Error('Amendment is empty after control characters are removed.');
  const queuedCodex = /codex/i.test(String(entry?.harness || entry?.runner || entry?.agent || '')) && entry?._executionRoot;
  const terminalText = queuedCodex && !controlInput
    ? codexMessageReference(entry, artifact?.id || randomUUID(), artifact?.body ?? cleanText) : cleanText;
  const pasteEcho = createPtyPasteEchoObserver(terminalText);
  const unregisterPasteEcho = registerPtyPasteEchoObserver(entry, pasteEcho);
  let sinceSubmit = '';
  let submitArmed = false;
  const submitWaiters = new Set();
  const submitRecorder = {
    observe(output) {
      if (!submitArmed || output == null) return false;
      const source = Buffer.isBuffer(output) ? output.toString('utf8') : String(output);
      if (!source) return false;
      sinceSubmit += source;
      for (const finish of submitWaiters) finish();
      submitWaiters.clear();
      return false;
    },
    waitForOutput() {
      let finish = () => {};
      const promise = new Promise(resolve => {
        finish = () => {
          submitWaiters.delete(finish);
          resolve();
        };
        submitWaiters.add(finish);
      });
      promise.cancel = finish;
      return promise;
    },
  };
  const unregisterSubmitRecorder = registerPtyPasteEchoObserver(entry, submitRecorder);
  let detachData = () => {};
  if (typeof pty?.onData === 'function') {
    try {
      const disposable = pty.onData(data => submitRecorder.observe(data));
      detachData = () => {
        try { disposable?.dispose?.(); } catch { /* the submit observation is finished */ }
      };
    } catch { detachData = () => {}; }
  }
  try {
    return await writePromptAmendmentToPty(pty, terminalText, {
      isSessionLive,
      hasObservedPaste: pasteEcho.hasObservedPaste,
      waitForOutput: pasteEcho.waitForOutput,
      timeoutMs,
      readSubmissionSurface: () => readLiveSubmissionSurface(entry, pty),
      waitForSubmitOutput: submitRecorder.waitForOutput,
      getOutputSinceSubmit: () => sinceSubmit,
      onBeforeSubmitKey: () => {
        submitArmed = true;
        sinceSubmit = '';
      },
    });
  } finally {
    unregisterPasteEcho();
    unregisterSubmitRecorder();
    detachData();
  }
}
