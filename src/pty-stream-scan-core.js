// Incremental live-PTY marker scanning. The worker (and its tests) scan only
// newly appended bytes plus a 4KB overlap — never the entire retained tail.

import { PERMISSION_WAITING_PREFIX } from './permission-ask-wait.js';
import { createPtyCompletionReportStreamLatch, scanPtyCompletionReportTail } from './pty-completion-report-scanner.js';
import { createPtyMeaningfulOutputTracker, contextExhaustionEvidence } from './live-run-settlement.js';
import { detectPendingQuestion } from './pending-question-detect.js';

export const PTY_SCAN_TAIL_BYTES = 64 * 1024;
export const PTY_SCAN_OVERLAP_BYTES = 4 * 1024;

const ANSI_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])/g;
const C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const NEEDS_INPUT_RE = /\{\s*"orbit"\s*:\s*"needs_input"\s*,\s*"question"\s*:\s*"((?:\\.|[^"\\])*)"/;
const QUOTA_HINT_RE = /(?:quota|usage limit|overages|capacity|credits|resource[_ ]?exhausted)/i;
const AGENT_TASK_COMPLETED_RE = /AGENT TASK COMPLETED/i;

const INTERACTIVE_PROMPT_RULES = [
  { pattern: /\bdo you trust (?:the contents of this directory|this folder)\?/i, action: 'trust', label: 'grok-folder-trust-gate', runners: ['grok'], once: true, agentOutputGuard: true },
  { pattern: /Hooks need review[\s\S]{0,3000}\b\d+\s+hooks?\s+(?:are|is)\s+new or changed\.?[\s\S]{0,3000}(?:^|\n)\s*(?:[›>❯]\s*)?1\.\s*Review hooks\b[\s\S]{0,3000}(?:^|\n)\s*(?:[›>❯]\s*)?2\.\s*Trust all and continue\b[\s\S]{0,3000}(?:^|\n)\s*(?:[›>❯]\s*)?3\.\s*Continue without trusting\b/im, response: '\x1b[B\r', label: 'codex-hooks-review-menu', once: true },
  { pattern: /choose the text style|text style.*terminal/i, response: '2\r', label: 'text-style-select', once: true },
  { pattern: /press enter to continue|hit enter/i, response: '\r', label: 'press-enter', once: true },
  { pattern: /how would you like to sign in|sign in.*claude\.ai/i, response: '1\r', label: 'sign-in-method', once: true },
  { pattern: /opening browser|opening.*claude\.ai\/auth/i, action: 'notify', label: 'oauth-browser', once: true },
  // #8547: no rule answers a permission dialog ("Do you want to proceed?"); only an explicit
  // action on the ask may. Repaints on pane attach/resize used to re-match and type Y/2.
  // Every CLI words its trust gate differently, and this pattern was written for
  // Claude's exact phrasing. Grok asks "Do you trust this folder?", which contains
  // no "files" and so never matched. Nothing answered it, and because the permission
  // canary runs as an unwatched child process no Needs You could be raised either:
  // it sat until the 45s budget expired and was then reported as "harness does not
  // permit file writes" (q11972 / orbit #7359, 2026-09-10).
  //
  // Match the question, not one vendor's sentence. Kept narrow enough that the Codex
  // hooks menu ("Trust all and continue") still falls to its own rule above, and a
  // trust question about something other than a directory is left alone.
  { pattern: /\bdo you trust\b[^\n]{0,80}\b(?:folder|workspace|director(?:y|ies)|files)\b|\btrust\b[^\n]{0,40}\b(?:folder|workspace|directory)\b[^\n]{0,40}\bcontinue\b/i, response: 'y\r', label: 'workspace-trust-gate', trusted: true, once: false, agentOutputGuard: true },
  // CodeWhale ends a turn when one RESPONSE hits the provider's output limit —
  // not the context window (the header read 77K/128K, 60%) — and then sits
  // idle at "Write a task or use /" while Orbit keeps the row 'running'.
  // Measured 2026-09-16 on two PTY codewhale + deepseek-flash runs: orbit
  // #7572 (q12224) hit it once, orbit #7570 (q12215) twice; in the second
  // failure the model reasoned at length and then tried a whole-file edit in
  // the same response. Thinking tokens count against the same per-response
  // budget, and compaction cannot help because it shrinks history, not one
  // response. Both observed wordings are matched:
  //   "Turn failed: Model output truncated: provider stop reason `length`;
  //    no complete response or tool call was accepted."
  //   "result: Not executed: the provider ended the model response
  //    incompletely (`length`)"
  // Scoped to the codewhale runner and adjudicated once per failure by the
  // scanner below (see ONCE_PER_FAILURE_LABELS). Any runner naming, reply, or
  // tool-call negotiation beyond this is out of scope: this rule only types a
  // continuation into the live session, exactly as an operator would.
  {
    pattern: /turn failed:\s*model output truncated\b|provider ended the model response incompletely/i,
    response: 'Your last response hit the provider per-response output limit (stop reason: length), so none of it was executed. Continue from exactly where you stopped. Keep reasoning brief - thinking tokens count against that same per-response limit - and make large edits as several smaller edits rather than one whole-file write.\r',
    label: 'codewhale-turn-truncated',
    runners: ['codewhale'],
    once: false,
    oncePerFailure: true,
  },
];

