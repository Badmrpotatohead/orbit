// ============================================================================
// #8670 — Agentic benchmark preflight: find setup problems before any real run.
// ----------------------------------------------------------------------------
// Every problem in jobs #131–#133 (expired OpenCode Go key, Claude's
// bypass-permissions warning, a verify command 5.1 could not parse) cost a
// full 15-minute run to discover. Before an agentic job spawns real work, each
// distinct row (runner + model) gets a short hidden check through the same
// terminal route and environment the real run uses, all rows in parallel:
//   a) the CLI is found, and its version is recorded;
//   b) it starts in a throwaway directory with a trivial kickoff (write a
//      one-field JSON answer file) using the row's model. Sign-in errors,
//      expired keys, unknown models, trust/consent screens it cannot pass and
//      the #8669 idle signal are named;
//   c) the agent environment runs a grandchild `cmd /d /c node -v` inside the
//      terminal without opening a visible console window, and `cmd` on the
//      agent's PATH is the real %SystemRoot%\System32\cmd.exe (an npm
//      `cmd.cmd`/`cmd.ps1` shim shadowed it on this machine once).
// The spend is one tiny turn per distinct row.
// ============================================================================

import { quotaBlockForRunner } from './benchmark-quota.js';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFile } from './managed-child-process.js';
import { buildAgentCliChildEnv } from './agent-cli-spawn.js';
import { getInteractiveCliPtyHost, stripTerminalText, TERMINAL_UNAVAILABLE_REASON } from './interactive-cli-turn.js';
import { prepareReplaySandbox, replayVerificationEnv } from './benchmark-replay.js';
import { describeOpenCodeKeyProblem } from './opencode-auth-entries.js';
import {
  benchmarkAgyModel, buildAgenticInteractivePlan, describeTerminalScreen, detectAuthMissing,
  runBenchmarkPtyTurn, spawnFailureReason,
} from './benchmark-agentic-executor.js';

// One trivial turn: Claude Haiku answered a one-file kickoff in about 10-20 s
// in the #8669 probes; 60 s leaves room for a cold CLI start.
export const PREFLIGHT_TURN_TIMEOUT_MS = 60_000;
// Shorter than the real run's 90 s (BENCHMARK_PTY_IDLE_MS): this turn has
// nothing to think about, and a working CLI repaints its timer every second.
export const PREFLIGHT_IDLE_MS = 30_000;
const VERSION_TIMEOUT_MS = 15_000;
const CHILD_TIMEOUT_MS = 20_000;

