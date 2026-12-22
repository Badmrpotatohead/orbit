// ============================================================================
// Benchmark Mode Phase 2B — INTERNAL agentic executor path (#4471)
// ----------------------------------------------------------------------------
// Implements agentic benchmark execution behind the internal runner guard:
// public creation validates mode=agentic rows, then the server routes those
// jobs through this proven path with __internalAgenticTestPath: true. Direct
// calls to this module still throw without that flag.
//
// Per run: create worktree → build the (quote-normalized) Phase-1 task prompt
// with the agent-runner wrapper → spawn the agent CLI in the worktree via the
// #4470 spawn seam (mode 'benchmark': allowlisted env, queue markers stripped)
// → stream stdout through claude-stream-normalizer into a byte/event-capped
// transcript → hard-kill on timeout or cancellation → ALWAYS capture the tree
// diff, verification output, static health, transcript, and terminal reason
// BEFORE the worktree is cleaned, on success and failure. Results come from
// the tree diff whether or not the agent committed — worktree commits are
// discarded artifacts.
//
// State mapping uses ONLY schema enum values: the shared outcomes plus the
// agentic-only TOOL_LOOP_EXHAUSTION / COMPLETION_WITH_RETRIES. API_ERROR is
// never produced here.
// ============================================================================

import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { copyFile, mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { spawn } from './managed-child-process.js';
import { createBenchmarkWorktree, cleanupBenchmarkWorktree } from './queue.js';
import { defaultRunGitAsync } from './worktree-run-isolation.js';
import { buildTaskPrompt } from './benchmark-apply.js';
import { recordVerificationEvidence, runVerification } from './benchmark-verify.js';
import { computeStaticHealthAsync } from './benchmark-static.js';
import { AGENTIC_SETUP_RETRY_LIMIT, detectUsageLimitScreen, isRetryableSetupFailure } from './benchmark-quota.js';
import { emptyStaticHealth, RUN_OUTCOMES, toSpecFailureMode } from './benchmark-schema.js';
import { scanBenchmarkDiffForSecrets } from './benchmark-review-foundation.js';
import { scanBenchmarkTextForSecrets } from './benchmark-review-foundation.js';
import { redactFeedbackText } from './feedback-report.js';
import {
  prepareAgentCliSpawn, spawnAgentCli, buildClaudePrintArgs, buildCodexExecArgs,
  buildOpenCodeArgs, buildGrokArgs, openCodeEffortConfigContent, buildAntigravityPrintArgs, buildAntigravityInteractiveArgs,
  buildCodexInteractiveArgs, buildAgentCliChildEnv, resolveGeminiLoginType,
} from './agent-cli-spawn.js';
import { getInteractiveCliPtyHost, runInteractiveCliTurn, TERMINAL_UNAVAILABLE_REASON } from './interactive-cli-turn.js';
import { VENDOR_DEFAULT_MODEL_IDS } from './apollo-model-catalog.js';
import { ensureGrokRegisteredTrust } from './agent-pretrust.js';
import { adapterAuthority, mergeOpenCodeRuntimePermission } from './harness-permissions.js';
import { resolveAgyModelForLaunch } from './antigravity-model-resolution.js';
import { loadBenchmarkImageArtifacts } from './benchmark-artifacts.js';
import { writeDurableRawResponseArtifact, writeRawResponseArtifact, durableRawResponseKey } from './benchmark-executor.js';
import { benchmarkRawResponsesDir } from './paths.js';
import { normalizeClaudeStreamJsonLine } from './claude-stream-normalizer.js';
import { normalizeConfig } from './benchmark-executor.js';
import { assembleResults } from './benchmark-results.js';
import { benchmarkRunnerPriceProvider } from './benchmark-model-resolver.js';
import { readAgyBenchmarkConversationId } from './benchmark-run-usage.js';
import { describeOpenCodeKeyProblem } from './opencode-auth-entries.js';
import { unlinkNodeModulesLinks } from './benchmark-replay-check.js';
import { normalizeReplay, installHiddenTests, prepareReplaySandbox, resolveReplayCodexEntry, replayVerificationEnv, listSavedReplays } from './benchmark-replay.js';
import {
  getBenchmarkJob, ownsBenchmarkExecution, markJobFailed, saveJobRuns, completeJob,
  isJobCancelRequested, normalizeBenchmarkContextMode, normalizeBenchmarkMemtraceCondition,
} from './benchmark-store.js';

// ── Guard discipline (#4471 task 1) ────────────────────────────────────────
// The ONLY way to reach agentic execution. Production code never sets this.
export function requireInternalAgenticAccess(deps) {
  if (!deps || deps.__internalAgenticTestPath !== true) {
    throw new Error(
      'Agentic benchmark execution is not publicly enabled (#4471 Phase 2B): '
      + 'this path is reachable only with the internal test flag.',
    );
  }
}

export function validateBenchmarkDryRun(mode, dryRun) {
  if (dryRun === true && String(mode).trim().toLowerCase() === 'agentic') {
    throw Object.assign(new Error('dryRun is not supported for agentic benchmarks'), { statusCode: 400 });
  }
}

// ── Defaults ────────────────────────────────────────────────────────────────
export const AGENTIC_DEFAULTS = Object.freeze({
  maxParallel: 2,               // concurrent agent sessions (API runs keep full parallelism)
  timeoutMs: 900_000,           // 15 min hard-kill
  transcriptMaxBytes: 262_144,  // 256 KiB of stored events per run
  transcriptMaxEvents: 2_000,
  cancelPollMs: 200,
  stderrMaxBytes: 16_384,
  diffMaxBytes: 524_288,        // 512 KiB stored diff per run
});

/** Normalize the agentic knobs out of a job config (snake/camel accepted). */
export function normalizeAgenticOptions(config = {}) {
  const c = config || {};
  const num = (v, d, min = 1) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : d;
  };
  return {
    maxParallel: num(c.agentic_max_parallel ?? c.agenticMaxParallel, AGENTIC_DEFAULTS.maxParallel),
    timeoutMs: num(c.agentic_timeout_ms ?? c.agenticTimeoutMs, AGENTIC_DEFAULTS.timeoutMs),
    transcriptMaxBytes: num(c.transcript_max_bytes ?? c.transcriptMaxBytes, AGENTIC_DEFAULTS.transcriptMaxBytes),
    transcriptMaxEvents: num(c.transcript_max_events ?? c.transcriptMaxEvents, AGENTIC_DEFAULTS.transcriptMaxEvents),
    cancelPollMs: num(c.cancel_poll_ms ?? c.cancelPollMs, AGENTIC_DEFAULTS.cancelPollMs, 10),
    diffMaxBytes: num(c.diff_max_bytes ?? c.diffMaxBytes, AGENTIC_DEFAULTS.diffMaxBytes),
  };
}

// ── Prompt (#4471 task 2) ───────────────────────────────────────────────────
// Byte-equivalent to Phase 1's buildTaskPrompt output, except: curly quotes
// normalized to ASCII for shell delivery, plus the agent-runner wrapper.

/** Normalize typographic quotes to ASCII (safe for argv/shell delivery). */
export function normalizeAsciiQuotes(text) {
  return String(text ?? '')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"');
}

export const AGENTIC_RUNNER_WRAPPER = [
  '=== AGENT RUNNER INSTRUCTIONS ===',
  'You are running inside an isolated, disposable git worktree. Edit files',
  'directly in the current working directory to complete the task above.',
  'Do NOT commit, push, or create branches — your work is read from the tree',
  'diff when you exit, and any commits you make are discarded.',
  'Do NOT write completion logs, queue entries, or reports of any kind.',
  'When the task is done, simply exit.',
].join('\n');

// Same replay instructions as the imported standalone harness. Preserve the
// original prompt verbatim and never inject the oracle's verification command.
export const REPLAY_RUNNER_WRAPPER = 'Sandbox replay: you are working in an isolated sandbox copy of the repository, not the real checkout. Implement the task below completely by editing files in this directory and testing locally. Do not push, deploy, set environment variables on any hosting service, call external services, publish, or write completion logs or registrations; skip any such steps in the task and just make the code change. Packages cannot be installed. Plain `node --test <file>` is allowed in this sandbox (the Electron test wrapper is not available). When the code change is done and tested, stop.\n\n--- TASK ---\n';

/**
 * The agentic task prompt: Phase-1 buildTaskPrompt output (quote-normalized)
 * + the agent-runner wrapper. Replays preserve the original task verbatim.
 */
export function buildAgenticTaskPrompt(task) {
  if (task?.base_commit) return `${REPLAY_RUNNER_WRAPPER}${String(task.prompt || '')}`;
  return `${normalizeAsciiQuotes(buildTaskPrompt(task))}\n\n${AGENTIC_RUNNER_WRAPPER}`;
}

async function defaultWorkspacePromptComposer({ projectPath, prompt, projectSlug, runner }) {
  const mod = await import('./server.js');
  return mod.applyAgentPreamble({}, projectPath, prompt, projectSlug, {
    isCodeSession: true,
    contextClassification: 'queued',
    runner,
  });
}

export async function composeAgenticSpawnPrompt({
  task,
  contextMode = 'workspace',
  projectRoot,
  projectSlug = null,
  runner = null,
  workspaceComposer = null,
} = {}) {
  const taskPrompt = buildAgenticTaskPrompt(task);
  const mode = normalizeBenchmarkContextMode(contextMode);
  if (mode === 'clean') return taskPrompt;
  const compose = workspaceComposer || defaultWorkspacePromptComposer;
  return compose({ projectPath: projectRoot, prompt: taskPrompt, projectSlug, runner });
}

// ── Spawn plan ──────────────────────────────────────────────────────────────

function nativeCodePlan(config, { cwd, prompt, interactive = false }) {
  const runner = config.runner.toLowerCase();
  const authority = adapterAuthority({ runner, posture: 'full-access', boundary: 'workspace-only', interactive, writableRoots: [cwd] });
  const options = { model: config.model, effort: config.effort || null, prompt, interactive, authorityArgs: authority.args };
  const plan = { runner, command: config.command || runner,
    args: runner === 'grok' ? buildGrokArgs(options) : buildOpenCodeArgs(options) };
  if (runner === 'opencode') {
    const permission = mergeOpenCodeRuntimePermission(authority.permission, config.agentEnv?.OPENCODE_PERMISSION ?? process.env.OPENCODE_PERMISSION);
    plan.env = { OPENCODE_PERMISSION: JSON.stringify(permission) };
    if (interactive && config.effort && config.effort !== 'default') {
      plan.env.OPENCODE_CONFIG_CONTENT = openCodeEffortConfigContent({ model: config.model, effort: config.effort,
        existing: config.agentEnv?.OPENCODE_CONFIG_CONTENT ?? null });
    }
    // The Windows full-screen TUI can leave --prompt in the composer.
    // Mini submits it on startup and still uses the signed-in interactive CLI.
    if (interactive && process.platform === 'win32') plan.args.unshift('--mini');
  }
  return interactive ? { ...plan, route: 'pty' } : { ...plan, promptDelivery: 'none' };
}

export async function benchmarkAgyModel(config, deps) {
  if (config.runner !== 'agy') return null;
  const result = await (deps.resolveAgyModel || resolveAgyModelForLaunch)({ model: config.model, effort: config.effort || null });
  if (!result?.ok || !result.id) throw new Error(`agy model resolution failed: ${result?.reason || 'model unavailable'}`);
  return result.id;
}

/**
 * Map a model config onto an agent CLI invocation. 'stub' is the test seam —
 * tests NEVER spawn real agent CLIs.
 */