// Labels whose rules fire at most once per distinct failure, bounded per run by
// CODEWHALE_TRUNCATION_CONTINUATION_LIMIT. Derived from the table so a rule and
// its adjudication can never drift apart. Module-private on purpose: the
// scanner emits the same marker shape for these rules, and the shape of
// detectInteractivePrompt's return value is a tested contract.
const ONCE_PER_FAILURE_LABELS = new Set(
  INTERACTIVE_PROMPT_RULES.filter(rule => rule.oncePerFailure === true).map(rule => rule.label),
);

// At most this many AUTOMATIC continuations per run for a once-per-failure
// rule. Measured 2026-09-16 on this prompt's incident rows, both codewhale +
// deepseek-flash PTY runs: q12224 (orbit #7572) had ONE truncation, q12215
// (orbit #7570) had TWO. N=2 covers the observed worst run. A third truncation
// in one run is evidence that continuing is not clearing the limit, so the run
// is handed to the operator (existing Needs You) instead of being written to
// again.
export const CODEWHALE_TRUNCATION_CONTINUATION_LIMIT = 2;

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.from(String(value ?? ''), 'utf8');
}

function stripNoise(text) {
  return String(text || '').replace(ANSI_RE, '').replace(C0_RE, '');
}

// #8669 — a trust-gate rule fails a queued run closed when the session is not
// trusted, so a false match on the agent's OWN output kills real work. Orbit
// #8667 died that way: Codex printed a diff of this file, and the
// workspace-trust-gate line (widened in 8f14be5c6) matched its own regex source.
// These shapes are text an agent prints or quotes, never a CLI's trust dialog:
//   - a diff/listing gutter: a leading line number, or a leading +/- marker;
//   - regex or code source: `(?:`, `\b`, `[^\n]`, `pattern:`, `/i,` ...;
//   - the question sitting inside quotes or backticks on its line;
//   - any line inside a ``` fenced code block.
// Box-drawing borders that real dialogs paint (│ ╭ ┃ ...) are stripped first, so
// a genuine Claude, Codex or Grok trust screen still reads as plain prose.
const DIALOG_BORDER_RE = /^[\s│┃║╭╮╰╯─━┌┐└┘|]*/;
const GUTTER_LINE_RE = /^\d+\s*(?:[│┃|:]|\s[+\-]|\s{2,}\S)/;
const DIFF_MARKER_RE = /^[+\-](?![-+]{2})/;
const CODE_SOURCE_RE = /\(\?[:=!<]|\\[bBdDsSwWn]|\[\^|\bpattern\s*:|\/[gimsuy]{1,4}\s*[,;)]|=>|\bconst\s|\blabel\s*:/;

export function looksLikeAgentOutputLine(line) {
  const body = String(line || '').replace(DIALOG_BORDER_RE, '');
  if (!body) return false;
  return GUTTER_LINE_RE.test(body) || DIFF_MARKER_RE.test(body) || CODE_SOURCE_RE.test(body);
}

function quotedAt(line, index) {
  const before = line.slice(0, index);
  if ((before.split('"').length - 1) % 2 === 1) return true;
  if ((before.split('`').length - 1) % 2 === 1) return true;
  if ((before.match(/“/g) || []).length > (before.match(/”/g) || []).length) return true;
  // A single quote counts only as a delimiter, not as an apostrophe ("don't").
  const opens = (before.match(/(?:^|[\s(\[{=:,])'/g) || []).length;
  const closes = (before.match(/'(?=$|[\s)\]},.;:])/g) || []).length;
  return opens > closes;
}

/**
 * True when `pattern` matches a line of `text` that is not agent output. Lines
 * are tested one at a time (the guarded rules are single-line by construction),
 * and ``` fences toggle a code-block state that suppresses every line inside.
 */
export function matchesOutsideAgentOutput(pattern, text) {
  const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
  let inFence = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const body = line.replace(DIALOG_BORDER_RE, '');
    if (/^(?:```|~~~)/.test(body)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const match = re.exec(line);
    if (!match) continue;
    if (looksLikeAgentOutputLine(line)) continue;
    if (quotedAt(line, match.index)) continue;
    return true;
  }
  return false;
}

export function detectInteractivePrompt(outputChunk, { runner = '' } = {}) {
  const activeRunner = String(runner || '').toLowerCase();
  for (const rule of INTERACTIVE_PROMPT_RULES) {
    // Runner-scoped rules only answer the runner they name. An unknown runner
    // ('') matches nothing, so a caller that passes no runner (the permission
    // canary, for instance) can never trigger one.
    if (rule.runners && !rule.runners.includes(activeRunner)) continue;
    const matched = rule.agentOutputGuard
      ? matchesOutsideAgentOutput(rule.pattern, outputChunk)
      : rule.pattern.test(outputChunk);
    if (matched) {
      return {
        response: rule.response || null,
        label: rule.label,
        action: rule.action || null,
        trusted: rule.trusted || false,
        once: rule.once,
      };
    }
  }
  return null;
}

// #8333 — Claude Code's own yes/no screens that a queued run cannot answer.
// A screen's title alone already keeps generic responder rules (and activity
// accounting) away from it; the waiting question is raised only once the title
// AND its answer labels are on screen, so an agent merely talking about these
// dialogs does not park its own run. Wordings from Claude Code 2.1.293 plus
// the older trust title.
export const CLAUDE_APPROVAL_WAITING_PREFIX = "Claude is waiting for a yes/no in this run's terminal:";
const CLAUDE_APPROVAL_SCREENS = [
  { title: /Quick safety check: Is this a project you created or one you trust\?/, answers: /Yes, I trust this folder/ },
  { title: /Do you trust the files in this folder\?/, answers: /Yes, proceed|Yes, I trust/ },
  { title: /New MCP server found in (?:this project|\.mcp\.json):\s*[^\s│]{1,80}/, answers: /Use this MCP server|Continue without using this MCP server/ },
  { title: /\d+ new MCP servers found in (?:this project|\.mcp\.json)/, answers: /Select any you wish to enable/ },
].map(({ title, answers }) => ({
  title: new RegExp(title.source, 'i'),
  screen: new RegExp(`(${title.source})[\\s\\S]{0,2000}?(?:${answers.source})`, 'i'),
}));

// #8547 — a tool-permission dialog (a PreToolUse hook "ask" such as dcg's, or a
// settings rule) is the same kind of screen: only the person may answer it. It
// used to fall through to generic responder rules that typed Y for them, and
// while it sat open the run showed as plain "running". The question names the
// command so the card can say what the run is waiting on.
export { PERMISSION_WAITING_PREFIX };
const TOOL_PERMISSION_TITLE = /Do you want to proceed\?/i;
const TOOL_PERMISSION_SCREEN = /Do you want to proceed\?[\s\S]{0,600}?\b1\.\s*Yes\b[\s\S]{0,600}?\bNo\b/i;
const PERMISSION_COMMAND_HEADER = /^(?:bash command|powershell command|[a-z ]*command|read file|edit file|create file|write file|tool use)\b/i;

function describePermissionCommand(clean) {
  const at = clean.search(TOOL_PERMISSION_TITLE);
  const lines = clean.slice(Math.max(0, at - 600), at)
    .split('\n')
    .map(line => line.replace(/[│╭╰╮╯─]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  let header = -1;
  lines.forEach((line, i) => { if (PERMISSION_COMMAND_HEADER.test(line)) header = i; });
  const command = header >= 0 && lines[header + 1] ? lines[header + 1] : lines[lines.length - 1];
  return String(command || '').slice(0, 120) || 'a tool permission';
}

function claudeApprovalScreenStarted(clean) {
  return TOOL_PERMISSION_TITLE.test(clean) || CLAUDE_APPROVAL_SCREENS.some(({ title }) => title.test(clean));
}

export function detectClaudeApprovalPrompt(text) {
  const clean = stripNoise(text);
  if (TOOL_PERMISSION_SCREEN.test(clean)) return `${PERMISSION_WAITING_PREFIX} ${describePermissionCommand(clean)}`;
  for (const { screen } of CLAUDE_APPROVAL_SCREENS) {
    const match = clean.match(screen);
    if (match) return `${CLAUDE_APPROVAL_WAITING_PREFIX} ${match[1].replace(/\s+/g, ' ').trim()}`;
  }
  return null;
}

function detectAgyCompletion(line) {
  const lower = String(line || '').toLowerCase();
  if (lower.includes('task completed successfully')) return 'Task Completed Successfully';
  if (lower.includes('✓ session complete')) return '✓ Session complete';
  if (lower.includes('session complete')) return 'Session complete';
  return null;
}

function detectNeedsInputQuestion(text) {
  const match = String(text || '').match(NEEDS_INPUT_RE);
  if (!match) return null;
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

/**
 * The named Needs You reason raised when a once-per-failure rule has spent its
 * automatic-continuation budget. It states the failure, the budget, and what a
 * human would have to do, because the operator sees only this string.
 */
function codewhaleTruncationNeedsYouReason({ sent, occurrence }) {
  const continuations = sent === 1 ? 'continuation' : 'continuations';
  return `CodeWhale model output was truncated by the provider per-response limit ${occurrence} times in this run; `
    + `Orbit sent ${sent} automatic ${continuations} (limit ${CODEWHALE_TRUNCATION_CONTINUATION_LIMIT}) and stopped writing. `
    + 'The run is idle on a human decision - send a continuation, or split the remaining work into smaller prompts.';
}

/**
 * Rolling 64KB tail + 4KB overlap scanner. `push()` regexes only the overlap
 * window plus the newly appended bytes. Stats expose that contract so tests
 * can prove the historical tail is never re-scanned on every chunk.
 */
export function createIncrementalPtyScanner({
  sessionId,
  agentLabel = '',
  tailBytes = PTY_SCAN_TAIL_BYTES,
  overlapBytes = PTY_SCAN_OVERLAP_BYTES,
} = {}) {
  const maxTail = Math.max(overlapBytes, Number(tailBytes) || PTY_SCAN_TAIL_BYTES);
  const overlap = Math.max(1, Number(overlapBytes) || PTY_SCAN_OVERLAP_BYTES);
  const latch = createPtyCompletionReportStreamLatch();
  let tail = Buffer.alloc(0);
  let lastSeq = 0;
  let lastScanBytes = 0;
  let totalScanBytes = 0;
  let streamBytes = 0;
  let fullTailRescans = 0;
  let lineCarry = '';
  let lastWorking = false;
  let lastDurationSeconds = null;
  let emittedConflictCount = 0;
  // These latches replace repeated interactive markers from each TUI repaint.
  let grokTrustGateObserved = false;
  let grokTrustPersistenceFailureObserved = false;
  const meaningfulOutput = createPtyMeaningfulOutputTracker();
  // Once-per-failure state: a rule marked `oncePerFailure` is "armed" until it
  // fires, and re-arms only after its failure text has left the scanned window.
  // `sent` is the run's automatic-continuation count for that label, bounded by
  // CODEWHALE_TRUNCATION_CONTINUATION_LIMIT. Both live and die with the scanner,
  // i.e. with the session, so the bound is per run.
  const oncePerFailureArmed = new Map();
  const oncePerFailureSent = new Map();

  const emit = (events, type, seq, metadata) => {
    events.push({
      sessionId,
      seq,
      type,
      metadata: {
        ...(metadata || {}),
        ...(streamBytes > 0 ? { streamEndOffset: streamBytes } : {}),
      },
    });
  };

  const scanWindow = (windowBuf, incomingBuf, seq, events, source = 'agent') => {
    lastScanBytes = windowBuf.length;
    totalScanBytes += windowBuf.length;
    if (tail.length > overlap && lastScanBytes > incomingBuf.length + overlap) {
      fullTailRescans += 1;
    }

    const windowText = windowBuf.toString('utf8');
    const incomingText = incomingBuf.toString('utf8');
    const cleanWindow = stripNoise(windowText);
    const cleanIncoming = stripNoise(incomingText);

    const latchUpdate = latch.push(incomingText);
    if (latchUpdate.rejectedCount > 0) {
      emit(events, 'marker', seq, {
        kind: 'latch_rejected',
        rejectedCount: latchUpdate.rejectedCount,
        // #7576 — the named reason for a refused PRINTED report, present once per
        // distinct report text. Omitted when a real report has already latched:
        // the run's answer is settled and later rejects are redraw noise. A
        // placeholder/template echo carries no reason at all (see
        // describePrintedReportRejection) — that is the prompt's own text, and
        // parking a working run on it would be a false alarm on every run.
        ...(latchUpdate.rejection && !latchUpdate.latched ? { printedReportRejection: latchUpdate.rejection } : {}),
        // The RAW window, so a consumer can replay it through the terminal
        // renderer. It must be raw: the latch cleans every chunk before matching,
        // so the block it rejected has already lost the escapes — and those
        // escapes are the only record of where the agent actually put the text.
        // Handing over the cleaned block would make the rescue silently useless.
        // `windowText` is already materialized above for cleanWindow, so this is
        // a reference, not a copy, and costs nothing on the rejection path.
        rejectedRawWindow: windowText,
      });
    }
    if (latchUpdate.conflicts?.length > emittedConflictCount) {
      emittedConflictCount = latchUpdate.conflicts.length;
      emit(events, 'marker', seq, { kind: 'completion_report_conflict', conflicts: latchUpdate.conflicts });
    }
    if (latchUpdate.newlyLatched && latchUpdate.latched) {
      emit(events, 'marker', seq, {
        kind: 'completion_report',
        source: 'stream-latch',
        // True when this capture REPLACED a provisional one (echo shrapnel or no
        // usable commit). The consumer has already handled that weaker capture,
        // so it must be told to stand its flags down and re-adjudicate.
        superseded: latchUpdate.superseded === true,
        commitClaims: latchUpdate.latched.commitClaims || [],
        shouldClose: true,
        rawReport: latchUpdate.latched.rawReport,
        parsedReport: latchUpdate.latched.parsedReport,
        status: latchUpdate.latched.status,
        clean: latchUpdate.latched.rawReport,
      });
    } else if (!latchUpdate.latched) {
      // KNOWN WART (marked 2026-08-19, Stage C1 — NOT redesigned in this stage).
      // This synchronous window scan runs on the CLEANED window, so it can win
      // the race against the async repaint rescue that the `latch_rejected`
      // marker above exists to trigger — and when it wins it publishes a report
      // assembled from post-cleaning text, i.e. from exactly the bytes the
      // rescue was supposed to reinterpret. C1 now feeds this path a much larger
      // window than before: a backpressure gap replay re-pushes the pool's whole
      // retained replay tail (PTY_STREAM_REPLAY_TAIL_BYTES, 256KB) as one chunk,
      // so `cleanWindow` here can be ~256KB instead of a few KB. That is safe
      // (the latch tolerates repeated/partial blocks by design) but it widens
      // this fallback's reach. Redesign belongs in its own stage.
      const scan = scanPtyCompletionReportTail(cleanWindow);
      if (scan?.shouldClose) {
        emit(events, 'marker', seq, {
          kind: 'completion_report',
          source: 'window',
          shouldClose: true,
          rawReport: windowText,
          parsedReport: scan.parsedReport,
          status: scan.status,
          clean: scan.clean,
        });
      }
    }

    const agent = String(agentLabel || '').toLowerCase();
    if (agent === 'grok' && !grokTrustPersistenceFailureObserved
        && /folder trust was not saved[\s\S]{0,120}(?:Operation not permitted|EPERM)/i.test(cleanWindow)) {
      grokTrustPersistenceFailureObserved = true;
      emit(events, 'marker', seq, { kind: 'grok_trust_persistence_failure', raw: windowText.slice(-4096) });
    }
    if (agent === 'antigravity' && (incomingText.includes('Help us improve') || incomingText.includes('[0] Skip'))) {
      emit(events, 'marker', seq, { kind: 'agy_survey' });
    }

    const exhaustion = contextExhaustionEvidence(cleanIncoming);
    if (exhaustion) {
      emit(events, 'marker', seq, { kind: 'context_exhaustion', ...exhaustion });
    }

    if (AGENT_TASK_COMPLETED_RE.test(cleanIncoming)) {
      emit(events, 'marker', seq, { kind: 'agent_task_completed' });
    }

    if (QUOTA_HINT_RE.test(cleanWindow)) {
      emit(events, 'marker', seq, {
        kind: 'quota',
        tail: cleanWindow.slice(-4096),
      });
    }

    const claudeScreen = agent === 'claude' && claudeApprovalScreenStarted(cleanWindow);
    const claudeApproval = claudeScreen ? detectClaudeApprovalPrompt(cleanWindow) : null;
    const needsInput = claudeApproval || detectNeedsInputQuestion(cleanWindow);
    if (needsInput) {
      emit(events, 'marker', seq, {
        kind: 'question',
        question: needsInput,
        source: claudeApproval ? 'claude-native-approval' : 'needs-input-json',
      });
    } else {
      const pending = detectPendingQuestion(cleanWindow);
      if (pending?.question) {
        emit(events, 'marker', seq, {
          // A confirm-footer selector is a native TUI menu. Give responders a
          // chance first; the worker emits this as Needs You after 20 seconds.
          kind: /Press enter to confirm/i.test(cleanWindow) ? 'menu_pending' : 'question',
          ...pending,
          source: 'rendered-tui',
        });
      }
    }

    // Provenance comes from the transport, never from matching replay text.
    // Recovery may recover a report, but historical work cannot reset idle.
    // `liveOutput` also decides which bytes may originate a once-per-failure
    // continuation: re-fed bytes must never look like a new failure.
    const liveOutput = source === 'agent';
    const grokTrustScreen = agent === 'grok'
      && /\bdo you trust (?:the contents of this directory|this folder)\?/i.test(cleanWindow);
    const meaningful = liveOutput && !grokTrustScreen && !claudeScreen && meaningfulOutput.observe(incomingText);
    const atPrompt = /(?:^|\n)\s*(?:[❯›]|ready for the next prompt)\s*$/i.test(cleanIncoming);
    if (!atPrompt && meaningful && !incomingText.includes('<completion_report>')) {
      lastWorking = true;
      emit(events, 'marker', seq, {
        kind: 'turn_activity',
        source,
        working: true,
        reason: 'meaningful-output',
      });
    } else if (liveOutput && lastWorking && atPrompt) {
      lastWorking = false;
      emit(events, 'turn_idle', seq, {
        kind: 'turn_activity',
        source,
        working: false,
        reason: 'explicit-idle-prompt',
      });
    }

    if (liveOutput) {
      const duration = cleanWindow.match(/(?:^|\n)[^\S\n]*(?:[─━•·]\s*)?Worked for\s+(?=\d)(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?(?=[ \t]*(?:\r?\n|[─━]))/i);
      if (duration) {
        const seconds = Number(duration[1] || 0) * 3600 + Number(duration[2] || 0) * 60 + Number(duration[3] || 0);
        if (seconds !== lastDurationSeconds) {
          lastDurationSeconds = seconds;
          emit(events, 'marker', seq, { kind: 'reported_duration', seconds });
        }
      }
    }

    // Interactive menus are painted as a multi-line redraw. Match the scanner
    // window, not an individual line, so rules can match all menu choices.
    // A Claude approval screen is reported as a question above and is never
    // answered by a generic responder rule (#8333).
    const windowPrompt = claudeScreen ? null : detectInteractivePrompt(cleanWindow, { runner: agent });
    if (windowPrompt?.label && !ONCE_PER_FAILURE_LABELS.has(windowPrompt.label)
        && !(windowPrompt.label === 'grok-folder-trust-gate' && grokTrustGateObserved)) {
      emit(events, 'marker', seq, { kind: 'interactive_prompt', ...windowPrompt, line: cleanWindow });
      if (windowPrompt.label === 'grok-folder-trust-gate') grokTrustGateObserved = true;
    }

    // Once-per-failure rules: the SAME failure must produce exactly one
    // continuation, while a genuinely NEW failure later in the run may produce
    // another, up to the run's cap. Adjudicated here, on the window and once per
    // pass, so the window scan above and the per-line scan below cannot both
    // fire for one failure. Only live bytes qualify: a backpressure gap replay
    // re-feeds bytes the scanner already saw (source 'recovery'), so arming from
    // one would dress an old truncation up as a new one.
    for (const label of ONCE_PER_FAILURE_LABELS) {
      const rule = INTERACTIVE_PROMPT_RULES.find(candidate => candidate.label === label);
      if (rule.runners && !rule.runners.includes(agent)) continue;
      if (!liveOutput) continue;
      if (!rule.pattern.test(cleanWindow)) {
        // The failure text has scrolled out of the window: what comes next is a
        // new failure, so the latch re-arms.
        oncePerFailureArmed.set(label, true);
        continue;
      }
      if (oncePerFailureArmed.get(label) === false) continue;
      oncePerFailureArmed.set(label, false);
      const alreadySent = oncePerFailureSent.get(label) || 0;
      if (alreadySent >= CODEWHALE_TRUNCATION_CONTINUATION_LIMIT) {
        // Cap reached. Stop writing and hand the idle run to the operator
        // through the existing Needs You path (a `question` marker), naming the
        // reason. The park is idempotent for a repeated question, so this fires
        // once per occurrence without raising a new alarm each scan.
        emit(events, 'marker', seq, {
          kind: 'question',
          question: codewhaleTruncationNeedsYouReason({ sent: alreadySent, occurrence: alreadySent + 1 }),
          source: label,
        });
        continue;
      }
      oncePerFailureSent.set(label, alreadySent + 1);
      emit(events, 'marker', seq, {
        kind: 'interactive_prompt',
        response: rule.response,
        label: rule.label,
        action: rule.action || null,
        trusted: rule.trusted || false,
        once: false,
        line: cleanWindow,
      });
    }

    lineCarry += cleanIncoming;
    const lines = lineCarry.split('\n');
    lineCarry = lines.pop() ?? '';
    const toTest = lines.slice();
    if (/[?:>]\s*$/.test(lineCarry)) toTest.push(lineCarry);
    for (const line of toTest) {
      if (agent === 'antigravity') {
        const agyMarker = detectAgyCompletion(line);
        if (agyMarker) {
          emit(events, 'marker', seq, { kind: 'agy_completion', marker: agyMarker });
        }
      }
      // A native approval screen owns the whole redraw; generic proceed/yes
      // rules must not answer one of its footer lines behind the user's back.
      if (claudeScreen) continue;
      const match = detectInteractivePrompt(line, { runner: agent });
      if (match?.label === 'grok-folder-trust-gate' && grokTrustGateObserved) continue;
      if (match?.label) {
        // Once-per-failure rules were adjudicated on the window above. Letting
        // the per-line pass emit them too would double-write one failure.
        if (ONCE_PER_FAILURE_LABELS.has(match.label)) continue;
        emit(events, 'marker', seq, {
          kind: 'interactive_prompt',
          ...match,
          line,
        });
      }
    }
  };

  return {
    get sessionId() { return sessionId; },
    get tail() { return tail; },
    get lastSeq() { return lastSeq; },
    stats() {
      return {
        tailBytes: tail.length,
        lastScanBytes,
        totalScanBytes,
        streamBytes,
        fullTailRescans,
        lastSeq,
      };
    },
    /**
     * Append bytes and scan only overlap+new. `replay: true` seeds the tail
     * after a worker restart without treating the historical body as "new".
     */
    push(bytes, seq, { replay = false, source = replay ? 'recovery' : 'agent' } = {}) {
      // Viewer snapshots and scrollback belong only on the outbound transport.
      if (source === 'viewer') return [];
      const incoming = toBuffer(bytes);
      const nextSeq = Number(seq) || lastSeq;
      lastSeq = nextSeq;
      const events = [];
      if (!incoming.length && !replay) return events;
      if (incoming.length && !replay) streamBytes += incoming.length;

      if (replay && !tail.length) {
        tail = incoming.length > maxTail ? incoming.subarray(incoming.length - maxTail) : incoming;
        const seedWindow = tail.length > overlap ? tail.subarray(tail.length - overlap) : tail;
        scanWindow(seedWindow, seedWindow, nextSeq, events, source);
        return events;
      }

      const overlapStart = Math.max(0, tail.length - overlap);
      const overlapBuf = tail.subarray(overlapStart);
      const windowBuf = incoming.length
        ? Buffer.concat([overlapBuf, incoming], overlapBuf.length + incoming.length)
        : overlapBuf;
      if (incoming.length) {
        const combined = Buffer.concat([tail, incoming], tail.length + incoming.length);
        tail = combined.length > maxTail ? combined.subarray(combined.length - maxTail) : combined;
      }
      if (windowBuf.length) scanWindow(windowBuf, incoming.length ? incoming : windowBuf, nextSeq, events, source);
      return events;
    },
    resetFromTail(tailBytesBuf, seq = lastSeq) {
      tail = Buffer.alloc(0);
      lineCarry = '';
      lastWorking = false;
      return this.push(tailBytesBuf, seq, { replay: true });
    },
  };
}
