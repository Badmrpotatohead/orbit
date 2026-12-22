// ============================================================================
// Benchmark Mode Phase 1 — Layer 1 Functional Correctness (#3862, S4)
// ----------------------------------------------------------------------------
// Runs the job's verification command against each applied worktree (with
// timeout + captured stdout/stderr + exit code), classifies every run into a
// spec Failure-Mode state, and aggregates pass/fail across the N runs into
// pass@k written in the authoritative passAtK {k, value} shape. NO LLM here.
// ============================================================================

import { redactFeedbackText } from './feedback-report.js';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { spawn } from './managed-child-process.js';
import { buildVerificationEnv } from './agent-cli-spawn.js';
import { RUN_OUTCOMES, buildPassAtKEntries } from './benchmark-schema.js';

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const GRADED_SCORE_MAX_METRICS = 20;
const GRADED_SCORE_MAX_LINE_LENGTH = 2_000;
const GRADED_SCORE_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const GRADED_SCORE_VALUE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const FORBIDDEN_GRADED_SCORE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// verification_cmd graded-score contract: after trailing whitespace is
// trimmed, only the final non-empty stdout line may be `SCORE key=value ...`.
// The first metric is the higher-is-better headline; scored comparisons sort
// descending by that primaryValue. Invalid lines never yield partial metrics.
function parseGradedScoreResult(stdout) {
  try {
    const trimmed = String(stdout ?? '').trimEnd();
    if (!trimmed) return { gradedScore: undefined, reason: null };
    const raw = trimmed.split(/\r\n|\n|\r/).at(-1);
    if (!/^SCORE(?:$|[ \t])/.test(raw)) return { gradedScore: undefined, reason: null };
    if (raw.length > GRADED_SCORE_MAX_LINE_LENGTH) {
      return { gradedScore: undefined, reason: `line exceeds ${GRADED_SCORE_MAX_LINE_LENGTH} characters` };
    }

    const parts = raw.split(' ');
    if (parts[0] !== 'SCORE' || parts.length < 2 || parts.some((part) => part === '')) {
      return { gradedScore: undefined, reason: 'invalid token spacing' };
    }
    if (parts.length - 1 > GRADED_SCORE_MAX_METRICS) {
      return { gradedScore: undefined, reason: `metric count exceeds ${GRADED_SCORE_MAX_METRICS}` };
    }

    const metrics = Object.create(null);
    const seen = new Set();
    let primaryKey;
    let primaryValue;
    for (const token of parts.slice(1)) {
      const equals = token.indexOf('=');
      const key = equals < 0 ? token : token.slice(0, equals);
      const valueText = equals < 0 ? '' : token.slice(equals + 1);
      if (!key) return { gradedScore: undefined, reason: 'empty key' };
      if (FORBIDDEN_GRADED_SCORE_KEYS.has(key)) {
        return { gradedScore: undefined, reason: `forbidden key ${key}` };
      }
      if (!GRADED_SCORE_KEY.test(key)) return { gradedScore: undefined, reason: 'invalid key' };
      if (seen.has(key)) return { gradedScore: undefined, reason: `duplicate key ${key}` };
      if (!GRADED_SCORE_VALUE.test(valueText)) {
        return { gradedScore: undefined, reason: `non-numeric value for ${key}` };
      }
      const value = Number(valueText);
      if (!Number.isFinite(value)) {
        return { gradedScore: undefined, reason: `non-finite value for ${key}` };
      }
      seen.add(key);
      metrics[key] = value;
      if (primaryKey === undefined) {
        primaryKey = key;
        primaryValue = value;
      }
    }
    return {
      gradedScore: { raw, primaryKey, primaryValue, metrics },
      reason: null,
    };
  } catch {
    return { gradedScore: undefined, reason: 'unexpected parser failure' };
  }
}

export function parseGradedScore(stdout) {
  return parseGradedScoreResult(stdout).gradedScore;
}

