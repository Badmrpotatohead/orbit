// ============================================================================
// #8632 — Drive the real agent CLI in a terminal for one turn.
// ----------------------------------------------------------------------------
// On a subscription login Orbit never wraps an agent CLI's headless mode
// (`claude --print`, `codex exec`, `opencode run`, `grok -p`, `agy --print`).
// It opens the interactive CLI exactly the way the agy/grok quota probe does
// (open the CLI, deliver the message, read, close).
//
// This module owns no PTY. The terminal comes from the quota probe's helper
// (`spawnProbePtyDirect` in server.js), which server.js registers here as the
// host at startup. Without a registered host there is no terminal, and the
// callers fail with a plain reason instead of going headless.
// ============================================================================

import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { buildAntigravityInteractiveArgs, buildCodexInteractiveArgs } from './agent-cli-spawn.js';

let registeredHost = null;

/**
 * host = { spawnPty({ command, args, cwd, env, agentLabel, inheritParentEnv }) → wrapped PTY child,
 *          killPty(child, reason), resolveCommand(runner, configured) → absolute command | null }
 */
export function registerInteractiveCliPtyHost(host) {
  registeredHost = host && typeof host.spawnPty === 'function' ? host : null;
  return registeredHost;
}

export function getInteractiveCliPtyHost() {
  return registeredHost;
}

export const TERMINAL_UNAVAILABLE_REASON = 'Orbit has no terminal for this CLI (the PTY component is unavailable), and a subscription login is never run headless.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export function stripTerminalText(raw) {
  return String(raw || '').replace(ANSI_RE, '').replace(/\r/g, '');
}

// Claude Code and Codex ask before working in a folder they have not seen. The
// folders here are Orbit's own disposable run directories, so the default
// "yes" is answered once. Consent dialogs (bypass-permissions mode, sign-in)
// are never answered here.
const TRUST_GATE_RE = /do you trust the (?:files|contents) (?:in|of) this (?:folder|directory)|trust this (?:folder|directory)|allow codex to work in this folder/i;

// #8669 — screens a CLI never leaves on its own. OpenCode 1.18.18 with an
// expired opencode-go key prints this and keeps its "esc interrupt" spinner
// running, so the screen never goes idle and the run sat out the full
// 15 minutes (benchmark job 131, row 1004; reproduced live 2026-12-03).
// Kept to the CLI's own sentence so an agent merely discussing keys is not
// mistaken for it.
// #8670 — Claude Code's bypass-permissions warning waits for a person
// (benchmark job #133, Sonnet row; reproduced live 2026-12-03 with
// --setting-sources project,local). Orbit never answers it, so the turn ends at
// once with its name instead of after the 90 s stall detector. The CLI's own
// heading and its "Yes, I accept" choice must both be on screen.
const FATAL_SCREENS = [
  [/This API key has expired\./,'an expired API key error ("This API key has expired")'],
  [/WARNING: Claude Code running in Bypass Permissions mode[\s\S]*Yes, I accept/, 'the bypass-permissions confirmation ("Yes, I accept")'],
];
export function fatalScreenOf(text) {
  const clean = String(text || '');
  return FATAL_SCREENS.find(([pattern]) => pattern.test(clean))?.[1] || null;
}

// #8669 — Claude Code 2.1.293's trust screen ("Quick safety check ... ❯ No, exit
// / Yes, I trust this folder") highlights "No, exit". Pressing Enter on it, as
// this module used to, exits Claude; observed live on 2026-12-03 in an
// untrusted temp folder. Move the highlight to the "Yes" choice first. The
// keys come from the last Yes/No choice group on screen; without a visible
// highlight the old single Enter is kept.
const TRUST_CHOICE_RE = /^[\s│┃|]*([❯›>])?\s*(?:\d+[.)]\s*)?(Yes|No)\b/i;
export function trustGateKeys(screenText) {
  const lines = String(screenText || '').split('\n').slice(-40);
  let current = [];
  let last = [];
  for (const line of lines) {
    const match = line.match(TRUST_CHOICE_RE);
    if (match) current.push({ pointer: !!match[1], yes: /^yes$/i.test(match[2]) });
    else if (line.trim() && current.length) { last = current; current = []; }
  }
  const group = current.length ? current : last;
  const pointer = group.findIndex(choice => choice.pointer);
  const yes = group.findIndex(choice => choice.yes);
  if (pointer < 0 || yes < 0 || pointer === yes) return ['\r'];
  const arrow = yes > pointer ? '\x1b[B' : '\x1b[A';
  return [...Array(Math.abs(yes - pointer)).fill(arrow), '\r'];
}