export function buildAgenticSpawnPlan(config, { worktreePath, prompt, memtraceCondition = 'on', imagePaths = [], imageInput = null, proseOnly = false, resolvedModel = null, replaySandbox = null, geminiLogin = null } = {}) {
  const runner = String(config?.runner || '').toLowerCase();
  const condition = normalizeBenchmarkMemtraceCondition(memtraceCondition, 'on') === 'off' ? 'off' : 'on';
  if (runner === 'codex') {
    if (replaySandbox) return {
      runner, command: process.versions.electron ? 'node' : process.execPath,
      args: [resolveReplayCodexEntry(config.command), ...buildCodexExecArgs({ codexCwd: worktreePath,
        model: config.model || null, reasoningEffort: config.effort || null, memtraceCondition: 'off' }),
        '--ignore-user-config', '--ignore-rules', '-c', 'project_doc_max_bytes=0',
        '-c', 'mcp_servers={}', ...(replaySandbox.mcpDisableArgs || []), '-c', 'features.apps=false', '-c', 'features.plugins=false', prompt],
      promptDelivery: 'none', memtraceCondition: 'off',
    };
    return {
      runner,
      command: config.command || 'codex',
      args: buildCodexExecArgs({
        codexCwd: worktreePath,
        model: config.model || null,
        reasoningEffort: config.effort || null,
        memtraceCondition: condition,
        prompt,
        imagePaths,
        cleanProse: proseOnly,
      }),
      promptDelivery: 'none', // prompt already positional in the codex args
      memtraceCondition: condition,
    };
  }
  if (runner === 'claude') {
    return {
      runner,
      command: config.command || 'claude',
      args: [...buildClaudePrintArgs({ model: config.model || null, effort: config.effort || null, imageInput: proseOnly }),
        ...(replaySandbox ? claudeReplaySandboxArgs(replaySandbox) : [])],
      promptDelivery: proseOnly ? 'none' : 'argv',
      stdinData: proseOnly ? JSON.stringify({ type: 'user', message: { role: 'user', content: [
        { type: 'text', text: prompt },
        ...(imageInput || []).map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })),
      ] } }) + '\n' : null,
      memtraceCondition: condition,
    };
  }
  if (!proseOnly && ['opencode', 'grok'].includes(runner)) return nativeCodePlan(config, { cwd: worktreePath, prompt });
  if (proseOnly && runner === 'opencode') return {
    runner, command: config.command || 'opencode',
    args: buildOpenCodeArgs({ authorityArgs: ['run'], model: config.model, effort: config.effort || null, prompt, imagePaths, proseOnly: true }),
    promptDelivery: 'none', memtraceCondition: 'off',
  };
  if (proseOnly && runner === 'grok') return {
    runner, command: config.command || 'grok',
    args: buildGrokArgs({ model: config.model, effort: config.effort || null, promptJson: JSON.stringify([
      { type: 'text', text: prompt },
      ...(imageInput || []).map((image) => ({ type: 'image', mimeType: image.mediaType, data: image.data })),
    ]), proseOnly: true }),
    promptDelivery: 'none', memtraceCondition: 'off',
  };
  if (runner === 'agy') return {
    runner, command: config.command || 'agy',
    args: buildAntigravityPrintArgs({ cwd: worktreePath, prompt, model: resolvedModel, imagePath: imagePaths[0] || null, proseOnly, agent: proseOnly ? 'benchmark-photo' : null, geminiLogin }),
    promptDelivery: 'none', memtraceCondition: 'off',
  };
  if (runner === 'stub') {
    if (!config.command) throw new Error('stub runner requires an explicit command');
    return {
      runner,
      command: config.command,
      args: Array.isArray(config.agentArgs) ? [...config.agentArgs] : [],
      promptDelivery: 'argv',
      memtraceCondition: condition,
    };
  }
  throw new Error(`Unknown agentic runner: ${config?.runner || '(missing)'}`);
}

/**
 * #8679 — what the launch actually carried for the row's effort. Every runner
 * gets the effort (claude --effort, codex model_reasoning_effort, grok
 * --reasoning-effort, opencode --variant or its build agent's variant, agy
 * through the resolved model id); a launch that does not carry it is recorded
 * as skipped instead of silently running at the CLI's default.
 */
export function describeAgenticEffort(config, plan, { resolvedModel = null } = {}) {
  const effort = config?.effort;
  if (!effort || effort === 'default' || !plan) return {};
  const runner = String(plan.runner || config?.runner || '').toLowerCase();
  const args = Array.isArray(plan.args) ? plan.args.map(String) : [];
  const flagValue = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  let carried = null;
  if (runner === 'claude') carried = flagValue('--effort') && { flag: '--effort', value: flagValue('--effort') };
  else if (runner === 'codex') {
    const setting = args.find((arg) => arg.startsWith('model_reasoning_effort='));
    carried = setting && { config: setting };
  } else if (runner === 'grok') carried = flagValue('--reasoning-effort') && { flag: '--reasoning-effort', value: flagValue('--reasoning-effort') };
  else if (runner === 'opencode') {
    if (flagValue('--variant')) carried = { flag: '--variant', value: flagValue('--variant') };
    else {
      try {
        const variant = JSON.parse(plan.env?.OPENCODE_CONFIG_CONTENT || '{}')?.agent?.build?.variant;
        if (variant) carried = { env: 'OPENCODE_CONFIG_CONTENT', agent: 'build', variant };
      } catch { carried = null; }
    }
  } else if (runner === 'agy') carried = resolvedModel ? { resolvedModel } : null;
  else if (runner === 'stub') return {};
  return carried
    ? { effortRequestApplied: true, effortRequested: String(effort), effortRequestParams: { runner, ...carried } }
    : { effortRequestApplied: false, effortRequested: String(effort), effortSkipReason: `the ${runner || 'unknown'} launch does not carry an effort setting` };
}

// ── Route: terminal on a subscription login, headless only on an API key (#8632) ──
// On a subscription login Orbit drives the real CLI in a terminal (the quota
// probe's PTY helper) and the agent writes its answer to a known file. The
// headless builders above remain only for a runner configured with an API key
// whose key actually reaches the child. Claude never qualifies: the benchmark
// environment always strips ANTHROPIC_API_KEY.

export const BENCHMARK_ANSWER_RELATIVE_PATH = '.orbit/tmp/benchmark-answer.json';
export const BENCHMARK_PROMPT_RELATIVE_PATH = '.orbit/tmp/benchmark-prompt.md';