const RUNNER_NAMES = Object.freeze({ claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', grok: 'Grok', agy: 'Gemini (agy)' });
const nameOf = (runner) => RUNNER_NAMES[runner] || runner;

export function preflightRowKey(config = {}) {
  return `${String(config.runner || config.agent || config.provider || '').toLowerCase()}::${String(config.model || '')}`;
}

/** Distinct rows by runner + model; the internal stub runner is never checked. */
export function distinctPreflightRows(configs = []) {
  const rows = new Map();
  for (const config of configs) {
    if (!config || String(config.runner || '').toLowerCase() === 'stub') continue;
    const key = preflightRowKey(config);
    if (!rows.has(key)) rows.set(key, { key, config, labels: [] });
    rows.get(key).labels.push(config.label || config.model);
  }
  return [...rows.values()];
}

// ── Sign-in and model fixes, per CLI ────────────────────────────────────────

export function signInFix(runner, model) {
  if (runner === 'claude') return 'Open a terminal, run `claude`, and sign in with /login (benchmarks use your Claude subscription sign-in).';
  if (runner === 'codex') return 'Run `codex login` in a terminal and sign in again.';
  if (runner === 'opencode') return describeOpenCodeKeyProblem(model);
  if (runner === 'grok') return 'Open `grok` in a terminal and sign in again.';
  if (runner === 'agy') return 'Open `agy` in a terminal and sign in with your Google account again.';
  return `Sign the ${nameOf(runner)} CLI in again.`;
}

function modelFix(runner, model) {
  if (runner === 'claude') return `Use a model id Claude Code accepts, for example claude-sonnet-5-5 or claude-haiku-5-5 (the row asked for "${model}").`;
  if (runner === 'opencode') return `Run \`opencode models\` and use one of the ids it lists as provider/model (the row asked for "${model}").`;
  if (runner === 'codex') return `Use a model id Codex accepts; \`codex\` shows them under /model (the row asked for "${model}").`;
  return `Use a model id the ${nameOf(runner)} CLI accepts (the row asked for "${model}").`;
}

const UNKNOWN_MODEL_RE = /(?:unknown|invalid|unsupported|unrecognized) model|model[^\n]{0,60}(?:not found|does not exist|is not available|not supported|isn't available)|ProviderModelNotFound|model_not_found|issue with the selected model/i;
const SIGN_IN_RE = /please (?:log|sign) in|run \/login|not authenticated|invalid api key|api key (?:has )?expired|token (?:has )?expired|session expired|unauthorized|\b401\b|authentication (?:failed|required)|not logged in/i;
const BYPASS_RE = /Bypass Permissions mode[\s\S]{0,600}Yes, I accept/;
const TRUST_RE = /trust this (?:folder|directory)|do you trust the (?:files|contents)|allow codex to work in this folder/i;
const CONSENT_RE = /(?:accept|agree to) (?:the )?(?:terms|privacy policy|usage policy)|terms of (?:service|use)[\s\S]{0,80}(?:accept|agree)/i;

/** Plain-English verdict for one preflight turn: { ok, code, message, fix }. */
export function classifyPreflightTurn(turn, { runner, model, idleMs = PREFLIGHT_IDLE_MS, timeoutMs = PREFLIGHT_TURN_TIMEOUT_MS } = {}) {
  const who = `The ${nameOf(runner)} CLI`;
  if (!turn) return { ok: false, code: 'not_run', message: `${who} was not started.`, fix: null };
  if (turn.spawnError) {
    const notFound = turn.spawnError.code === 'ENOENT';
    return { ok: false, code: notFound ? 'cli_missing' : turn.spawnError.code === 'PTY_HOST_UNAVAILABLE' ? 'terminal_unavailable' : 'cli_failed_to_start',
      message: notFound ? `${who} could not be found.` : spawnFailureReason(turn.spawnError),
      fix: notFound ? `Install the ${nameOf(runner)} CLI and make sure Orbit can find it on PATH.` : null };
  }
  if (turn.answered) return { ok: true, code: 'answered', message: `${who} answered with ${model}.`, fix: null };
  const screen = String(turn.screenTail || '');
  const recent = screen.split('\n').slice(-25).join('\n');
  if (turn.fatalScreen && /api key/i.test(turn.fatalScreen)) {
    return { ok: false, code: 'auth_expired', message: `${who} stopped at ${turn.fatalScreen}.`, fix: signInFix(runner, model) };
  }
  if ((turn.fatalScreen && /bypass-permissions/i.test(turn.fatalScreen)) || BYPASS_RE.test(recent)) {
    return { ok: false, code: 'bypass_permissions', message: `${who} stopped at its bypass-permissions warning ("Yes, I accept"), which Orbit never answers.`,
      fix: 'Run `claude --dangerously-skip-permissions` once in a terminal and choose "Yes, I accept"; replay runs carry that acceptance with --settings.' };
  }
  if (UNKNOWN_MODEL_RE.test(recent)) {
    return { ok: false, code: 'unknown_model', message: `${who} does not accept the model "${model}".`, fix: modelFix(runner, model) };
  }
  if (SIGN_IN_RE.test(recent) || detectAuthMissing({ stderrText: recent })) {
    return { ok: false, code: 'auth', message: `${who} is not signed in, or its sign-in or key has expired.`, fix: signInFix(runner, model) };
  }
  if (TRUST_RE.test(recent)) {
    return { ok: false, code: 'trust_prompt', message: `${who} stopped at its folder trust prompt and Orbit could not pass it.`,
      fix: `Open the ${nameOf(runner)} CLI once in a terminal and check it starts without questions, then run the check again.` };
  }
  if (CONSENT_RE.test(recent)) {
    return { ok: false, code: 'consent', message: `${who} is waiting for you to accept its terms, which Orbit never does for you.`,
      fix: `Open the ${nameOf(runner)} CLI in a terminal and accept its terms once.` };
  }
  const shown = describeTerminalScreen(screen);
  if (turn.stalled) {
    return { ok: false, code: 'stalled', message: `${who} stopped at ${shown}: its terminal stayed unchanged for ${Math.round(idleMs / 1000)} s without answering.`,
      fix: `Open the ${nameOf(runner)} CLI in a terminal with this model and see what it is waiting for.` };
  }
  if (turn.timedOut) {
    return { ok: false, code: 'timeout', message: `${who} did not answer a one-line request within ${Math.round(timeoutMs / 1000)} s; its terminal last showed ${shown}.`,
      fix: `Open the ${nameOf(runner)} CLI in a terminal with this model and check it responds.` };
  }
  if (turn.invalidAnswer) return { ok: false, code: 'bad_answer', message: `${who} wrote its answer file, but not as JSON.`, fix: null };
  return { ok: false, code: 'exited', message: `${who} closed without answering (exit code ${turn.exitCode ?? 'unavailable'}); its terminal last showed ${shown}.`,
    fix: `Open the ${nameOf(runner)} CLI in a terminal with this model and read the error it prints.` };
}

// ── CLI version ─────────────────────────────────────────────────────────────

export async function readCliVersion(command, { exec = execFile, env = process.env } = {}) {
  if (!command) return null;
  const isScript = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
  const file = isScript ? join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : command;
  const args = isScript ? ['/d', '/s', '/c', `""${command}" --version"`] : ['--version'];
  return new Promise((resolve) => {
    try {
      exec(file, args, { timeout: VERSION_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', ...(isScript ? { windowsVerbatimArguments: true } : {}) },
        (error, stdout, stderr) => {
          const line = stripTerminalText(`${stdout || ''}\n${stderr || ''}`).split('\n').map(text => text.trim()).find(Boolean);
          resolve(line ? line.slice(0, 120) : null);
        });
    } catch { resolve(null); }
  });
}

// ── Windows `cmd` shadowing (#8670 part 6) ──────────────────────────────────

/**
 * What `cmd` resolves to on the agent's PATH. cmd.exe and PowerShell search
 * PATH directory by directory; within one directory PowerShell also runs
 * cmd.ps1. Returns { expected, resolvesTo, shims: [paths before the real one], ok }.
 */
export function resolveCmdOnAgentPath(env = {}, { exists = existsSync, systemRoot = env.SystemRoot || process.env.SystemRoot || 'C:\\Windows' } = {}) {
  const expected = join(systemRoot, 'System32', 'cmd.exe');
  const exts = [...new Set([...String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => ext.toLowerCase()), '.ps1'])];
  const shims = [];
  let resolvesTo = null;
  for (const dir of String(env.PATH || env.Path || '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, `cmd${ext}`);
      let present = false;
      try { present = exists(candidate); } catch { present = false; }
      if (!present) continue;
      if (candidate.toLowerCase() === expected.toLowerCase()) { resolvesTo = candidate; break; }
      shims.push(candidate);
    }
    if (resolvesTo) break;
  }
  return { expected, resolvesTo: shims[0] || resolvesTo, shims, ok: shims.length === 0 };
}

export function describeCmdShadowing(result) {
  if (!result || result.ok) return null;
  return `\`cmd\` on the agent's PATH resolves to ${result.shims[0]}, not ${result.expected}${result.shims.length > 1 ? ` (also: ${result.shims.slice(1).join(', ')})` : ''}. `
    + 'An agent that runs `cmd /c ...` starts that shim instead, which launches Node and can pop up console windows. '
    + 'It usually comes from a globally installed npm package; uninstall or rename that package\'s `cmd` command. Orbit did not change it.';
}

const powershell51 = () => join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** Console hosts started with -Embedding are the visible windows #8665 measured. */
function listEmbeddingConsoleHosts({ exec = execFile } = {}) {
  return new Promise((resolve) => {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='WindowsTerminal.exe' OR Name='OpenConsole.exe'\" | Where-Object CommandLine -Match '-Embedding' | Select-Object -ExpandProperty ProcessId";
    try {
      exec(powershell51(), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15_000, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => resolve(error ? null : String(stdout || '').trim().split(/\s+/).filter(Boolean)));
    } catch { resolve(null); }
  });
}

/**
 * #8665's grandchild test, run in the agent's environment without a model
 * turn: inside the terminal, node starts `%ComSpec% /d /c node -v` with piped
 * output, the way a CLI's shell tool does.
 */
export async function checkAgentChildCommand({ host = getInteractiveCliPtyHost(), env = {}, cwd = tmpdir(), timeoutMs = CHILD_TIMEOUT_MS, exec = execFile, exists = existsSync } = {}) {
  const result = { ok: false, ran: false, nodeVersion: null, comSpec: env.ComSpec || null, cmd: null, newWindows: null, problems: [], warnings: [] };
  if (process.platform === 'win32') {
    result.cmd = resolveCmdOnAgentPath(env, { exists });
    const shadow = describeCmdShadowing(result.cmd);
    if (shadow) result.warnings.push({ code: 'cmd_shadowed', message: shadow });
    if (env.ComSpec && env.ComSpec.toLowerCase() !== result.cmd.expected.toLowerCase()) {
      result.warnings.push({ code: 'comspec', message: `ComSpec in the agent environment is ${env.ComSpec}, not ${result.cmd.expected}.` });
    }
  }
  if (!host) {
    result.problems.push({ code: 'terminal_unavailable', message: TERMINAL_UNAVAILABLE_REASON, fix: null });
    return result;
  }
  const before = process.platform === 'win32' ? await listEmbeddingConsoleHosts({ exec }) : null;
  const script = process.platform === 'win32'
    ? "const r=require('node:child_process').spawnSync(process.env.ComSpec||'cmd.exe',['/d','/c','node -v'],{encoding:'utf8'});console.log('grandchild='+r.status+':'+String(r.stdout||'').trim());process.exitCode=r.status??1"
    : "const r=require('node:child_process').spawnSync('/bin/sh',['-c','node -v'],{encoding:'utf8'});console.log('grandchild='+r.status+':'+String(r.stdout||'').trim());process.exitCode=r.status??1";
  let child;
  let output = '';
  try {
    child = await host.spawnPty({ command: 'node', args: ['-e', script], cwd, env, agentLabel: 'benchmark-preflight-child', inheritParentEnv: false });
    const exited = new Promise((resolve) => {
      if (child?.exitCode != null) { resolve(); return; }
      child?.on?.('exit', () => resolve());
    });
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, timeoutMs))]);
    output = stripTerminalText(typeof child?._ptyScrollback === 'function' ? child._ptyScrollback() : '');
  } catch (error) {
    result.problems.push({ code: 'child_spawn_failed', message: `The agent environment could not start node in a terminal (${error?.code || error?.message || 'unknown error'}).`, fix: 'Make sure Node.js is installed and on PATH.' });
    return result;
  } finally {
    try { if (typeof host.killPty === 'function') host.killPty(child, 'benchmark preflight child check finished'); } catch { /* already gone */ }
  }
  result.ran = true;
  const match = output.match(/grandchild=(-?\d+|null):(v\d+\.\d+\.\d+)?/);
  result.nodeVersion = match?.[2] || null;
  if (!match || match[1] !== '0' || !result.nodeVersion) {
    result.problems.push({ code: 'grandchild_failed', message: `Inside the agent's terminal, \`cmd /d /c node -v\` did not return a Node version (${match ? `exit ${match[1]}` : 'no output'}).`,
      fix: 'Check that node is on the PATH Orbit gives agents and that cmd.exe runs normally.' });
  }
  if (before) {
    const after = await listEmbeddingConsoleHosts({ exec });
    if (after) {
      const seen = new Set(before);
      result.newWindows = after.filter(pid => !seen.has(pid)).length;
      if (result.newWindows > 0) {
        result.problems.push({ code: 'visible_window', message: `Running \`cmd /c node -v\` from the agent environment opened ${result.newWindows} visible console window(s).`,
          fix: 'Check the `cmd` resolution above; a shim that relaunches Node is the usual cause.' });
      }
    }
  }
  result.ok = result.problems.length === 0;
  return result;
}