async function answerTrustGate(child, screenText, pauseMs = 150) {
  const keys = trustGateKeys(screenText);
  for (let i = 0; i < keys.length; i += 1) {
    if (!writeTo(child, keys[i])) return false;
    // Ink reads an arrow and Enter in one chunk as one key; let it repaint.
    if (i < keys.length - 1) await sleep(pauseMs);
  }
  return true;
}

function scrollbackOf(child) {
  try { return typeof child?._ptyScrollback === 'function' ? String(child._ptyScrollback() || '') : ''; } catch { return ''; }
}

async function readScreen(child, raw) {
  try {
    if (typeof child?._ptyRenderedScrollback === 'function') {
      return String(await child._ptyRenderedScrollback() || '').trimEnd();
    }
  } catch { /* the terminal may have exited before its screen was rendered */ }
  return stripTerminalText(raw).trimEnd();
}

function writeTo(child, data) {
  try {
    if (child?._ptyChild && typeof child._ptyChild.write === 'function') { child._ptyChild.write(data); return true; }
    if (typeof child?.write === 'function') { child.write(data); return true; }
  } catch { /* the CLI may have exited */ }
  return false;
}

async function readAnswerFile(path) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch { return { present: false }; }
  try { return { present: true, raw: text, json: JSON.parse(text) }; } catch { return { present: true, raw: text, json: null }; }
}

function closeChild(host, child, reason) {
  if (!child) return;
  try {
    if (typeof host?.killPty === 'function') host.killPty(child, reason);
    else child.kill?.('SIGKILL');
  } catch { /* already gone */ }
}

/**
 * Open the CLI in a terminal, wait until the agent writes `answerPath` (valid
 * JSON) or the timeout passes, then close the CLI. The answer comes from the
 * file only — the screen is kept as a short diagnostic tail, never graded.
 */
export async function runInteractiveCliTurn({
  host = registeredHost, command, args = [], cwd, env = {}, label = 'interactive-cli',
  answerPath, timeoutMs = 900_000, pollMs = 500, isCancelled = null, inheritParentEnv = false,
  idleMs = 0, hasWorktreeChanges = null,
} = {}) {
  const result = {
    route: 'pty', command, args: [...args], answered: false, answer: null, answerRaw: null,
    timedOut: false, cancelled: false, exited: false, exitCode: null, spawnError: null,
    invalidAnswer: false, stalled: false, screenTail: '', trustAnswered: false, fatalScreen: null,
  };
  if (!host) { result.spawnError = Object.assign(new Error(TERMINAL_UNAVAILABLE_REASON), { code: 'PTY_HOST_UNAVAILABLE' }); return result; }
  if (!answerPath) throw new Error('answerPath is required');
  let child;
  try {
    child = await host.spawnPty({ command, args, cwd, env, agentLabel: label, inheritParentEnv });
  } catch (err) {
    result.spawnError = err;
    return result;
  }
  const onExit = (code, signal) => {
    result.exited = true;
    result.exitCode = code ?? null;
    result.signal = signal || null;
  };
  child?.on?.('exit', onExit);
  if (child?.exitCode != null || child?.signalCode) onExit(child.exitCode, child.signalCode);
  let lastProgress = Date.now();
  const deadline = lastProgress + Math.max(1, Number(timeoutMs) || 1);
  let rawScreen = '';
  let screen = '';
  let watchForIdle = idleMs > 0;
  try {
    for (;;) {
      const answer = await readAnswerFile(answerPath);
      if (answer.present && answer.json !== null) {
        result.answered = true;
        result.answer = answer.json;
        result.answerRaw = answer.raw;
        break;
      }
      result.invalidAnswer ||= answer.present;
      if (typeof isCancelled === 'function' && isCancelled()) { result.cancelled = true; break; }
      if (result.exited) break;
      if (Date.now() >= deadline) { result.timedOut = true; break; }
      const raw = scrollbackOf(child);
      if (raw !== rawScreen) {
        rawScreen = raw;
        const next = await readScreen(child, raw);
        if (next !== screen) lastProgress = Date.now();
        screen = next;
      }
      // #8669 — match screens on the RENDERED text. Claude's TUI moves the
      // cursor instead of printing spaces, so the ANSI-stripped raw stream
      // reads "Yes,Itrustthisfolder" and the trust gate was never answered:
      // observed live 2026-12-03, Claude sat on "Quick safety check" until the
      // turn's deadline with no output, the shape of job 131's Claude row.
      const tail = screen.slice(-8000);
      const fatal = fatalScreenOf(tail.slice(-4000));
      if (fatal) { result.fatalScreen = fatal; break; }
      if (!result.trustAnswered && TRUST_GATE_RE.test(tail)) {
        result.trustAnswered = await answerTrustGate(child, tail);
        if (result.trustAnswered) lastProgress = Date.now();
      }
      if (watchForIdle && Date.now() - lastProgress >= idleMs) {
        // A rendered repaint alone is not progress. Consult Git only at the
        // idle boundary, and keep the hard deadline once the agent has edited.
        const changed = hasWorktreeChanges ? await hasWorktreeChanges() : false;
        if (changed === false && raw === scrollbackOf(child) && !result.exited) {
          const latestAnswer = await readAnswerFile(answerPath);
          if (!latestAnswer.present) {
            result.timedOut = result.stalled = true;
            break;
          }
          // Let a valid answer or a partially written file reach the normal
          // answer path on the next poll.
          if (latestAnswer.json === null && result.invalidAnswer) {
            result.timedOut = result.stalled = true;
            break;
          }
        } else if (changed !== false) {
          watchForIdle = false;
        }
      }
      await sleep(pollMs);
    }
  } finally {
    result.invalidAnswer &&= !result.answered;
    if (!result.answered) {
      result.screenTail = (await readScreen(child, scrollbackOf(child))).split('\n').slice(-40).join('\n');
    }
    closeChild(host, child, `${label} turn finished`);
  }
  return result;
}