const RUNNER_API_KEY_ENV = Object.freeze({
  claude: Object.freeze([]),
  codex: Object.freeze(['OPENAI_API_KEY', 'CODEX_API_KEY']),
  grok: Object.freeze(['XAI_API_KEY', 'GROK_API_KEY']),
  opencode: Object.freeze(['OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'ANTHROPIC_API_KEY']),
});

export function isApiKeyAuthMode(authMode) {
  return ['api', 'api_key', 'apikey'].includes(String(authMode || '').trim().toLowerCase());
}

/** 'headless' only for an API-key config whose key reaches the child env; otherwise 'pty'. */
export function selectBenchmarkRoute(config, childEnv = {}) {
  const runner = String(config?.runner || '').toLowerCase();
  if (runner === 'stub') return 'headless'; // test seam: never a real agent CLI
  if (!isApiKeyAuthMode(config?.authMode)) return 'pty';
  if (runner === 'agy') return resolveGeminiLoginType(childEnv) === 'api_key' ? 'headless' : 'pty';
  const keys = RUNNER_API_KEY_ENV[runner] || [];
  return keys.some((key) => String(childEnv?.[key] || '').trim()) ? 'headless' : 'pty';
}

/** One-line opening message: argv-safe (no quotes, no newlines). */
export function buildBenchmarkKickoff({ promptPath, answerPath, proseOnly = false, imagePaths = [] } = {}) {
  const images = imagePaths.length
    ? ` Open these image files with your file reading tool before answering: ${imagePaths.join(', ')}.`
    : '';
  const finish = proseOnly
    ? `When you have your final answer, write it to ${answerPath} as a JSON object with one string field named answer that holds your complete answer text. Do not create or change any other file.`
    : `When the task is done, write ${answerPath} as a JSON object with a boolean field named done set to true and a string field named summary describing what you changed. Do not commit.`;
  return `Read the benchmark task in ${promptPath} and ${proseOnly ? 'answer it' : 'complete it by editing files in the current directory'}.${images} ${finish} Write that file last; Orbit closes this terminal as soon as it appears.`
    .replace(/["\r\n]+/g, ' ');
}

/** Interactive (terminal) launch for a benchmark run: never --print, exec, run or -p. */
export function buildAgenticInteractivePlan(config, { cwd, kickoff, proseOnly = false, resolvedModel = null, replaySandbox = null } = {}) {
  const runner = String(config?.runner || '').toLowerCase();
  if (!cwd) throw new Error('cwd is required');
  if (!kickoff) throw new Error('kickoff is required');
  if (runner === 'claude') {
    return {
      runner, route: 'pty', command: config.command || 'claude',
      args: ['--dangerously-skip-permissions', '--model', config.model || VENDOR_DEFAULT_MODEL_IDS.anthropic,
        ...(config.effort && config.effort !== 'default' ? ['--effort', config.effort] : []),
        ...(proseOnly ? ['--strict-mcp-config'] : []),
        ...(replaySandbox ? claudeReplaySandboxArgs(replaySandbox) : []),
        kickoff],
    };
  }
  if (runner === 'codex') {
    const interactive = buildCodexInteractiveArgs({
      codexCwd: cwd,
      authorityArgs: proseOnly ? ['--sandbox', 'workspace-write', '--ask-for-approval', 'never'] : ['--yolo'],
    });
    const tail = [
      ...(replaySandbox ? ['-c', 'mcp_servers={}', ...(replaySandbox.mcpDisableArgs || []), '-c', 'features.apps=false', '-c', 'features.plugins=false'] : []),
      ...(config.effort ? ['-c', `model_reasoning_effort="${config.effort}"`] : []),
      ...(config.model ? ['--model', config.model] : []),
      kickoff,
    ];
    if (replaySandbox) {
      // Replays run Codex's JS entry under node, exactly as the headless replay did.
      return { runner, route: 'pty', resolved: true, command: process.versions.electron ? 'node' : process.execPath,
        args: [resolveReplayCodexEntry(config.command), ...interactive, ...tail] };
    }
    return { runner, route: 'pty', command: config.command || 'codex', args: [...interactive, ...tail] };
  }
  if (!proseOnly && ['opencode', 'grok'].includes(runner)) return nativeCodePlan(config, { cwd, prompt: kickoff, interactive: true });
  if (proseOnly && runner === 'grok') {
    return { runner, route: 'pty', command: config.command || 'grok',
      args: buildGrokArgs({ authorityArgs: ['--always-approve'], model: config.model, effort: config.effort || null, prompt: kickoff, interactive: true }) };
  }
  if (proseOnly && runner === 'opencode') {
    return { runner, route: 'pty', command: config.command || 'opencode',
      args: buildOpenCodeArgs({ model: config.model, prompt: kickoff, interactive: true }),
      ...(config.effort && config.effort !== 'default' ? { env: { OPENCODE_CONFIG_CONTENT: openCodeEffortConfigContent({ model: config.model, effort: config.effort,
        existing: config.agentEnv?.OPENCODE_CONFIG_CONTENT ?? null }) } } : {}) };
  }
  if (runner === 'agy') {
    return { runner, route: 'pty', command: config.command || 'agy',
      args: buildAntigravityInteractiveArgs({ cwd, prompt: kickoff, model: resolvedModel }) };
  }
  throw new Error(`Unknown agentic runner: ${config?.runner || '(missing)'}`);
}

// #8670 — `--setting-sources project,local` skips user settings, and with them the
// user's acceptance of bypass-permissions mode (skipDangerousModePermissionPrompt).
// Benchmark job #133's Sonnet row then stopped at "WARNING: Claude Code running in
// Bypass Permissions mode ... No, exit / Yes, I accept" until the 90 s stall
// detector ended it. The sandbox carries its own settings file that records the
// acceptance; Orbit never presses "accept" and user settings stay unloaded.
export function claudeReplaySandboxArgs(replaySandbox) {
  return ['--strict-mcp-config', '--mcp-config', replaySandbox.mcp, '--setting-sources', 'project,local',
    ...(replaySandbox.claudeSettings ? ['--settings', replaySandbox.claudeSettings] : [])];
}

// A subscription CLI must use its own sign-in: an API key in the environment
// would bill the key instead.
const SUBSCRIPTION_STRIPPED_KEYS = Object.freeze({
  claude: Object.freeze(['ANTHROPIC_API_KEY']),
  codex: Object.freeze(['OPENAI_API_KEY', 'CODEX_API_KEY']),
  agy: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI']),
});

// 90 s: job 131's Claude and OpenCode rows sat 15 minutes (918 586 ms and
// 916 933 ms) with no file changed; Claude's working screen repaints its timer
// every second, so a genuinely working agent never stays unchanged this long.
export const BENCHMARK_PTY_IDLE_MS = 90_000;

/** Resolve the command and run one terminal turn; the answer is read from the file. */
export async function runBenchmarkPtyTurn({ plan, cwd, env, answerPath, deps, timeoutMs, label, hasWorktreeChanges }) {
  const unavailable = (error) => ({ route: 'pty', answered: false, spawnError: error, timedOut: false,
    cancelled: false, exited: false, exitCode: null, screenTail: '' });
  const host = deps.ptyHost || getInteractiveCliPtyHost();
  if (!host) return unavailable(Object.assign(new Error(TERMINAL_UNAVAILABLE_REASON), { code: 'PTY_HOST_UNAVAILABLE' }));
  let command = plan.command;
  if (!plan.resolved && typeof host.resolveCommand === 'function') {
    command = await host.resolveCommand(plan.runner, command);
    if (!command) return unavailable(Object.assign(new Error(`${plan.runner} CLI not found`), { code: 'ENOENT' }));
  }
  const childEnv = { ...env };
  for (const key of SUBSCRIPTION_STRIPPED_KEYS[plan.runner] || []) delete childEnv[key];
  // Replace the 15-minute wait for a static, empty run (job 131, rows 1004/1005).
  // Only a code run has a worktree to consult; a prose run keeps the hard limit.
  const idleMs = hasWorktreeChanges ? (deps.ptyIdleMs ?? BENCHMARK_PTY_IDLE_MS) : 0;
  const turn = await runInteractiveCliTurn({ host, command, args: plan.args, cwd, env: childEnv, label, answerPath,
    timeoutMs, isCancelled: deps.isCancelled, pollMs: deps.ptyPollMs || 500, idleMs, hasWorktreeChanges });
  return { ...turn, idleMs, commandPath: command, cwd };
}

async function hasBenchmarkWorktreeChanges(cwd, baseCommit, runGit) {
  const paths = ['--', '.', `:(exclude,top)${BENCHMARK_PROMPT_RELATIVE_PATH}`, `:(exclude,top)${BENCHMARK_ANSWER_RELATIVE_PATH}`];
  const [tracked, untracked] = await Promise.all([
    runGit(cwd, ['diff', '--name-only', '--no-ext-diff', baseCommit, ...paths], { timeout: 5_000 }),
    runGit(cwd, ['ls-files', '--others', '--exclude-standard', ...paths], { timeout: 5_000 }),
  ]);
  // A Git error leaves the worktree state unknown, so keep the hard timeout.
  return !tracked.ok || !untracked.ok || !!(tracked.stdout?.trim() || untracked.stdout?.trim());
}

async function removeBenchmarkTurnFiles(cwd, paths) {
  for (const path of paths) await rm(path, { force: true }).catch(() => {});
  // Leave nothing of the turn in the tree diff; directories that still hold
  // project files are not empty, so rmdir leaves them alone.
  for (const dir of [join(cwd, '.orbit', 'tmp'), join(cwd, '.orbit')]) await rmdir(dir).catch(() => {});
}

function ptyTurnToAgentResult(turn) {
  return {
    exitCode: turn.answered ? 0 : (turn.exitCode && turn.exitCode !== 0 ? turn.exitCode : (turn.exited ? 1 : null)),
    signal: turn.signal || null, timedOut: !!turn.timedOut, cancelled: !!turn.cancelled, spawnError: turn.spawnError || null,
    // Used in memory for sign-in detection and redacted diagnostics.
    commandPath: turn.commandPath, cwd: turn.cwd,
    stderrText: String(turn.screenTail || ''),
  };
}

// Project arbitrary tool output onto fixed diagnostic labels. Prompts, tool
// arguments, file content and credential fragments never enter the artifact.
const diagnosticLabels = /0x800700e8|CreateProcess failed|File not found|access denied|command not found|not recognized|unauthorized|authentication required|permission denied|out of memory|SQLITE_BUSY|SQLITE_CORRUPT|run_terminal_command|run_command|node -v/gi;
function diagnosticTranscript(text) {
  return Array.from(String(text || '').matchAll(diagnosticLabels), match => match[0].toLowerCase());
}

const terminalScreens = [
  // #8683 — job 152's Gemini rows: "⚠ Individual quota reached. ... Resets in 3h59m2s."
  [/quota (?:reached|exceeded|exhausted)|limit (?:reached|exceeded)|hit (?:your|the) (?:usage |rate )?limit|out of (?:credits|quota)/i, 'a usage-limit message'],
  [/This API key has expired/i, 'an expired API key error'],
  [/bypass permissions mode|yes, i accept|bypass-permissions confirmation/i, 'the bypass-permissions confirmation'],
  [/select (?:a )?model|model picker|choose (?:a )?model/i, 'the model picker'],
  [/select (?:a )?provider|choose (?:a )?provider|connect (?:a )?provider/i, 'the provider picker'],
  [/sign in|log in|authentication required/i, 'the sign-in screen'],
  [/trust this (?:folder|directory)|do you trust the (?:files|contents)/i, 'the workspace trust prompt'],
  [/ask anything|type a message/i, 'the prompt composer'],
  [/esc interrupt|esc to interrupt/i, 'the running session'],
];

const RUNNER_NAMES = Object.freeze({ claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', grok: 'Grok', agy: 'Gemini (agy)' });
function runnerName(runner) {
  return RUNNER_NAMES[String(runner || '').toLowerCase()] || String(runner || 'agent');
}

/** Plain-English name for what the terminal shows; the newest line that names a screen wins. */
export function describeTerminalScreen(screen) {
  const lines = String(screen || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const caption = terminalScreens.find(([pattern]) => pattern.test(lines[i]))?.[1];
    if (caption) return caption;
  }
  return diagnosticTranscript(screen)[0]
    || (String(screen || '').trim() ? 'an unrecognized terminal screen' : 'a blank terminal');
}

function usageLimitReason(runner, limit) {
  return `The ${runnerName(runner)} subscription hit its usage limit ("${limit.line}"), so the run stopped before it finished.`
    + `${limit.resetsIn ? ` The limit resets in ${limit.resetsIn}.` : ''} Run this row again after the reset.`;
}

/** #8683 — a terminal turn that stopped at a usage-limit screen is quota_exhausted, not a stall. */
export function applyUsageLimitOutcome(record, turn, runner) {
  if (!turn || turn.answered) return false;
  const limit = detectUsageLimitScreen(turn.screenTail);
  if (!limit) return false;
  record.outcome = RUN_OUTCOMES.API_ERROR;
  record.failureMode = toSpecFailureMode(record.outcome);
  record.runReason = 'quota_exhausted';
  record.usageLimit = limit;
  record.terminalReason = usageLimitReason(runner, limit);
  record.error = record.terminalReason;
  return true;
}

function stalledPtyReason(turn, runner, idleMs = 0) {
  const quiet = idleMs > 0 ? ` for ${Math.max(1, Math.round(idleMs / 1000))} s` : '';
  return `The ${runnerName(runner)} CLI stopped at ${describeTerminalScreen(turn.screenTail)}: its terminal stayed unchanged${quiet} and no worktree files changed.`;
}

/** #8670 — name the OpenCode auth.json entry a model reads (never its value). */
export function openCodeKeyHint(runner, model) {
  if (String(runner || '').toLowerCase() !== 'opencode') return '';
  try { return ' ' + describeOpenCodeKeyProblem(model); } catch { return ''; }
}

function fatalScreenReason(turn, runner, model) {
  const fix = /api key/i.test(turn.fatalScreen || '')
    ? ` Replace the ${runnerName(runner)} API key (or sign the CLI in again) and re-run.${openCodeKeyHint(runner, model)}`
    : /bypass-permissions/i.test(turn.fatalScreen || '')
      ? ' Orbit never accepts that warning for you. Run `claude --dangerously-skip-permissions` once in a terminal and choose "Yes, I accept"; Claude saves that in your user settings. Replay runs, which skip user settings, pass the same acceptance with --settings.'
      : '';
  return `The ${runnerName(runner)} CLI stopped at ${turn.fatalScreen}, so the agent could not work.${fix}`;
}

function timedOutPtyReason(turn, runner, timeoutMs) {
  const mins = Math.max(1, Math.round((timeoutMs || 0) / 60_000));
  return `The ${runnerName(runner)} agent ran past the ${mins}-minute time limit and was stopped; its terminal last showed ${describeTerminalScreen(turn.screenTail)}.`;
}

/** The plain-English reason for a terminal turn that ended without an answer, or null. */
function ptyTurnReason(turn, runner, { failureClass, timeoutMs, idleMs, model } = {}) {
  if (!turn || turn.spawnError || turn.answered) return null;
  const limit = detectUsageLimitScreen(turn.screenTail);
  if (limit) return usageLimitReason(runner, limit);
  if (turn.fatalScreen) return fatalScreenReason(turn, runner, model);
  if (turn.stalled) return stalledPtyReason(turn, runner, idleMs);
  if (turn.timedOut && !turn.cancelled) return timedOutPtyReason(turn, runner, timeoutMs);
  if (failureClass === 'nonzero_exit') return ptyNoAnswerReason(turn, runner);
  return null;
}

export function spawnFailureReason(error) {
  if (error.code === 'PTY_HOST_UNAVAILABLE') return TERMINAL_UNAVAILABLE_REASON;
  if (error.code === 'ENOENT') return 'The agent executable could not be found, so the agent never started.';
  const reason = diagnosticTranscript(error.message)[0] || (/^[A-Z][A-Z_0-9]+$/.test(error.code) ? error.code : 'process creation failed');
  return `The agent could not start (${reason}).`;
}

const knownEvents = new Set(['system', 'assistant', 'user', 'result', 'tool_use', 'tool_result', 'message', 'error']);
function recordRunDiagnostics(record, result, route, events = []) {
  const transcript = events.map(event => knownEvents.has(event.type) ? event.type : '[redacted event]');
  transcript.push(...diagnosticTranscript(result.stderrText));
  record.artifacts = [{ kind: 'agent-transcript', route, transcript,
    ...(route === 'pty' ? { answered: !!result.answered } : {}),
    exitCode: result.exitCode, signal: result.signal ?? null,
    spawnFailure: result.spawnError ? spawnFailureReason(result.spawnError) : null,
    ...(result.spawnError ? { spawnFailureDetails: {
      code: redactFeedbackText(String(result.spawnError.code ?? '')) || null,
      errno: typeof result.spawnError.errno === 'number' ? result.spawnError.errno : redactFeedbackText(String(result.spawnError.errno ?? '')) || null,
      syscall: redactFeedbackText(String(result.spawnError.syscall ?? '')) || null,
      commandPath: redactFeedbackText(String(result.spawnError.path || result.commandPath || '')) || null,
      cwd: redactFeedbackText(String(result.cwd || '')) || null,
    } } : {}),
    timedOut: !!result.timedOut, cancelled: !!result.cancelled }];
  if (route === 'pty' && !result.answered) {
    // #8669 — a failed run must explain itself without its worktree, so keep
    // the last 40 screen lines as text. Secrets, tokens and user-home paths go
    // through the same redaction as verification output (#8665's diagnostic
    // labels alone left every line "[redacted]", which explained nothing).
    record.artifacts[0].screenTail = redactedScreenTail(result.stderrText);
    record.artifacts[0].screen = result.stderrText ? describeTerminalScreen(result.stderrText) : null;
  }
}

export const SCREEN_TAIL_LINES = 40;
export function redactedScreenTail(text, maxLines = SCREEN_TAIL_LINES) {
  if (!text) return [];
  return redactFeedbackText(String(text)).replace(/\s+$/, '').split('\n').slice(-maxLines)
    .map(line => line.replace(/\s+$/, '').slice(0, 400));
}

function ptyNoAnswerReason(turn, runner) {
  if (turn.invalidAnswer) return `The ${runnerName(runner)} agent wrote its answer file, but it was not valid JSON.`;
  return `The ${runnerName(runner)} agent closed its terminal without writing its answer file (exit code ${turn.exitCode ?? 'unavailable'}${turn.signal ? `, signal ${turn.signal}` : ''}).`;
}

// ── Terminal reasons (#4471 task 8) — plain English, per failure class ─────

export const AGENTIC_FAILURE_CLASSES = Object.freeze([
  'timeout', 'killed', 'runner_missing', 'auth_missing', 'nonzero_exit', 'tool_loop_exhaustion',
]);

export function agenticTerminalReason(failureClass, ctx = {}) {
  const runner = ctx.runner || 'agent';
  switch (failureClass) {
    case 'timeout': {
      const mins = Math.max(1, Math.round((ctx.timeoutMs || 0) / 60_000));
      return `The agent ran past the ${mins}-minute time limit and was stopped.`;
    }
    case 'killed':
      return 'The benchmark was cancelled, so the agent process was stopped and its worktree removed.';
    case 'runner_missing':
      return `The ${runner} CLI could not be found on this machine, so the agent never started.`;
    case 'auth_missing':
      return `The ${runner} CLI is not signed in, so the agent could not authenticate. Sign the CLI in and re-run.`;
    case 'nonzero_exit':
      return `The agent exited with code ${ctx.exitCode ?? 'unknown'} before finishing the task.`;
    case 'tool_loop_exhaustion':
      return 'The agent used up its maximum tool-call turns without finishing the task.';
    default:
      return `The agent run failed (${failureClass || 'unknown reason'}).`;
  }
}

// ── Transcript capture (#4471 task 7) ───────────────────────────────────────
// Streams stdout lines through the EXISTING claude-stream-normalizer (codex
// events pass through by their existing JSON shape, claudeLike=false). Storage
// is capped by bytes AND events; totals keep counting so transcriptBytes is
// the true observed size. Never stores unbounded stdout.

const TOOL_LOOP_SUBTYPE_RE = /max[\s_-]?turns|turn[\s_-]?limit/i;

function eventSignalsToolLoopExhaustion(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.type === 'result' && TOOL_LOOP_SUBTYPE_RE.test(String(event.subtype || ''))) return true;
  if (event.type === 'turn_limit_reached') return true;
  if (event.type === 'error' && TOOL_LOOP_SUBTYPE_RE.test(String(event.message || event.error || ''))) return true;
  return false;
}

export function createTranscriptCollector({ maxBytes, maxEvents } = {}) {
  const capBytes = Number(maxBytes) > 0 ? Number(maxBytes) : AGENTIC_DEFAULTS.transcriptMaxBytes;
  const capEvents = Number(maxEvents) > 0 ? Number(maxEvents) : AGENTIC_DEFAULTS.transcriptMaxEvents;
  const events = [];
  let pending = '';
  let totalBytes = 0;
  let storedBytes = 0;
  let truncated = false;
  let droppedEvents = 0;
  let toolLoopExhausted = false;

  const takeLine = (line) => {
    const bytes = Buffer.byteLength(line, 'utf8');
    totalBytes += bytes;
    const parsed = normalizeClaudeStreamJsonLine(line);
    if (!parsed.ok) return; // non-JSON noise is counted in bytes, never stored
    if (eventSignalsToolLoopExhaustion(parsed.event)) toolLoopExhausted = true;
    if (truncated || events.length >= capEvents || storedBytes + parsed.bytes > capBytes) {
      truncated = true;
      droppedEvents++;
      return;
    }
    events.push(parsed.event);
    storedBytes += parsed.bytes;
  };

  return {
    ingest(chunk) {
      pending += chunk.toString('utf8');
      let idx;
      while ((idx = pending.indexOf('\n')) !== -1) {
        takeLine(pending.slice(0, idx).replace(/\r$/, ''));
        pending = pending.slice(idx + 1);
      }
    },
    finish() {
      if (pending.trim()) takeLine(pending);
      pending = '';
      return {
        events,
        eventCount: events.length,
        droppedEvents,
        transcriptBytes: totalBytes,
        transcriptTruncated: truncated,
        toolLoopExhausted,
      };
    },
  };
}

// ── Auth-missing detection ──────────────────────────────────────────────────

const AUTH_MISSING_RE = /not logged in|login required|please run .{0,40}login|no api key|invalid api key|api key not found|api key has expired|unauthorized|authentication (?:failed|required)/i;

export function detectAuthMissing({ stderrText = '', events = [] } = {}) {
  if (AUTH_MISSING_RE.test(String(stderrText || ''))) return true;
  for (const ev of events) {
    const text = ev?.type === 'error'
      ? String(ev.message || ev.error || '')
      : (ev?.type === 'result' ? String(ev.result || ev.error || '') : '');
    if (text && AUTH_MISSING_RE.test(text)) return true;
  }
  return false;
}

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function extractUsageObject(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    input: nonNegInt(value.input_tokens ?? value.inputTokens ?? value.prompt_tokens ?? value.input),
    output: nonNegInt(value.output_tokens ?? value.outputTokens ?? value.completion_tokens ?? value.output),
    cacheRead: nonNegInt(value.cache_read_input_tokens ?? value.cache_read_tokens ?? value.cached_input_tokens ?? value.cacheReadInputTokens ?? value.cache?.read),
  };
}

function addUsage(total, usage) {
  if (!usage) return;
  total.input += usage.input;
  total.output += usage.output;
  total.cacheRead += usage.cacheRead;
}

export function extractAgenticTranscriptUsage(events = []) {
  const total = { input: 0, output: 0, cacheRead: 0 };
  for (const event of Array.isArray(events) ? events : []) {
    addUsage(total, extractUsageObject(event?.message?.usage));
    addUsage(total, extractUsageObject(event?.usage));
    addUsage(total, extractUsageObject(event?.info?.last_token_usage));
    addUsage(total, extractUsageObject(event?.last_token_usage));
    addUsage(total, extractUsageObject(event?.event?.message?.usage));
    addUsage(total, extractUsageObject(event?.event?.usage));
    addUsage(total, extractUsageObject(event?.part?.tokens));
    addUsage(total, extractUsageObject(event?.data?.usage));
    addUsage(total, extractUsageObject(event?.result?.usage));
  }
  return total.input || total.output || total.cacheRead ? total : null;
}

// ── Child process lifecycle: timeout hard-kill + cancellation (#4471 5) ────

export function hardKillChild(child) {
  if (!child) return;
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  if (process.platform === 'win32' && child.pid) {
    try {
      const taskkill = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      taskkill.on('error', () => {});
    } catch { /* best effort tree kill */ }
  }
}

function runAgentChild(spawnConfig, {
  timeoutMs, isCancelled, cancelPollMs, spawnImpl, killImpl, collector, stderrMaxBytes,
}) {
  return new Promise((resolve) => {
    const kill = killImpl || hardKillChild;
    let child;
    try {
      child = spawnAgentCli(spawnConfig, spawnImpl);
      if (spawnConfig.stdinData != null) child.stdin?.end(spawnConfig.stdinData);
      else child.stdin?.end();
    } catch (err) {
      resolve({ exitCode: null, signal: null, timedOut: false, cancelled: false, spawnError: err, stderrText: '' });
      return;
    }

    let stderrText = '';
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let spawnError = null;
    const stderrCap = Number(stderrMaxBytes) > 0 ? Number(stderrMaxBytes) : AGENTIC_DEFAULTS.stderrMaxBytes;

    child.stdout?.on('data', (d) => { try { collector.ingest(d); } catch { /* capture never crashes the run */ } });
    child.stderr?.on('data', (d) => {
      if (stderrText.length < stderrCap) stderrText += d.toString('utf8').slice(0, stderrCap - stderrText.length);
    });

    const timer = setTimeout(() => { timedOut = true; kill(child); }, timeoutMs);
    const canceller = typeof isCancelled === 'function'
      ? setInterval(() => {
          if (isCancelled()) { cancelled = true; clearInterval(canceller); kill(child); }
        }, cancelPollMs || AGENTIC_DEFAULTS.cancelPollMs)
      : null;

    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (canceller) clearInterval(canceller);
      resolve({ exitCode: exitCode ?? null, signal: signal ?? null, timedOut, cancelled, spawnError, stderrText });
    };
    child.on('error', (err) => { spawnError = err; finish(null, null); });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

const GROK_ARGV_LIMIT = 30_000; // Windows CreateProcess is limited to about 32K UTF-16 code units.

/** Grok's image is in argv, so use a bounded JPEG and fail instead of truncating. */
export async function fitGrokImagesForArgv(images, prompt, model, { limit = GROK_ARGV_LIMIT } = {}) {
  if (!images.length) return { images: [], deliveredBytes: 0 };
  for (const width of [1024, 768, 576, 432, 320, 240, 160]) {
    for (const quality of [80, 65, 50, 35]) {
      const encoded = await Promise.all(images.map(async (image) => {
        const bytes = await sharp(Buffer.from(image.data, 'base64'))
          .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality }).toBuffer();
        return { mediaType: 'image/jpeg', data: bytes.toString('base64'), bytes: bytes.length };
      }));
      const args = buildGrokArgs({ model, promptJson: JSON.stringify([
        { type: 'text', text: prompt },
        ...encoded.map(({ mediaType, data }) => ({ type: 'image', mimeType: mediaType, data })),
      ]), proseOnly: true });
      // JSON quoting overcounts the Windows escaping of quotes/backslashes,
      // leaving headroom beneath CreateProcess's roughly 32K limit.
      const argvChars = 'grok'.length + args.reduce((n, arg) => n + JSON.stringify(String(arg)).length + 1, 0);
      if (argvChars <= limit) return { images: encoded, deliveredBytes: encoded.reduce((n, i) => n + i.bytes, 0), argvChars };
    }
  }
  throw new Error('Grok image could not fit the Windows command-line limit without further quality loss');
}

function finalTextFromEvents(events, runner) {
  const candidates = [];
  const deltas = [];
  for (const event of events) {
    if (runner === 'claude' && event.type === 'result' && typeof event.result === 'string') candidates.push(event.result);
    if (runner === 'agy' && event.event === 'result' && typeof event.result?.response === 'string') candidates.push(event.result.response);
    if (runner === 'codex' && event.type === 'item.completed' && event.item?.type === 'agent_message') candidates.push(event.item.text);
    if (runner === 'opencode' && event.type === 'text' && typeof event.part?.text === 'string') candidates.push(event.part.text);
    if (runner === 'grok') {
      const message = event.message || event;
      if (['message', 'assistant'].includes(event.type) && (message.role === 'assistant' || event.type === 'assistant')) {
        const content = message.content;
        if (typeof content === 'string') candidates.push(content);
        else if (Array.isArray(content)) candidates.push(content.filter((part) => part?.type === 'text').map((part) => part.text || '').join(''));
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') deltas.push(event.delta.text);
    }
  }
  const parts = candidates.filter((v) => typeof v === 'string' && v.length);
  if (runner === 'grok') return parts.at(-1) || deltas.join('');
  if (runner === 'opencode') return parts.join('');
  return parts.at(-1) || '';
}

const AGY_IMAGE_READ_TOOLS = new Set(['read_file', 'view_file']);
const agyOpenedPath = (args) => args.Path || args.AbsolutePath || args.absolutePath || args.path || null;

/** Agy image reads are authoritative only when its file-read tool uses the exact staged path. */
export function agyReadExactImage(events, expectedPaths) {
  const opened = [];
  const otherTools = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.step_type === 'tool') {
      const name = node.tool_name || node.tool_info?.name;
      if (!AGY_IMAGE_READ_TOOLS.has(name)) otherTools.push(name || 'unknown');
      if (node.state === 'DONE') {
        if (AGY_IMAGE_READ_TOOLS.has(name)) opened.push(agyOpenedPath(node.tool_info?.parameters || {}));
      }
      return;
    }
    const toolName = node.toolName || (node.type === 'tool_use' || node.toolCall ? node.name : null);
    if (toolName && !AGY_IMAGE_READ_TOOLS.has(toolName)) otherTools.push(toolName);
    if (AGY_IMAGE_READ_TOOLS.has(node.name) || AGY_IMAGE_READ_TOOLS.has(node.toolName)) {
      opened.push(agyOpenedPath(node.args || node.input || node.arguments || {}));
    }
    for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value);
  };
  for (const event of events) visit(event);
  return otherTools.length === 0 && opened.length === expectedPaths.length
    && opened.every((path) => expectedPaths.includes(path))
    && expectedPaths.every((path) => opened.includes(path));
}

/** Prose run on a subscription login: terminal turn, answer read from the answer file. */
async function finishProsePtyRun({ unit, deps, record, directory, images, runnerEnv }) {
  const { config, task } = unit;
  const tmpDir = join(directory, '.orbit', 'tmp');
  await mkdir(tmpDir, { recursive: true });
  const imagePaths = [];
  for (let i = 0; i < images.length; i++) {
    const ext = images[i].mediaType === 'image/png' ? 'png' : images[i].mediaType === 'image/webp' ? 'webp' : 'jpg';
    const path = join(tmpDir, `benchmark-image-${i + 1}.${ext}`);
    await writeFile(path, Buffer.from(images[i].data, 'base64'), { flag: 'wx' });
    imagePaths.push(path);
  }
  record.deliveredImageBytes = images.reduce((n, image) => n + Buffer.from(image.data, 'base64').length, 0);
  if (config.runner === 'grok') {
    const isolatedHome = join(directory, '.grok');
    await mkdir(isolatedHome, { recursive: true });
    await copyFile(join(homedir(), '.grok', 'auth.json'), join(isolatedHome, 'auth.json'));
    await writeFile(join(isolatedHome, 'config.toml'), '[compat.claude]\nmcps = false\n[compat.cursor]\nmcps = false\n', { flag: 'wx' });
  }
  if (config.runner === 'opencode') {
    // The agent must be able to read the task and write its answer file; nothing else.
    await writeFile(join(directory, 'opencode.json'), JSON.stringify({ instructions: [], mcp: {},
      permission: { edit: 'allow', bash: 'deny', webfetch: 'deny' } }), { flag: 'wx' });
  }
  const resolvedModel = await benchmarkAgyModel(config, deps);
  const promptPath = join(directory, BENCHMARK_PROMPT_RELATIVE_PATH);
  const answerPath = join(directory, BENCHMARK_ANSWER_RELATIVE_PATH);
  await writeFile(promptPath, String(task.prompt || ''), { flag: 'wx' });
  const kickoff = buildBenchmarkKickoff({ promptPath, answerPath, proseOnly: true, imagePaths });
  const plan = buildAgenticInteractivePlan(config, { cwd: directory, kickoff, proseOnly: true, resolvedModel });
  Object.assign(record, describeAgenticEffort(config, plan, { resolvedModel }));
  const childStart = Date.now();
  const turn = await runBenchmarkPtyTurn({ plan, cwd: directory,
    env: buildAgentCliChildEnv({ mode: 'benchmark', env: { ...runnerEnv, ...(plan.env || {}) }, memtraceCondition: 'off' }),
    answerPath, deps, timeoutMs: deps.agentic.timeoutMs, label: `benchmark-${plan.runner}` });
  record.timingMs.agent = Date.now() - childStart;
  const result = ptyTurnToAgentResult(turn);
  recordRunDiagnostics(record, { ...result, cwd: directory, commandPath: turn.commandPath || plan.command, exitCode: turn.exitCode, answered: turn.answered }, 'pty');
  const events = record.artifacts[0].transcript;
  record.transcript = { events, eventCount: events.length, route: 'pty' };
  record.egress = { usage: { input: 0, output: 0, cacheRead: 0 }, costUSD: null, costStatus: 'unavailable',
    subscription: true, imputedUSD: null, usageSource: null };
  record.agent = { runner: plan.runner, route: 'pty', exitCode: turn.exitCode, signal: result.signal,
    timedOut: result.timedOut, cancelled: result.cancelled,
    spawnError: result.spawnError ? spawnFailureReason(result.spawnError) : null,
    stderrPreview: '', imageRoute: imagePaths.length ? 'file-open' : null, answerFile: BENCHMARK_ANSWER_RELATIVE_PATH,
    trustPromptAnswered: !!turn.trustAnswered };
  const classification = classifyAgenticOutcome({ ...result, toolLoopExhausted: false,
    authMissing: detectAuthMissing({ stderrText: result.stderrText }), hasVerifyCmd: false });
  record.outcome = classification.outcome;
  if (classification.failureClass && applyUsageLimitOutcome(record, turn, plan.runner)) return record;
  if (classification.failureClass) {
    throw new Error(ptyTurnReason(turn, plan.runner, { failureClass: classification.failureClass, timeoutMs: deps.agentic.timeoutMs, model: config.model })
      || (turn.spawnError ? spawnFailureReason(turn.spawnError)
        : agenticTerminalReason(classification.failureClass, { runner: plan.runner, exitCode: result.exitCode, timeoutMs: deps.agentic.timeoutMs })));
  }
  const answer = typeof turn.answer?.answer === 'string' ? turn.answer.answer : '';
  if (!answer.trim()) throw new Error(`${plan.runner} wrote its answer file without an answer field`);
  record._responseText = answer;
  record.visibleChars = Array.from(answer).length;
  record.rawResponse = writeRawResponseArtifact(directory, answer);
  if (!deps.deferResponseArchive) {
    const durable = writeDurableRawResponseArtifact(deps.durableRawResponsesDir || benchmarkRawResponsesDir, answer, {
      key: durableRawResponseKey(unit), jobId: unit.jobId, runId: unit.benchmarkRunId ?? null,
    });
    record.rawResponse.durableKey = durable.key;
    record.rawResponse.durableRelativePath = durable.relativePath;
  }
  record.sec = { ...scanBenchmarkTextForSecrets(answer, 'benchmark-response.raw'), scanned: true, method: 'text' };
  record.runStatus = 'completed';
  return record;
}

async function executeAgenticProseUnit(unit, deps) {
  const { config, task, runIndex } = unit;
  const started = Date.now();
  const directory = await mkdtemp(join(tmpdir(), 'orbit-benchmark-prose-'));
  const record = {
    model: config.model, label: config.label || config.model, provider: config.provider,
    authMode: 'sub', subscription: true, costStatus: 'unavailable',
    contextLoad: 'cold', contextMode: 'clean', memtraceCondition: 'off',
    benchmarkRunId: unit.benchmarkRunId ?? null, taskId: task.id, runIndex,
    type: 'prose', responseFormat: 'raw', egress: null, apply: { ok: null, kind: 'not_applicable', filesChanged: [], error: null },
    verification: null, staticHealth: emptyStaticHealth(), claimed: null,
    sec: { tier: 'none', disqualify: false, findings: [], scanned: false, method: 'text' },
    outcome: RUN_OUTCOMES.HARNESS_FAILURE, timingMs: { agent: 0, verify: 0, static: 0, total: 0 },
    error: null, terminalReason: null, worktreePath: null, diff: '', diffBytes: 0, diffTruncated: false,
  };
  try {
    const images = await loadBenchmarkImageArtifacts({
      jobId: unit.jobId, attachments: deps.norm.attachments, artifactBaseDir: deps.artifactBaseDir,
    });
    const runnerEnv = config.runner === 'opencode' ? {
      OPENCODE_CONFIG: join(directory, 'opencode.json'),
      OPENCODE_CONFIG_DIR: directory,
      XDG_CONFIG_HOME: directory,
    } : config.runner === 'grok' ? {
      GROK_HOME: join(directory, '.grok'),
      USERPROFILE: directory,
      HOME: directory,
      GROK_CLAUDE_MCPS_ENABLED: '0',
      GROK_CURSOR_MCPS_ENABLED: '0',
    } : { ...(config.agentEnv || {}) };
    // #8632 — subscription logins get the real CLI in a terminal; headless only on an API key.
    const route = selectBenchmarkRoute(config, buildAgentCliChildEnv({ mode: 'benchmark', env: runnerEnv, memtraceCondition: 'off' }));
    record.agentRoute = route;
    if (route === 'headless' && isApiKeyAuthMode(config.authMode)) { record.authMode = 'api'; record.subscription = false; }
    if (route === 'pty') return await finishProsePtyRun({ unit, deps, record, directory, images, runnerEnv });
    const imagePaths = [];
    for (let i = 0; i < images.length; i++) {
      const ext = images[i].mediaType === 'image/png' ? 'png' : images[i].mediaType === 'image/webp' ? 'webp' : 'jpg';
      const path = resolve(directory, `image-${i + 1}.${ext}`);
      await writeFile(path, Buffer.from(images[i].data, 'base64'), { flag: 'wx' });
      imagePaths.push(path);
    }
    const openCodeConfig = JSON.stringify({ instructions: [], mcp: {}, tools: { '*': false }, permission: { '*': 'deny' } });
    await writeFile(join(directory, 'opencode.json'), openCodeConfig, { flag: 'wx' });
    if (config.runner === 'grok') {
      const isolatedHome = join(directory, '.grok');
      await mkdir(isolatedHome);
      // Grok keeps subscription sign-in in auth.json. Copy only that file into
      // the disposable home: global MCP/config files never enter this run.
      await copyFile(join(homedir(), '.grok', 'auth.json'), join(isolatedHome, 'auth.json'));
      await writeFile(join(isolatedHome, 'config.toml'), '[compat.claude]\nmcps = false\n[compat.cursor]\nmcps = false\n', { flag: 'wx' });
    }
    if (config.runner === 'agy') {
      const agentDir = join(directory, '.agents', 'agents');
      await mkdir(agentDir, { recursive: true });
      await writeFile(join(agentDir, 'benchmark-photo.md'), [
        '---',
        'name: benchmark-photo',
        'description: Inspect only the staged benchmark image.',
        'tools: [read_file, view_file]',
        'mainAgent: true',
        'subagent: false',
        'mcpServers: []',
        'commandExecutionPolicy: off',
        '---',
        'Open only the exact image path in the user prompt with your file reading tool, then answer in plain text.',
      ].join('\n'), { flag: 'wx' });
    }
    const prompt = String(task.prompt || '');
    let deliveredImages = images;
    let grokDelivery = null;
    if (config.runner === 'grok') {
      grokDelivery = await fitGrokImagesForArgv(images, prompt, config.model);
      deliveredImages = grokDelivery.images;
      record.deliveredImageBytes = grokDelivery.deliveredBytes;
    } else {
      record.deliveredImageBytes = images.reduce((n, image) => n + Buffer.from(image.data, 'base64').length, 0);
    }
    const resolvedModel = await benchmarkAgyModel(config, deps);
    const imagePrompt = config.runner === 'agy' && imagePaths.length
      ? `${prompt}\nOpen exactly this absolute image path with your file reading tool before answering: ${imagePaths.join(', ')}. Do not open another file.`
      : prompt;
    const headlessEnv = config.runner === 'opencode' ? { ...runnerEnv, OPENCODE_CONFIG_CONTENT: openCodeConfig } : runnerEnv;
    const plan = buildAgenticSpawnPlan(config, {
      worktreePath: directory, prompt: imagePrompt, memtraceCondition: 'off',
      imagePaths, imageInput: deliveredImages, proseOnly: true, resolvedModel,
      geminiLogin: resolveGeminiLoginType(buildAgentCliChildEnv({ mode: 'benchmark', env: headlessEnv, memtraceCondition: 'off' })),
    });
    Object.assign(record, describeAgenticEffort(config, plan, { resolvedModel }));
    const spawnConfig = prepareAgentCliSpawn({
      runner: plan.runner, mode: 'benchmark', command: plan.command, args: plan.args,
      cwd: directory, env: headlessEnv,
      memtraceCondition: 'off', prompt: imagePrompt, promptDelivery: plan.promptDelivery,
      stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    spawnConfig.stdinData = plan.stdinData;
    const collector = createTranscriptCollector({ maxBytes: deps.agentic.transcriptMaxBytes, maxEvents: deps.agentic.transcriptMaxEvents });
    const childStart = Date.now();
    const result = await runAgentChild(spawnConfig, {
      timeoutMs: deps.agentic.timeoutMs, isCancelled: deps.isCancelled, cancelPollMs: deps.agentic.cancelPollMs,
      spawnImpl: deps.spawnImpl, killImpl: deps.killImpl, collector, stderrMaxBytes: AGENTIC_DEFAULTS.stderrMaxBytes,
    });
    record.timingMs.agent = Date.now() - childStart;
    const transcript = collector.finish();
    // Input blocks can echo image bytes. Keep the original events in memory for grading only.
    recordRunDiagnostics(record, { ...result, commandPath: spawnConfig.command, cwd: directory }, 'headless', transcript.events);
    record.transcript = { events: record.artifacts[0].transcript, eventCount: transcript.eventCount,
      droppedEvents: transcript.droppedEvents, transcriptBytes: transcript.transcriptBytes,
      transcriptTruncated: transcript.transcriptTruncated };
    const agyResult = plan.runner === 'agy' ? transcript.events.findLast((event) => event.event === 'result') : null;
    const terminalUsage = agyResult?.result?.usage
      || (['claude', 'grok'].includes(plan.runner)
        ? transcript.events.findLast((event) => event.type === 'result' && event.usage)?.usage
        : null);
    const usage = terminalUsage ? extractUsageObject(terminalUsage) : extractAgenticTranscriptUsage(transcript.events);
    record.egress = { usage: usage || { input: 0, output: 0, cacheRead: 0 }, costUSD: null,
      costStatus: 'unavailable', subscription: true, imputedUSD: null,
      usageSource: usage ? 'agentic-transcript' : null };
    record.agent = { runner: plan.runner, exitCode: result.exitCode, signal: result.signal,
      timedOut: result.timedOut, cancelled: result.cancelled,
      spawnError: result.spawnError ? spawnFailureReason(result.spawnError) : null,
      stderrPreview: diagnosticTranscript(result.stderrText).join(' '),
      imageRoute: plan.runner === 'claude' ? 'stream-json-image' : plan.runner === 'agy' ? 'absolute-file-read' : 'cli-image',
      route: 'headless',
    };
    const classification = classifyAgenticOutcome({ ...result, toolLoopExhausted: transcript.toolLoopExhausted,
      authMissing: detectAuthMissing({ stderrText: result.stderrText, events: transcript.events }), hasVerifyCmd: false });
    record.outcome = classification.outcome;
    if (classification.failureClass) throw new Error(agenticTerminalReason(classification.failureClass, {
      runner: plan.runner, exitCode: result.exitCode, timeoutMs: deps.agentic.timeoutMs,
    }));
    if (plan.runner === 'agy' && agyResult?.result?.status !== 'SUCCESS') {
      throw new Error(`agy did not complete successfully: ${agyResult?.result?.error || agyResult?.result?.status || 'missing result event'}`);
    }
    if (plan.runner === 'agy' && imagePaths.length && !agyReadExactImage(transcript.events, imagePaths)) {
      record.runReason = 'image_not_read';
      throw new Error('image_not_read: agy did not open exactly the staged image path with its file read tool');
    }
    const answer = finalTextFromEvents(transcript.events, plan.runner);
    if (!answer) throw new Error(`${plan.runner} did not emit a final answer`);
    record._responseText = answer;
    record.visibleChars = Array.from(answer).length;
    record.rawResponse = writeRawResponseArtifact(directory, answer);
    if (!deps.deferResponseArchive) {
      const durable = writeDurableRawResponseArtifact(deps.durableRawResponsesDir || benchmarkRawResponsesDir, answer, {
        key: durableRawResponseKey(unit), jobId: unit.jobId, runId: unit.benchmarkRunId ?? null,
      });
      record.rawResponse.durableKey = durable.key;
      record.rawResponse.durableRelativePath = durable.relativePath;
    }
    record.sec = { ...scanBenchmarkTextForSecrets(answer, 'benchmark-response.raw'), scanned: true, method: 'text' };
    record.runStatus = 'completed';
    return record;
  } catch (err) {
    if (record.outcome === RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY) record.outcome = RUN_OUTCOMES.HARNESS_FAILURE;
    record.error = String(err?.message || err);
    record.terminalReason = record.error;
    record.runStatus = 'failed';
    return record;
  } finally {
    record.failureMode = toSpecFailureMode(record.outcome);
    record.timingMs.total = Date.now() - started;
    await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 250 });
  }
}

// ── Outcome classification (#4471 task 6) — schema enum values ONLY ────────

export function classifyAgenticOutcome({
  spawnError = null, cancelled = false, timedOut = false, exitCode = null,
  toolLoopExhausted = false, authMissing = false, verification = null, hasVerifyCmd = false,
} = {}) {
  if (spawnError) {
    const missing = spawnError.code === 'ENOENT';
    return { outcome: RUN_OUTCOMES.HARNESS_FAILURE, failureClass: missing ? 'runner_missing' : 'nonzero_exit' };
  }
  if (cancelled) return { outcome: RUN_OUTCOMES.ABANDONED, failureClass: 'killed' };
  if (timedOut) return { outcome: RUN_OUTCOMES.STALLED_TIMEOUT, failureClass: 'timeout' };
  if (toolLoopExhausted) return { outcome: RUN_OUTCOMES.TOOL_LOOP_EXHAUSTION, failureClass: 'tool_loop_exhaustion' };
  if (authMissing) return { outcome: RUN_OUTCOMES.HARNESS_FAILURE, failureClass: 'auth_missing' };
  if (exitCode !== 0) return { outcome: RUN_OUTCOMES.HARD_CRASH, failureClass: 'nonzero_exit' };
  if (!hasVerifyCmd) return { outcome: RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY, failureClass: null };
  if (verification?.timedOut) return { outcome: RUN_OUTCOMES.STALLED_TIMEOUT, failureClass: 'timeout' };
  if (verification?.passed) return { outcome: RUN_OUTCOMES.CLEAN_COMPLETION, failureClass: null };
  return { outcome: RUN_OUTCOMES.VERIFICATION_FAILED, failureClass: null };
}

// ── Diff capture (#4471 task 3) — results come from the tree, not commits ──

/**
 * Capture the full tree diff of a worktree against its base commit. Staging
 * with `git add -A` first means new files AND any commits the agent made are
 * all reflected in one diff against the base — commits are discarded artifacts.
 */
export async function getAgenticWorktreeDiff(worktreePath, baseCommit, { maxBytes, runGit = defaultRunGitAsync } = {}) {
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : AGENTIC_DEFAULTS.diffMaxBytes;
  const staged = await runGit(worktreePath, ['add', '-A'], { timeout: 30_000 });
  if (!staged.ok) throw new Error(`Agent diff staging failed: ${staged.stderr || staged.error?.message}`);
  const r = await runGit(worktreePath, ['diff', '--cached', '--unified=0', '--no-ext-diff', baseCommit], { timeout: 30_000, trimOutput: false, retainFullOutput: true });
  if (!r.ok) throw new Error(`Agent diff capture failed: ${r.stderr || r.error?.message}`);
  if (r.stdoutTruncated) throw new Error('Agent diff capture was truncated by the Git adapter');
  const full = r.stdout || '';
  const diffBytes = Buffer.byteLength(full, 'utf8');
  const diffTruncated = diffBytes > cap;
  return { diff: diffTruncated ? full.slice(0, cap) : full, diffBytes, diffTruncated };
}

// ── Per-unit execution ──────────────────────────────────────────────────────

/**
 * Execute one agentic (config × task × run) unit. Internal-only (#4471).
 * Capture ALWAYS happens before cleanup, on success and failure.
 */
export async function executeAgenticUnit(unit, deps = {}) {
  requireInternalAgenticAccess(deps);
  validateBenchmarkDryRun('agentic', deps.dryRun);
  if (deps.norm?.type === 'prose') return executeAgenticProseUnit(unit, deps);
  const { config, task, runIndex } = unit;
  const { projectRoot, norm } = deps;
  const replay = normalizeReplay(task);
  const agentic = deps.agentic || normalizeAgenticOptions({});
  const contextMode = replay ? 'clean' : normalizeBenchmarkContextMode(deps.contextMode ?? norm?.contextMode ?? 'workspace');
  const memtraceCondition = replay ? 'off' : normalizeBenchmarkMemtraceCondition(deps.memtraceCondition ?? norm?.memtraceCondition, 'on') === 'off' ? 'off' : 'on';
  const t0 = Date.now();
  const timingMs = { agent: 0, verify: 0, static: 0, total: 0 };

  const record = {
    model: config.model,
    label: config.label || config.model,
    provider: config.provider,
    authMode: config.authMode || 'sub',
    contextLoad: config.contextLoad || 'cold',
    contextMode,
    memtraceCondition,
    benchmarkRunId: unit.benchmarkRunId ?? null,
    taskId: task.id,
    runIndex,
    egress: null,
    apply: null,
    agent: null,
    verification: null,
    staticHealth: emptyStaticHealth(),
    claimed: null,
    sec: scanBenchmarkDiffForSecrets(''),
    outcome: RUN_OUTCOMES.HARNESS_FAILURE,
    timingMs,
    error: null,
    terminalReason: null,
    worktreePath: null,
    transcript: null,
    diff: '',
    diffBytes: 0,
    diffTruncated: false,
  };

  const createWt = deps.createWorktree || createBenchmarkWorktree;
  const cleanupWt = deps.cleanupWorktree || cleanupBenchmarkWorktree;
  const runGit = deps.runGit || defaultRunGitAsync;
  const wt = await createWt(projectRoot, `${unit.jobId}-agentic-${unit.modelIndex}-${task.id}-${runIndex}`, { runGit, baseCommit: replay?.base_commit || 'HEAD' });
  if (!wt.ok) {
    record.failureMode = toSpecFailureMode(record.outcome);
    record.error = `worktree creation failed: ${wt.error}`;
    record.terminalReason = 'The isolated worktree for this run could not be created, so the agent never started.';
    timingMs.total = Date.now() - t0;
    return record;
  }
  const worktreePath = wt.path;
  record.worktreePath = worktreePath;
  let replaySandbox;
  let agyConversationId;
  let agyHome;
  // #8678 — the run claims its worktree so ingested subscription rows join it.
  try { deps.registerRunWorkspace?.({ runId: unit.benchmarkRunId ?? null, runner: config.runner || null, worktreePath }); }
  catch (err) { record._usageWarning = String(err?.message || err).slice(0, 300); }

  try {
    const base = await runGit(worktreePath, ['rev-parse', 'HEAD'], { timeout: 30_000 });
    if (!base.ok) throw new Error('Could not resolve the benchmark worktree base commit');
    const baseCommit = base.stdout.trim();
    if (replay && baseCommit !== replay.base_commit) throw new Error('Replay worktree is not at base_commit');
    record.baseCommit = baseCommit;
    if (replay) {
      await listSavedReplays(); // ensures the verification dependency hook exists
      replaySandbox = await prepareReplaySandbox({ runner: config.runner, worktreePath });
    }

    const prompt = await composeAgenticSpawnPrompt({
      task,
      contextMode,
      projectRoot: worktreePath,
      projectSlug: deps.projectSlug || null,
      runner: config.runner || config.provider || null,
      workspaceComposer: deps.workspacePromptComposer,
    });
    let plan;
    let spawnConfig;
    let agentResult;
    const collector = createTranscriptCollector({
      maxBytes: agentic.transcriptMaxBytes,
      maxEvents: agentic.transcriptMaxEvents,
    });
    const agentEnv = { ...(config.agentEnv || {}), ...(replay ? replayVerificationEnv(replay, projectRoot) : {}), ...(replaySandbox?.env || {}) };
    // #8632 — subscription logins get the real CLI in a terminal; headless only on an API key.
    const route = selectBenchmarkRoute(config, buildAgentCliChildEnv({ mode: 'benchmark', env: agentEnv, memtraceCondition }));
    record.agentRoute = route;
    let ptyTurn = null;
    try {
      if (config.runner === 'grok') await (deps.ensureGrokTrust || ensureGrokRegisteredTrust)(projectRoot, worktreePath);
      const resolvedModel = await benchmarkAgyModel(config, deps);
      if (route === 'pty') {
        const promptPath = join(worktreePath, BENCHMARK_PROMPT_RELATIVE_PATH);
        const answerPath = join(worktreePath, BENCHMARK_ANSWER_RELATIVE_PATH);
        await mkdir(join(worktreePath, '.orbit', 'tmp'), { recursive: true });
        await writeFile(promptPath, prompt);
        const kickoff = buildBenchmarkKickoff({ promptPath, answerPath });
        const aStart = Date.now();
        let agyLogDir;
        let agyLogPath;
        try {
          plan = buildAgenticInteractivePlan(config, { cwd: worktreePath, kickoff, replaySandbox, resolvedModel });
          Object.assign(record, describeAgenticEffort(config, plan, { resolvedModel }));
          const env = buildAgentCliChildEnv({ mode: 'benchmark', env: { ...agentEnv, ...plan.env }, memtraceCondition });
          if (plan.runner === 'agy' && deps.captureRunUsage) {
            try {
              agyLogDir = await mkdtemp(join(tmpdir(), 'orbit-benchmark-agy-'));
              agyLogPath = join(agyLogDir, 'launch.log');
              agyHome = process.platform === 'win32' ? env.USERPROFILE : env.HOME;
              plan.args.unshift('--log-file', agyLogPath);
            } catch (err) { record._usageWarning = String(err?.message || err).slice(0, 300); }
          }
          ptyTurn = await runBenchmarkPtyTurn({ plan, cwd: worktreePath,
            env,
            answerPath, deps: { ...deps, isCancelled: deps.isCancelled }, timeoutMs: agentic.timeoutMs,
            hasWorktreeChanges: () => hasBenchmarkWorktreeChanges(worktreePath, baseCommit, runGit),
            label: `benchmark-${plan.runner}` });
        } finally {
          if (agyLogPath) {
            try { agyConversationId = await readAgyBenchmarkConversationId(agyLogPath); }
            catch (err) { record._usageWarning = String(err?.message || err).slice(0, 300); }
            await rm(agyLogPath, { force: true }).catch(() => {});
            await rmdir(agyLogDir).catch(() => {});
          }
          // The answer file is a done signal, not part of the agent's work.
          await removeBenchmarkTurnFiles(worktreePath, [promptPath, answerPath]);
        }
        timingMs.agent = Date.now() - aStart;
        agentResult = ptyTurnToAgentResult(ptyTurn);
      } else {
      plan = buildAgenticSpawnPlan(config, { worktreePath, prompt, memtraceCondition, replaySandbox, resolvedModel,
        geminiLogin: resolveGeminiLoginType(buildAgentCliChildEnv({ mode: 'benchmark', env: agentEnv, memtraceCondition })) });
      Object.assign(record, describeAgenticEffort(config, plan, { resolvedModel }));
      spawnConfig = prepareAgentCliSpawn({
        runner: plan.runner,
        mode: 'benchmark', // #4470 seam: allowlisted env, queue markers stripped
        command: plan.command,
        args: plan.args,
        cwd: worktreePath,
        env: { ...agentEnv, ...plan.env },
        memtraceCondition,
        prompt,
        promptDelivery: plan.promptDelivery,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const aStart = Date.now();
      agentResult = await runAgentChild(spawnConfig, {
        timeoutMs: agentic.timeoutMs,
        isCancelled: deps.isCancelled,
        cancelPollMs: agentic.cancelPollMs,
        spawnImpl: deps.spawnImpl,
        killImpl: deps.killImpl,
        collector,
        stderrMaxBytes: AGENTIC_DEFAULTS.stderrMaxBytes,
      });
      timingMs.agent = Date.now() - aStart;
      }
    } catch (err) {
      agentResult = { exitCode: null, signal: null, timedOut: false, cancelled: false, spawnError: err, stderrText: '' };
    }

    // ── CAPTURE — always before cleanup, success and failure ──
    const transcript = collector.finish();
    const observed = ptyTurn ? { ...agentResult, exitCode: ptyTurn.exitCode, answered: ptyTurn.answered } : agentResult;
    recordRunDiagnostics(record, { ...observed, cwd: worktreePath, commandPath: observed.commandPath || spawnConfig?.command || plan?.command }, route, transcript.events);
    record.transcript = {
      events: record.artifacts[0].transcript,
      eventCount: transcript.eventCount,
      droppedEvents: transcript.droppedEvents,
      transcriptBytes: transcript.transcriptBytes,
      transcriptTruncated: transcript.transcriptTruncated,
    };
    const transcriptUsage = extractAgenticTranscriptUsage(transcript.events);
    const subscription = ['sub', 'subscription'].includes(String(record.authMode || '').toLowerCase());
    record.subscription = subscription;
    record.egress = {
      usage: {
        input: transcriptUsage?.input || 0,
        output: transcriptUsage?.output || 0,
        cacheRead: transcriptUsage?.cacheRead || 0,
      },
      costUSD: null,
      subscription,
      imputedUSD: null,
      usageSource: transcriptUsage ? 'agentic-transcript' : null,
    };
    record.agent = {
      runner: plan?.runner || config.runner || null,
      exitCode: observed.exitCode,
      signal: agentResult.signal,
      timedOut: agentResult.timedOut,
      cancelled: agentResult.cancelled,
      spawnError: agentResult.spawnError ? spawnFailureReason(agentResult.spawnError) : null,
      stderrPreview: diagnosticTranscript(agentResult.stderrText).join(' '),
      route,
      ...(route === 'pty' ? { answerFile: BENCHMARK_ANSWER_RELATIVE_PATH, answered: !!ptyTurn?.answered,
        answerSummary: typeof ptyTurn?.answer?.summary === 'string' ? ptyTurn.answer.summary.slice(0, 500) : null } : {}),
    };

    let diffCap;
    try {
      diffCap = await getAgenticWorktreeDiff(worktreePath, baseCommit, {
        maxBytes: agentic.diffMaxBytes,
        runGit,
      });
    } catch (err) {
      // #8677 — no diff is not an empty diff: storage and review must know.
      record.diffCaptureError = String(err?.message || err).slice(0, 500);
      throw err;
    }
    record.diff = diffCap.diff;
    record.diffBytes = diffCap.diffBytes;
    record.diffTruncated = diffCap.diffTruncated;
    record.sec = scanBenchmarkDiffForSecrets(diffCap.diff);

    // Static health and the saved diff describe the agent, never oracle files.
    const sStart = Date.now();
    record.staticHealth = await computeStaticHealthAsync(worktreePath, { promptFiles: task.files, baseCommit, runGit });
    timingMs.static = Date.now() - sStart;

    // Verification runs on every path EXCEPT cancellation (a cancel must tear
    // down promptly — there is no verification output to lose).
    const hasVerifyCmd = !!(task.verification && String(task.verification).trim());
    if (!agentResult.cancelled) {
      const vStart = Date.now();
      if (replay) await installHiddenTests(worktreePath, replay, { projectRoot, runGit });
      const verification = await (deps.runVerification || runVerification)(worktreePath, replay?.verify_command || task.verification, {
        captureEvidence: true,
        timeoutMs: norm?.verifyTimeoutMs,
        runId: unit.benchmarkRunId,
        ...(replay ? { env: replayVerificationEnv(replay, projectRoot) } : {}),
      });
      timingMs.verify = Date.now() - vStart;
      const verificationError = verification.error ? redactFeedbackText(verification.error).slice(0, 500) : null;
      recordVerificationEvidence(record, verification);
      record.verification = {
        ran: verification.ran,
        passed: verification.passed,
        exitCode: verification.exitCode,
        timedOut: verification.timedOut,
        durationMs: verification.durationMs,
        shell: verification.shell ?? null,
        stdoutPreview: redactFeedbackText(verification.stdout).slice(0, 500),
        stderrPreview: redactFeedbackText(verification.stderr).slice(0, 500),
        error: verificationError,
      };
      if (verification.gradedScore !== undefined) record.gradedScore = verification.gradedScore;
    } else {
      record.verification = { ran: false, passed: null, exitCode: null, timedOut: false, durationMs: 0, stdoutPreview: '', stderrPreview: '', error: 'skipped: run cancelled' };
    }

    const { outcome, failureClass } = classifyAgenticOutcome({
      spawnError: agentResult.spawnError,
      cancelled: agentResult.cancelled,
      timedOut: agentResult.timedOut,
      exitCode: agentResult.exitCode,
      toolLoopExhausted: transcript.toolLoopExhausted,
      authMissing: detectAuthMissing({ stderrText: agentResult.stderrText, events: transcript.events }),
      verification: record.verification,
      hasVerifyCmd,
    });
    record.outcome = outcome;
    record.failureMode = toSpecFailureMode(outcome);
    if (failureClass) {
      record.terminalReason = agentResult.spawnError
        ? spawnFailureReason(agentResult.spawnError)
        : ptyTurnReason(ptyTurn, plan?.runner || config.runner, { failureClass, timeoutMs: agentic.timeoutMs, idleMs: ptyTurn?.idleMs, model: config.model })
          || agenticTerminalReason(failureClass, {
            runner: plan?.runner || config.runner,
            timeoutMs: agentic.timeoutMs,
            exitCode: agentResult.exitCode,
          });
      record.error = record.terminalReason;
    } else if (outcome === RUN_OUTCOMES.VERIFICATION_FAILED) {
      record.error = 'The agent finished, but the verification command failed.';
    }
    if (failureClass) applyUsageLimitOutcome(record, ptyTurn, plan?.runner || config.runner);
    return record;
  } catch (err) {
    record.error = String(err?.message || err);
    record.terminalReason = record.error;
    record.failureMode = toSpecFailureMode(record.outcome);
    return record;
  } finally {
    // #8678 — ingest this run's CLI usage while its logs and sandbox still exist.
    if (typeof deps.captureRunUsage === 'function') {
      try {
        record.usageCapture = await deps.captureRunUsage({ runId: unit.benchmarkRunId ?? null, runner: config.runner || null,
          worktreePath, codexHome: replaySandbox?.env?.CODEX_HOME || null,
          ...(agyConversationId ? { agyConversationId, agyHome } : {}) });
      } catch (err) { record._usageWarning = String(err?.message || err).slice(0, 300); }
    }
    if (replaySandbox) {
      try { await replaySandbox.cleanup(); }
      catch (err) { record._sandboxCleanupWarning = String(err?.message || err); }
    }
    // ── CLEANUP — last, after every capture above, success AND failure ──
    if (!deps.keepWorktrees) {
      try {
        // An agent may link node_modules into its tree; removing the tree
        // through that junction would delete the real packages (#8670).
        if (!deps.cleanupWorktree) await unlinkNodeModulesLinks(worktreePath).catch(() => {});
        const cu = await cleanupWt(projectRoot, worktreePath, { runGit });
        if (!cu.ok) record._cleanupWarning = cu.error;
      } catch (err) {
        record._cleanupWarning = String(err?.message || err);
      }
    }
    timingMs.total = Date.now() - t0;
  }
}

// ── Concurrency pool (#4471 task 4) ─────────────────────────────────────────

/** Simple bounded pool: at most `cap` workers in flight. Order preserved. */
export function runWithConcurrencyCap(items, cap, worker) {
  const limit = Math.max(1, Number(cap) || 1);
  const results = new Array(items.length).fill(null);
  let next = 0;
  let active = 0;
  return new Promise((resolveAll) => {
    const pump = () => {
      if (next >= items.length && active === 0) { resolveAll(results); return; }
      while (active < limit && next < items.length) {
        const i = next++;
        active++;
        Promise.resolve(worker(items[i], i))
          .then((r) => { results[i] = r; })
          .catch((err) => { results[i] = { _error: String(err?.message || err) }; })
          .finally(() => { active--; pump(); });
      }
    };
    pump();
  });
}

// ── Job-level internal runner ───────────────────────────────────────────────

/**
 * Run an agentic benchmark job end to end. INTERNAL ONLY (#4471) — throws
 * without the test flag; the public api-only guard is untouched.
 */
export async function runAgenticBenchmarkJobInternal(jobId, deps = {}) {
  requireInternalAgenticAccess(deps);
  validateBenchmarkDryRun('agentic', deps.dryRun);
  const { db, projectRoot } = deps;
  if (!db) return { ok: false, jobId, error: 'db handle required' };
  if (!projectRoot) return { ok: false, jobId, error: 'projectRoot required' };

  if (!deps.executionOwner) {
    const { launchBenchmarkJob } = await import('./benchmark-runner.js');
    return launchBenchmarkJob({ ...deps, db, jobId, projectRoot, executorDeps: deps });
  }
  if (!ownsBenchmarkExecution(db, jobId, deps.executionOwner)) return { ok: false, jobId, accepted: false, error: 'execution claim rejected' };
  const requestedCancel = deps.isCancelled;
  deps = { ...deps, isCancelled: () => isJobCancelRequested(db, jobId)
    || !ownsBenchmarkExecution(db, jobId, deps.executionOwner) || !!requestedCancel?.() };

  const job = getBenchmarkJob(db, jobId);
  if (!job) return { ok: false, jobId, error: `benchmark job #${jobId} not found` };

  const norm = normalizeConfig(job.config);
  const agentic = normalizeAgenticOptions(job.config);
  const contextMode = normalizeBenchmarkContextMode(job.contextMode ?? job.config?.contextMode ?? job.config?.context_mode);
  const memtraceCondition = normalizeBenchmarkMemtraceCondition(job.memtraceCondition ?? job.config?.memtraceCondition ?? job.config?.memtrace_condition, 'on') === 'off' ? 'off' : 'on';
  norm.contextMode = contextMode;
  norm.memtraceCondition = memtraceCondition;
  if (!norm.configs.length) { markJobFailed(db, jobId, 'no model configs', deps.executionOwner); return { ok: false, jobId, error: 'no model configs in job config' }; }
  if (!norm.tasks.length) { markJobFailed(db, jobId, 'no tasks', deps.executionOwner); return { ok: false, jobId, error: 'no tasks in job config' }; }

  // #8670 — setup check before any unit spawns: the replay's hidden tests must
  // fail on base and pass on fix, and every distinct row must start and answer
  // a one-line turn. Opt-in through deps so unit tests with fake terminals keep
  // their exact behaviour; the HTTP/MCP lifecycle always turns it on.
  let gate = null;
  if (deps.agenticPreflight) {
    const { runAgenticJobGate } = await import('./benchmark-preflight.js');
    gate = await (typeof deps.agenticPreflight === 'function' ? deps.agenticPreflight : runAgenticJobGate)({
      job, norm, projectRoot, memtraceCondition, deps });
    if (!gate.ok) {
      markJobFailed(db, jobId, gate.reason, deps.executionOwner);
      return { ok: false, jobId, error: gate.reason, preflight: gate.report };
    }
  }

  const units = [];
  norm.configs.forEach((config, modelIndex) => {
    norm.tasks.forEach((task) => {
      for (let runIndex = 0; runIndex < norm.runsPerModel; runIndex++) {
        units.push({ jobId, modelIndex, config, task, runIndex });
      }
    });
  });
  if (gate?.skipKeys?.size) {
    const { preflightRowKey } = await import('./benchmark-preflight.js');
    for (let i = units.length - 1; i >= 0; i--) {
      if (!gate.skipKeys.has(preflightRowKey(units[i].config))) continue;
      const reason = gate.report.preflight.rows.find(row => row.key === preflightRowKey(units[i].config));
      deps.track?.onSkip?.(units[i], 'preflight-failed', { error: `Setup check failed: ${reason?.problems?.map(p => p.message).join(' ') || 'row did not pass'}` });
      units.splice(i, 1);
    }
  }

  let sawCancel = false;
  const worker = async (unit) => {
    if (typeof deps.isCancelled === 'function' && deps.isCancelled()) {
      sawCancel = true;
      return {
        model: unit.config.model,
        label: unit.config.label || unit.config.model,
        provider: unit.config.provider,
        contextMode,
        memtraceCondition,
        taskId: unit.task.id,
        runIndex: unit.runIndex,
        egress: null,
        apply: null,
        agent: null,
        verification: null,
        staticHealth: emptyStaticHealth(),
        claimed: null,
        sec: scanBenchmarkDiffForSecrets(''),
        outcome: RUN_OUTCOMES.ABANDONED,
        failureMode: toSpecFailureMode(RUN_OUTCOMES.ABANDONED),
        timingMs: { agent: 0, verify: 0, static: 0, total: 0 },
        error: agenticTerminalReason('killed'),
        terminalReason: agenticTerminalReason('killed'),
        worktreePath: null,
        transcript: null,
        diff: '',
        diffBytes: 0,
        diffTruncated: false,
      };
    }
    const launchMeta = deps.track?.onLaunch?.(unit);
    if (launchMeta?.accepted !== true) return null;
    const runUnit = { ...unit, benchmarkRunId: launchMeta.runId };
    const unitDeps = {
      __internalAgenticTestPath: true,
      projectRoot,
      norm,
      agentic,
      contextMode,
      memtraceCondition,
      projectSlug: job.project,
      workspacePromptComposer: deps.workspacePromptComposer,
      isCancelled: deps.isCancelled,
      keepWorktrees: deps.keepWorktrees,
      spawnImpl: deps.spawnImpl,
      killImpl: deps.killImpl,
      createWorktree: deps.createWorktree,
      cleanupWorktree: deps.cleanupWorktree,
      runGit: deps.runGit,
      artifactBaseDir: deps.artifactBaseDir,
      durableRawResponsesDir: deps.durableRawResponsesDir,
      deferResponseArchive: true,
      resolveAgyModel: deps.resolveAgyModel,
      ptyHost: deps.ptyHost,
      ptyPollMs: deps.ptyPollMs,
      ptyIdleMs: deps.ptyIdleMs,
      registerRunWorkspace: deps.registerRunWorkspace,
      captureRunUsage: deps.captureRunUsage,
    };
    let record = await executeAgenticUnit(runUnit, unitDeps);
    // #8683 — a setup or harness failure says nothing about the model: run the
    // unit again inside this job (same run row) instead of failing it.
    const setupRetries = [];
    while (setupRetries.length < (deps.setupRetryLimit ?? AGENTIC_SETUP_RETRY_LIMIT)
      && isRetryableSetupFailure(record) && !deps.isCancelled?.()) {
      setupRetries.push(String(record.error || record.terminalReason || '').slice(0, 300));
      await new Promise((r) => setTimeout(r, deps.setupRetryDelayMs ?? 5_000));
      record = await executeAgenticUnit(runUnit, unitDeps);
    }
    if (setupRetries.length) record.setupRetries = setupRetries;
    if (record.outcome === RUN_OUTCOMES.ABANDONED) sawCancel = true;
    if (deps.track?.onFinish?.(runUnit, record) !== true) return null;
    return record;
  };

  // Agentic runs use their OWN cap (default 2 concurrent agent sessions).
  // API-mode jobs are untouched and keep their full parallelism.
  let runRecords;
  try {
    runRecords = await runWithConcurrencyCap(units, agentic.maxParallel, worker);
  } catch (err) {
    markJobFailed(db, jobId, err.message, deps.executionOwner);
    return { ok: false, jobId, error: err.message };
  }

  runRecords = runRecords.filter(Boolean);
  const workerError = runRecords.find(record => record._error)?._error;
  if (workerError) {
    markJobFailed(db, jobId, workerError, deps.executionOwner);
    return { ok: false, jobId, error: workerError };
  }
  for (const record of runRecords) delete record._responseText;
  saveJobRuns(db, jobId, runRecords, deps.executionOwner);

  const modelGroups = norm.configs.map((config) => {
    const recs = runRecords.filter((r) => r && r.model === config.model && r.label === (config.label || config.model));
    const tasks = norm.tasks.map((task) => ({
      taskId: task.id,
      runs: recs.filter((r) => r.taskId === task.id),
    }));
    return { model: config.model, label: config.label || config.model, provider: config.provider, dataset: job.dataset, contextMode, memtraceCondition, tasks,
      ...(benchmarkRunnerPriceProvider(config) ? { modelKey: config.modelKey, pricingAvailability: config.pricingAvailability } : {}) };
  });

  const timestamp = typeof deps.clock === 'function' ? deps.clock() : new Date().toISOString();
  const results = assembleResults(job, modelGroups, {
    mode: 'agentic',
    contextMode,
    memtraceCondition,
    executionMode: norm.executionMode,
    runsPerModel: norm.runsPerModel,
    ks: norm.ks,
    concurrency: { maxParallel: agentic.maxParallel, maxPerProvider: agentic.maxParallel },
    timestamp,
  });

  if (gate) {
    results.preflight = { summary: gate.report.preflight.summary, warnings: gate.report.preflight.warnings,
      skippedRows: [...gate.skipKeys], note: gate.reason,
      replayCheck: gate.report.replayCheck ? { ok: gate.report.replayCheck.ok, checkedAt: gate.report.replayCheck.checkedAt, reason: gate.report.replayCheck.reason } : null };
  }
  const primaryModel = results.verdict?.picks?.bestOverall?.model || norm.configs[0]?.model || null;
  const cancelled = sawCancel || deps.isCancelled();
  const accepted = completeJob(db, jobId, results, { model: primaryModel, owner: deps.executionOwner, cancelled });

  return { ok: true, accepted, jobId, results, cancelled };
}