// ── One row ─────────────────────────────────────────────────────────────────

async function rowTurn(config, { type, replay, projectRoot, memtraceCondition, deps }) {
  const runner = String(config.runner || '').toLowerCase();
  const proseOnly = type === 'prose';
  const directory = await mkdtemp(join(tmpdir(), 'orbit-benchmark-preflight-'));
  let replaySandbox = null;
  try {
    const tmpDir = join(directory, '.orbit', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const answerPath = join(tmpDir, 'preflight-answer.json');
    let runnerEnv = { ...(config.agentEnv || {}) };
    if (proseOnly && runner === 'opencode') {
      await writeFile(join(directory, 'opencode.json'), JSON.stringify({ instructions: [], mcp: {}, permission: { edit: 'allow', bash: 'deny', webfetch: 'deny' } }));
      runnerEnv = { OPENCODE_CONFIG: join(directory, 'opencode.json'), OPENCODE_CONFIG_DIR: directory, XDG_CONFIG_HOME: directory };
    }
    if (proseOnly && runner === 'grok') {
      await mkdir(join(directory, '.grok'), { recursive: true });
      await copyFile(join(homedir(), '.grok', 'auth.json'), join(directory, '.grok', 'auth.json')).catch(() => {});
      await writeFile(join(directory, '.grok', 'config.toml'), '[compat.claude]\nmcps = false\n[compat.cursor]\nmcps = false\n');
      runnerEnv = { GROK_HOME: join(directory, '.grok'), USERPROFILE: directory, HOME: directory, GROK_CLAUDE_MCPS_ENABLED: '0', GROK_CURSOR_MCPS_ENABLED: '0' };
    }
    if (!proseOnly && replay) {
      replaySandbox = await (deps.prepareReplaySandbox || prepareReplaySandbox)({ runner });
      runnerEnv = { ...runnerEnv, ...replayVerificationEnv(replay, projectRoot), ...replaySandbox.env };
    }
    const kickoff = `This is a setup check. Create the file ${answerPath} holding a JSON object with one field named ok set to true. Do nothing else and do not read or change any other file.`;
    const resolvedModel = await benchmarkAgyModel(config, deps);
    const plan = buildAgenticInteractivePlan(config, { cwd: directory, kickoff, proseOnly, replaySandbox, resolvedModel });
    const env = buildAgentCliChildEnv({ mode: 'benchmark', env: { ...runnerEnv, ...(plan.env || {}) }, memtraceCondition: proseOnly || replay ? 'off' : memtraceCondition });
    const started = Date.now();
    const turn = await runBenchmarkPtyTurn({ plan, cwd: directory, env, answerPath,
      deps: { ...deps, ptyIdleMs: deps.preflightIdleMs ?? PREFLIGHT_IDLE_MS },
      timeoutMs: deps.preflightTimeoutMs ?? PREFLIGHT_TURN_TIMEOUT_MS,
      hasWorktreeChanges: async () => false,
      label: `benchmark-preflight-${runner}` });
    return { turn, env, durationMs: Date.now() - started, directory };
  } finally {
    if (replaySandbox) await replaySandbox.cleanup().catch(() => {});
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

export async function preflightRow(row, ctx = {}) {
  const { config, key, labels } = row;
  const runner = String(config.runner || '').toLowerCase();
  const deps = ctx.deps || {};
  const host = deps.ptyHost || getInteractiveCliPtyHost();
  const report = { key, runner, model: config.model, labels, ok: false,
    cli: { found: false, path: null, version: null }, turn: null, childCommand: null, problems: [], warnings: [] };
  const started = Date.now();
  if (!host) {
    report.problems.push({ code: 'terminal_unavailable', message: TERMINAL_UNAVAILABLE_REASON, fix: 'Run the check from the Orbit app, which provides the terminal.' });
    report.durationMs = Date.now() - started;
    return report;
  }
  let command = config.command || runner;
  if (typeof host.resolveCommand === 'function') command = await host.resolveCommand(runner, config.command || runner);
  if (!command) {
    report.problems.push({ code: 'cli_missing', message: `The ${nameOf(runner)} CLI could not be found.`, fix: `Install the ${nameOf(runner)} CLI and make sure Orbit can find it on PATH.` });
    report.durationMs = Date.now() - started;
    return report;
  }
  report.cli = { found: true, path: command, version: await (deps.readCliVersion || readCliVersion)(command) };
  // #8683 — a subscription Orbit already knows is used up fails the row here,
  // instead of a terminal that stops at the usage-limit screen mid-run.
  if (typeof deps.readQuota === 'function') {
    let block = null;
    try { block = quotaBlockForRunner(runner, deps.readQuota()); } catch { block = null; }
    if (block) {
      report.quota = block;
      report.problems.push({ code: 'quota_exhausted', message: block.message, fix: 'Run this row after the quota resets, or start the job with runPassingRows: true to run the other rows now.' });
      report.durationMs = Date.now() - started;
      return report;
    }
  }
  const [turnResult, child] = await Promise.all([
    (deps.preflightTurn || rowTurn)(config, { ...ctx, deps: { ...deps, ptyHost: host } }).catch(error => ({ error })),
    (ctx.childCheck || (() => null))(config),
  ]);
  if (turnResult?.error) {
    report.problems.push({ code: 'preflight_error', message: `Orbit could not run the check: ${String(turnResult.error?.message || turnResult.error)}`, fix: null });
  } else {
    const verdict = classifyPreflightTurn(turnResult.turn, { runner, model: config.model,
      idleMs: deps.preflightIdleMs ?? PREFLIGHT_IDLE_MS, timeoutMs: deps.preflightTimeoutMs ?? PREFLIGHT_TURN_TIMEOUT_MS });
    report.turn = { ok: verdict.ok, code: verdict.code, durationMs: turnResult.durationMs ?? null,
      screen: verdict.ok ? null : describeTerminalScreen(turnResult.turn?.screenTail),
      trustPromptAnswered: !!turnResult.turn?.trustAnswered };
    if (!verdict.ok) report.problems.push({ code: verdict.code, message: verdict.message, fix: verdict.fix });
  }
  if (child) {
    report.childCommand = { ok: child.ok, nodeVersion: child.nodeVersion, newWindows: child.newWindows,
      cmdResolvesTo: child.cmd?.resolvesTo ?? null, cmdShims: child.cmd?.shims ?? [] };
    report.problems.push(...child.problems);
    report.warnings.push(...child.warnings);
  }
  report.ok = report.problems.length === 0;
  report.durationMs = Date.now() - started;
  return report;
}

/** "OpenCode opencode-go/glm-5.1: <message> Fix: <fix>" */
export function describePreflightRow(row) {
  const head = `${nameOf(row.runner)} ${row.model}`;
  if (row.ok) {
    return `${head}: ready${row.cli?.version ? ` (${row.cli.version})` : ''}${row.turn?.durationMs != null ? `, answered in ${Math.max(1, Math.round(row.turn.durationMs / 1000))} s` : ''}.`;
  }
  return `${head}: ${row.problems.map(problem => `${problem.message}${problem.fix ? ` Fix: ${problem.fix}` : ''}`).join(' ')}`;
}

/**
 * #8680 — at most this many preflight terminals at once. The unbounded
 * Promise.all started all 9 rows of jobs 144/145/146 (9 CLI terminals plus the
 * child-command check, 21:25:26-35 local); within 20 s the server's event loop
 * stopped for 45 s and the freeze capture itself timed out, and all three jobs
 * froze in preflight. Every 3-row job that day (147, 150, 152, 153, 155)
 * passed its preflight, so 3 is the largest concurrency observed safe. The
 * cause of the 45 s block is not proven; this bounds the burst, it does not
 * explain it.
 */
export const PREFLIGHT_MAX_CONCURRENT_ROWS = 3;

async function mapWithLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/**
 * Check every distinct row, PREFLIGHT_MAX_CONCURRENT_ROWS at a time.
 * @returns {Promise<{ ok, checkedAt, durationMs, rows, passingKeys, failingKeys, summary }>}
 */
export async function runAgenticPreflight({ configs = [], type = 'code', replay = null, projectRoot = null, memtraceCondition = 'off', deps = {} } = {}) {
  const started = Date.now();
  const rows = distinctPreflightRows(configs);
  const host = deps.ptyHost || getInteractiveCliPtyHost();
  // One child-command check per distinct agent environment (PATH + ComSpec):
  // window counting is machine-wide, so concurrent checks would blur it.
  const childChecks = new Map();
  let childChain = Promise.resolve();
  const childCheck = (config) => {
    if (deps.skipChildCheck) return null;
    const env = buildAgentCliChildEnv({ mode: 'benchmark', env: { ...(config.agentEnv || {}) }, memtraceCondition });
    const id = `${env.PATH || env.Path || ''}|${env.ComSpec || ''}`;
    if (!childChecks.has(id)) {
      const next = childChain.then(() => (deps.checkAgentChildCommand || checkAgentChildCommand)({ host, env }));
      childChain = next.catch(() => {});
      childChecks.set(id, next);
    }
    return childChecks.get(id);
  };
  const limit = Number(deps.preflightConcurrency) > 0 ? Number(deps.preflightConcurrency) : PREFLIGHT_MAX_CONCURRENT_ROWS;
  const reports = await mapWithLimit(rows, limit, row => preflightRow(row, { type, replay, projectRoot, memtraceCondition, deps, childCheck }));
  const passingKeys = reports.filter(row => row.ok).map(row => row.key);
  const failingKeys = reports.filter(row => !row.ok).map(row => row.key);
  const summary = reports.map(describePreflightRow);
  const warnings = [...new Set(reports.flatMap(row => row.warnings.map(warning => warning.message)))];
  return { ok: failingKeys.length === 0, checkedAt: new Date().toISOString(), durationMs: Date.now() - started,
    rows: reports, passingKeys, failingKeys, summary, warnings };
}

export function formatPreflightFailure(report, { runPassingRowsHint = true } = {}) {
  const failing = report.rows.filter(row => !row.ok);
  const lines = [`Setup check stopped this job before any model ran: ${failing.length} of ${report.rows.length} row${report.rows.length === 1 ? '' : 's'} failed.`,
    ...failing.map(row => `- ${describePreflightRow(row)}`)];
  if (runPassingRowsHint && report.passingKeys.length) lines.push('To run only the rows that passed, start the job again with runPassingRows: true.');
  return lines.join('\n');
}

// ── Job gate: replay self-check + row preflight, before any unit spawns ─────

/**
 * The replay's stored self-check when it is current and passed; otherwise a
 * fresh check (never-checked or changed replays are checked automatically).
 */
export async function ensureReplaySelfCheck(replay, { project, projectRoot, deps = {}, force = false } = {}) {
  const checks = await import('./benchmark-replay-check.js');
  const read = deps.readReplaySelfCheck || checks.readReplaySelfCheck;
  const run = deps.runReplaySelfCheck || checks.runReplaySelfCheck;
  const stored = force ? null : await read(replay, { project });
  if (stored && !stored.stale && stored.ok) return { ...stored, fromStore: true };
  return run(replay, { project, projectRoot });
}

/**
 * @returns {Promise<{ ok, reason, skipKeys: Set<string>, report: { replayCheck, preflight } }>}
 */
export async function runAgenticJobGate({ job, norm, projectRoot, memtraceCondition = 'off', deps = {} } = {}) {
  const { normalizeReplay } = await import('./benchmark-replay.js');
  let replay = null;
  try { replay = normalizeReplay(norm.tasks?.[0] || {}); } catch { replay = null; }
  if (replay && !replay.hidden_tests?.length) replay = null;
  const replayInput = replay ? { ...norm.tasks[0], ...replay, replay_id: replay.replay_id || job?.config?.replay_id || norm.tasks[0]?.id, project: job?.project } : null;
  const [replayCheck, preflight] = await Promise.all([
    replayInput
      ? ensureReplaySelfCheck(replayInput, { project: job?.project, projectRoot, deps })
        .catch(error => ({ ok: false, reason: `Orbit could not self-check replay ${replayInput.replay_id}: ${String(error?.message || error)}` }))
      : null,
    runAgenticPreflight({ configs: norm.configs, type: norm.type === 'prose' ? 'prose' : 'code', replay, projectRoot, memtraceCondition, deps }),
  ]);
  const report = { replayCheck, preflight };
  if (replayCheck && !replayCheck.ok) {
    return { ok: false, reason: `Replay self-check failed, so no model was run. ${replayCheck.reason}`, skipKeys: new Set(), report };
  }
  if (preflight.ok) return { ok: true, reason: null, skipKeys: new Set(), report };
  const runPassingRows = job?.config?.preflight?.runPassingRows === true || deps.runPassingRows === true;
  if (runPassingRows && preflight.passingKeys.length) {
    return { ok: true, reason: formatPreflightFailure(preflight, { runPassingRowsHint: false }), skipKeys: new Set(preflight.failingKeys), report };
  }
  return { ok: false, reason: formatPreflightFailure(preflight), skipKeys: new Set(), report };
}