// ── Warm-ups ────────────────────────────────────────────────────────────────

export const WARMUP_PROVIDERS = Object.freeze(['claude', 'codex', 'gemini']);

/**
 * The warm-up message asks for digits written apart and answered together, so
 * the reply ("4815") can be told from the echoed message ("4 8 1 5") on screen.
 */
export function buildWarmupMessage(baseMessage, digits = String(1000 + Math.floor(Math.random() * 9000))) {
  const spaced = digits.split('').join(' ');
  return { message: `${String(baseMessage || '').replace(/\s+/g, ' ').trim()} Reply with only the digits ${spaced} written together with no spaces.`, expect: digits };
}

/** A warm-up is always an interactive terminal plan: never --print, exec or -p. */
export function buildWarmupPtyPlan(provider, { command, cwd, message, model = null, codexAuthorityArgs = ['--sandbox', 'read-only', '--ask-for-approval', 'never'] } = {}) {
  if (!command) throw new Error('command is required');
  if (!cwd) throw new Error('cwd is required');
  if (provider === 'claude') {
    return { provider, route: 'pty', command, args: [...(model ? ['--model', model] : []), message] };
  }
  if (provider === 'codex') {
    const args = buildCodexInteractiveArgs({ codexCwd: cwd, authorityArgs: codexAuthorityArgs });
    if (model) args.push('--model', model);
    args.push(message);
    return { provider, route: 'pty', command, args };
  }
  if (provider === 'gemini') {
    // agy refuses to pick its own model in a terminal; without one the plain
    // composer is opened and the message goes in as its interactive prompt.
    const args = model
      ? buildAntigravityInteractiveArgs({ cwd, prompt: message, model })
      : ['--add-dir', cwd, '--prompt-interactive', message];
    return { provider, route: 'pty', command, args };
  }
  throw new Error(`Unknown warm-up provider: ${provider}`);
}

/**
 * Run one warm-up turn in a terminal and return an emitter with the
 * ChildProcess-shaped `exit` event the warm-up scheduler already consumes:
 * exit 0 once the reply is on screen, exit 1 when no reply came in time.
 */
export function startInteractiveWarmup({
  host = registeredHost, plan, cwd, env = {}, expect, timeoutMs = 90_000, pollMs = 500, label = 'warmup',
} = {}) {
  const emitter = new EventEmitter();
  emitter.route = 'pty';
  emitter.unref = () => {};
  void (async () => {
    // Let the caller attach its exit/error listeners before anything is emitted.
    await Promise.resolve();
    if (!host) { emitter.emit('error', new Error(TERMINAL_UNAVAILABLE_REASON)); return; }
    let child;
    try {
      child = await host.spawnPty({ command: plan.command, args: plan.args, cwd, env, agentLabel: label, inheritParentEnv: false });
    } catch (err) {
      emitter.emit('error', err);
      return;
    }
    emitter.pid = child?.pid ?? null;
    let exited = false;
    child?.on?.('exit', () => { exited = true; });
    const deadline = Date.now() + timeoutMs;
    let replied = false;
    let trustAnswered = false;
    try {
      while (!exited && Date.now() < deadline) {
        const raw = scrollbackOf(child);
        const screen = stripTerminalText(raw);
        if (expect && screen.includes(String(expect))) { replied = true; break; }
        if (!trustAnswered) {
          // Rendered, not stripped: see #8669 in runInteractiveCliTurn.
          const rendered = (await readScreen(child, raw)).slice(-8000);
          if (TRUST_GATE_RE.test(rendered)) trustAnswered = await answerTrustGate(child, rendered);
        }
        await sleep(pollMs);
      }
    } finally {
      closeChild(host, child, `${label} finished`);
    }
    emitter.emit('exit', replied ? 0 : 1, null);
  })().catch((err) => emitter.emit('error', err));
  return emitter;
}