function boundedRunId(runId) {
  return String(runId ?? 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'unknown';
}

// #8670 — Windows PowerShell 5.1 (the old hard-coded powershell.exe) cannot
// parse `&&` or `||`: replay hereforit-1470's `cd backend && node ...` died
// with a ParserError in job #132 and every model was scored as failed.
// PowerShell 7 parses POSIX-style chaining *and* every command 5.1 accepted
// (`;`, single-quoted paths), so it is preferred. Without it, a command that
// chains with && or || goes to cmd.exe by absolute path (an npm `cmd.cmd` shim
// on PATH cannot shadow it); any other command keeps running in 5.1 exactly as
// before, because cmd.exe misreads `;` and single-quoted paths.
const CHAINING_RE = /&&|\|\|/;
let cachedPwsh;

/** PowerShell 7 (pwsh.exe), or null. Program Files first, then PATH. */
export function findPowerShell7({ env = process.env, exists = existsSync } = {}) {
  const roots = [env.ProgramFiles, env.ProgramW6432].filter(Boolean);
  const candidates = [
    ...roots.map(root => join(root, 'PowerShell', '7', 'pwsh.exe')),
    ...String(env.PATH || env.Path || '').split(delimiter).filter(Boolean).map(dir => join(dir, 'pwsh.exe')),
  ];
  return candidates.find(path => { try { return exists(path); } catch { return false; } }) || null;
}

/**
 * Pick the shell a verification command runs in:
 * { name: 'pwsh'|'cmd'|'powershell'|'bash', path, args, verbatim }.
 */
export function resolveVerificationShell(command, { platform = process.platform, env = process.env, pwshPath } = {}) {
  const text = String(command ?? '');
  if (platform !== 'win32') return { name: 'bash', path: 'bash', args: ['-lc', text], verbatim: false };
  let pwsh = pwshPath;
  if (pwsh === undefined) {
    pwsh = env === process.env ? (cachedPwsh ??= findPowerShell7() || '') : findPowerShell7({ env });
  }
  if (pwsh) return { name: 'pwsh', path: pwsh, args: ['-NoProfile', '-NonInteractive', '-Command', text], verbatim: false };
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
  if (CHAINING_RE.test(text)) {
    // Node's own shell:true quoting: /d skips AutoRun, /s keeps the outer quotes.
    return { name: 'cmd', path: join(systemRoot, 'System32', 'cmd.exe'), args: ['/d', '/s', '/c', `"${text}"`], verbatim: true };
  }
  return { name: 'powershell', path: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-Command', text], verbatim: false };
}

function parseBenchScore(output) {
  for (const line of String(output || '').split(/\r?\n/).reverse()) {
    const match = /^\s*BENCH_SCORE\s+(\{.*\})\s*$/.exec(line);
    if (!match) continue;
    try {
      const { name, value, max } = JSON.parse(match[1]);
      if (typeof name === 'string' && name && Number.isFinite(value) && Number.isFinite(max)) {
        return { name: redactFeedbackText(name).slice(0, 200), value, max };
      }
    } catch { /* Ignore malformed markers and keep the preceding valid score. */ }
  }
  return null;
}

export function recordVerificationEvidence(record, verification) {
  if (!verification.ran) return;
  const output = verification.outputTail ?? [verification.stdout, verification.stderr].filter(Boolean).join('\n');
  const lines = redactFeedbackText(output).trimEnd().split('\n').slice(-60).map(line => line.slice(0, 1000));
  (record.artifacts ??= []).push({ kind: 'verification-output', lines, exitCode: verification.exitCode,
    timedOut: verification.timedOut, error: verification.error ? redactFeedbackText(verification.error).slice(0, 500) : null });
  const score = verification.benchScore || parseBenchScore(output);
  if (score) record.benchScore = score;
}

/**
 * Run a verification command inside a worktree.
 * @param {string} worktreePath  absolute worktree path (cwd)
 * @param {string} command       shell command string
 * @param {object} [opts]        { timeoutMs, env, runId, shell }
 * @returns {Promise<{ ran, passed, exitCode, signal, timedOut, durationMs, stdout, stderr, error, shell, gradedScore? }>}
 */
export function runVerification(worktreePath, command, opts = {}) {
  const timeoutMs = opts.timeoutMs || DEFAULT_VERIFY_TIMEOUT_MS;
  return new Promise((resolve) => {
    if (!command || !String(command).trim()) {
      resolve({ ran: false, passed: null, exitCode: null, signal: null, timedOut: false, durationMs: 0, stdout: '', stderr: '', error: null });
      return;
    }
    const start = Date.now();
    // Cross-platform shell execution; the command runs in the isolated worktree.
    const isWin = process.platform === 'win32';
    const shell = opts.shell || resolveVerificationShell(String(command));

    let child;
    try {
      child = spawn(shell.path, shell.args, {
        cwd: worktreePath,
        env: buildVerificationEnv(opts.env),
        windowsHide: isWin,
        ...(shell.verbatim ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      resolve({ ran: true, passed: false, exitCode: null, signal: null, timedOut: false, durationMs: Date.now() - start, stdout: '', stderr: '', error: `spawn failed: ${err.message}`, shell: shell.name });
      return;
    }

    const stdoutChunks = [];
    let stderr = '', stderrBytes = 0, outputTail = '', stderrLine = '', stderrScore = null;
    function captureOutput(chunk) {
      outputTail = (outputTail + chunk).slice(-OUTPUT_LIMIT_BYTES);
    }
    let timedOut = false, settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdoutChunks.push(d.toString());
      if (opts.captureEvidence) captureOutput(d.toString());
    });
    child.stderr?.on('data', (d) => {
      const chunk = d.toString();
      if (opts.captureEvidence) {
        captureOutput(chunk);
        const lines = (stderrLine + chunk).split('\n');
        stderrLine = lines.pop().slice(-OUTPUT_LIMIT_BYTES);
        stderrScore = parseBenchScore(lines.join('\n')) || stderrScore;
      }
      if (stderrBytes < OUTPUT_LIMIT_BYTES) { stderr += d.toString(); stderrBytes += d.length; }
    });

    const finish = (exitCode, signal, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const passed = !err && !timedOut && exitCode === 0;
      // This is the exact pre-truncation call site: fullStdout contains every
      // captured stdout chunk. Parse here before the stored preview is capped.
      const fullStdout = stdoutChunks.join('');
      const parsed = parseGradedScoreResult(fullStdout);
      if (parsed.reason) {
        console.warn(`graded-score parse skipped: ${parsed.reason}; run ${boundedRunId(opts.runId)}`);
      }
      const result = {
        ran: true,
        passed,
        exitCode: exitCode ?? null,
        signal: signal ?? null,
        timedOut,
        durationMs: Date.now() - start,
        stdout: fullStdout.slice(0, OUTPUT_LIMIT_BYTES),
        stderr: stderr.slice(0, OUTPUT_LIMIT_BYTES),
        error: err ? String(err.message || err) : null,
        shell: shell.name,
      };
      if (opts.captureEvidence) {
        result.outputTail = outputTail;
        const score = parseBenchScore(fullStdout) || parseBenchScore(stderrLine) || stderrScore;
        if (score) result.benchScore = score;
      }
      if (parsed.gradedScore !== undefined) result.gradedScore = parsed.gradedScore;
      resolve(result);
    };

    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

/**
 * Classify a single run into a Failure-Mode terminal state (spec subset for
 * API mode). Inputs are the egress/apply/verification sub-results.
 * @returns {string} one of RUN_OUTCOMES
 */
export function classifyRunOutcome({ egress, apply, verification, cancelled = false } = {}) {
  if (cancelled) return RUN_OUTCOMES.ABANDONED;
  if (!egress || egress.ok === false) return RUN_OUTCOMES.API_ERROR;
  if (!apply || apply.ok === false) {
    // Produced text but nothing applied cleanly.
    return apply && apply.kind === 'none'
      ? RUN_OUTCOMES.PARTIAL_COMPLETION
      : RUN_OUTCOMES.HARNESS_FAILURE;
  }
  if (!verification || verification.ran === false) {
    return RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY;
  }
  if (verification.timedOut) return RUN_OUTCOMES.STALLED_TIMEOUT;
  if (verification.passed) return RUN_OUTCOMES.CLEAN_COMPLETION;
  return RUN_OUTCOMES.VERIFICATION_FAILED;
}

/**
 * Aggregate run outcomes for a single problem (task) into pass@k entries.
 * A run "passes" iff verification passed (clean_completion). When no
 * verification command exists, pass@k is not meaningful -> returns null and the
 * caller records clean_completion_no_verify instead.
 *
 * @param {Array<{ outcome:string, verification?:object }>} runs  runs for ONE task
 * @param {number[]} ks  k values to compute (default [1])
 * @returns {{ n, c, hasVerification, pass_at_k: Array<{k,value,...}>|null }}
 */
export function aggregateTaskPassAtK(runs, ks = [1]) {
  // Explicitly skipped rows are visibility/accounting records, not attempts.
  // They remain in requested/skipped counts but are excluded from pass-rate n.
  const attemptedRuns = runs.filter((r) =>
    r?.runStatus !== 'skipped' && r?.outcome !== RUN_OUTCOMES.ABANDONED);
  const n = attemptedRuns.length;
  const hasVerification = attemptedRuns.some((r) => r.verification && r.verification.ran);
  const c = attemptedRuns.filter((r) => r.outcome === RUN_OUTCOMES.CLEAN_COMPLETION).length;
  if (!hasVerification) {
    return { n, c: 0, hasVerification: false, pass_at_k: null };
  }
  return { n, c, hasVerification: true, pass_at_k: buildPassAtKEntries(n, c, ks) };
}

/**
 * Aggregate pass@k across multiple tasks (problems). Per-task pass@k is
 * computed then averaged per k value — the standard multi-problem pass@k.
 *
 * @param {Array<{ taskId:string, runs:Array }>} tasks
 * @param {number[]} ks
 * @returns {{ num_problems, pass_at_k: Array<{k,value}>, perTask: Array }}
 */
export function aggregatePassAtK(tasks, ks = [1]) {
  const perTask = tasks.map((t) => ({
    taskId: t.taskId,
    ...aggregateTaskPassAtK(t.runs, ks),
  }));

  const verifiedTasks = perTask.filter((t) => t.hasVerification && Array.isArray(t.pass_at_k));
  const uniqKs = [...new Set(ks.map((k) => Math.max(1, Math.floor(k))))].sort((a, b) => a - b);

  const pass_at_k = uniqKs.map((k) => {
    if (!verifiedTasks.length) return { k, value: 0, n: 0, c: 0 };
    let sum = 0;
    for (const t of verifiedTasks) {
      const entry = t.pass_at_k.find((e) => e.k === k);
      sum += entry ? entry.value : 0;
    }
    const value = Number((sum / verifiedTasks.length).toFixed(6));
    // Carry pooled n/c for transparency (sum across tasks).
    const n = verifiedTasks.reduce((acc, t) => acc + t.n, 0);
    const c = verifiedTasks.reduce((acc, t) => acc + t.c, 0);
    return { k, value, n, c };
  });

  return { num_problems: tasks.length, pass_at_k, perTask };
}
