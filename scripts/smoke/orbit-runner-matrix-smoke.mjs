#!/usr/bin/env node

import { spawn } from '../../src/managed-child-process.js';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ensureTestProject,
  extractRunnerMetadata,
  pollHealth,
  queuePrompt,
  readQueueRow,
  waitForQuietQueue,
} from './orbit-smoke-test.mjs';

const PROMPT_NUMBER = '4803';
const EXPECTED_FILE_CONTENT = 'ok';
const DEFAULT_HEALTH_TIMEOUT_MS = 75_000;
const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_RUN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_QUIET_TIMEOUT_MS = 60_000;

const MATRIX_TERMINAL_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
  'failed_retry',
  'failed_retrying',
  'failed-retry',
  'failed-retrying',
  'failed_setup',
  'launch_failed',
  'cancelled',
  'canceled',
  'canceled-by-parent',
  'superseded',
  'replaced',
  'cleared_error',
  'timeout',
]);

const RUNNER_MATRIX = [
  {
    key: 'claude',
    label: 'Claude Code',
    expectedRunner: 'claude',
    modelEnv: 'ORBIT_SMOKE_CLAUDE_MODEL',
    fallbackModel: 'claude-haiku-4-5',
    smokeFile: 'smoke/smoke-claude.txt',
  },
  {
    key: 'codex',
    label: 'Codex',
    expectedRunner: 'codex',
    modelEnv: 'ORBIT_SMOKE_CODEX_MODEL',
    fallbackModel: 'gpt-5.4-mini',
    smokeFile: 'smoke/smoke-codex.txt',
  },
  {
    key: 'agy',
    label: 'Antigravity',
    expectedRunner: 'antigravity',
    modelEnv: 'ORBIT_SMOKE_AGY_MODEL',
    fallbackModel: 'gemini-3.5-flash-low',
    smokeFile: 'smoke/smoke-antigravity.txt',
  },
];

class MatrixSmokeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'MatrixSmokeError';
    this.details = details;
  }
}

function boolEnv(name) {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env[name] || '').toLowerCase());
}

function parseDurationEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dateToMs(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function resolveBaseUrl() {
  const explicitBaseUrl = normalizeBaseUrl(process.env.ORBIT_SMOKE_BASE_URL);
  const appPath = process.env.ORBIT_SMOKE_APP_PATH;
  if (!explicitBaseUrl && !appPath) {
    throw new MatrixSmokeError('Set ORBIT_SMOKE_BASE_URL=http://127.0.0.1:<port> for an already-running Orbit instance, or ORBIT_SMOKE_APP_PATH=<path> to launch a built app first.');
  }
  if (explicitBaseUrl) return explicitBaseUrl;
  const port = process.env.ORBIT_SMOKE_PORT || process.env.ORBIT_PORT || '4853';
  return `http://127.0.0.1:${port}`;
}

function modelForRunner(runnerConfig) {
  return process.env[runnerConfig.modelEnv] || process.env.ORBIT_SMOKE_MODEL || runnerConfig.fallbackModel;
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd || process.cwd(),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => resolve({ ok: false, code: null, stdout, stderr, error }));
    child.on('close', (code) => resolve({ ok: code === 0, code, stdout, stderr, error: null }));
  });
}

async function launchBuiltApp(appPath) {
  const resolved = path.resolve(appPath);
  const child = spawn(resolved, [], {
    detached: false,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', (error) => {
    console.error(`Smoke app launch failed: ${error.message}`);
  });
  return {
    stop() {
      if (!child.killed) child.kill();
    },
  };
}

async function request(baseUrl, route, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 15_000);
  try {
    const response = await fetch(`${baseUrl}${route}`, {
      method: options.method || 'GET',
      headers: {
        Accept: options.accept || 'application/json',
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    if (text && (response.headers.get('content-type') || '').includes('json')) {
      try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    } else if (text) {
      payload = { raw: text };
    }
    return { ok: response.ok, status: response.status, payload };
  } finally {
    clearTimeout(timer);
  }
}

function extractItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['entries', 'items', 'prompts', 'queue', 'rows', 'data']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function projectPathFromResult(project) {
  return project?.path ||
    project?.payload?.settings?.path ||
    project?.payload?.settings?.localPath ||
    process.env.ORBIT_SMOKE_TEST_PROJECT_PATH ||
    path.resolve(process.cwd(), 'tmp', 'orbit-smoke-test-project');
}

async function ensureGitRepo(projectPath) {
  await mkdir(projectPath, { recursive: true });
  const check = await runCommand('git', ['rev-parse', '--is-inside-work-tree'], { cwd: projectPath });
  if (!(check.ok && check.stdout.trim() === 'true')) {
    const init = await runCommand('git', ['init'], { cwd: projectPath });
    if (!init.ok) {
      const detail = init.error?.message || init.stderr || init.stdout || `exit ${init.code}`;
      throw new MatrixSmokeError(`Could not initialize git repository in Test project: ${detail}`);
    }
  }
  const email = await runCommand('git', ['config', '--get', 'user.email'], { cwd: projectPath });
  if (!email.ok || !email.stdout.trim()) {
    await runCommand('git', ['config', 'user.email', 'orbit-smoke@example.invalid'], { cwd: projectPath });
  }
  const name = await runCommand('git', ['config', '--get', 'user.name'], { cwd: projectPath });
  if (!name.ok || !name.stdout.trim()) {
    await runCommand('git', ['config', 'user.name', 'Orbit Smoke'], { cwd: projectPath });
  }
}

async function prepareSmokeFile(projectPath, relativeFile) {
  const filePath = path.resolve(projectPath, relativeFile);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `pending-${Date.now()}`, 'utf8');
}

function buildSmokePrompt(runnerConfig) {
  const smokeFile = runnerConfig.smokeFile.replace(/\\/g, '/');
  return `[Orbit Smoke] Prompt #${PROMPT_NUMBER} - ${runnerConfig.label} Smoke Probe
complexity: low

## Context
This is an explicitly opt-in Orbit smoke-test prompt from scripts/smoke/orbit-runner-matrix-smoke.mjs.
The smoke runner requested ${runnerConfig.label} and will verify metadata.launchRunner after this queue row completes.

## Task
Create the directory smoke if needed. Overwrite exactly ${smokeFile} with exactly:
ok

Commit only that file change with a commit subject containing "[Test] Prompt #${PROMPT_NUMBER} - ${runnerConfig.label} smoke".

## Verification
Confirm ${smokeFile} exists and contains exactly "ok".

## FAILURE CONDITIONS
- Creating any smoke file other than ${smokeFile} = FAILURE
- Leaving ${smokeFile} with content other than exactly "ok" = FAILURE
- Omitting the commit = FAILURE`;
}

function rowPromptNumber(row) {
  const raw = row?.prompt_number ?? row?.promptNumber ?? row?.number ?? null;
  return raw == null || raw === '' ? null : String(raw).replace(/^#/, '').trim();
}

function isCompletedStatus(status) {
  return ['completed', 'shipped'].includes(String(status || '').toLowerCase());
}

function isFailedRetryStatus(status) {
  return /failed[-_ ]?retry|retrying/i.test(String(status || ''));
}

function transcriptHasCleanCompletion(text) {
  return /\bAGENT TASK COMPLETED\b/i.test(text) ||
    /<completion_report>[\s\S]*?\bSTATUS:\s*Shipped\b/i.test(text);
}

async function readTranscript(baseUrl, projectSlug, row) {
  const promptNumber = rowPromptNumber(row) || PROMPT_NUMBER;
  const queueRowId = row?.id ?? row?.queueRowId ?? row?.queue_id ?? null;
  if (queueRowId) {
    try {
      const result = await request(
        baseUrl,
        `/api/completions/${encodeURIComponent(projectSlug)}/${encodeURIComponent(promptNumber)}/raw-log?queueRowId=${encodeURIComponent(queueRowId)}&download=1`,
        { timeoutMs: 15_000, accept: 'text/plain' }
      );
      if (result.ok && typeof result.payload?.raw === 'string') return result.payload.raw;
    } catch {
      // Local file fallback below.
    }
  }
  const rawLogPath = row?.log_path || row?.prompt_log_path || null;
  if (rawLogPath && existsSync(rawLogPath)) {
    try { return await readFile(rawLogPath, 'utf8'); } catch { return ''; }
  }
  return '';
}

async function fetchCompletionEntry(baseUrl, projectSlug, row) {
  const promptNumber = rowPromptNumber(row);
  const queueRowId = Number(row?.id ?? row?.queueRowId ?? row?.queue_id ?? 0);
  try {
    await request(baseUrl, `/completions/${encodeURIComponent(projectSlug)}/refresh`, {
      method: 'POST',
      timeoutMs: 30_000,
      body: {},
    });
  } catch {
    // Best-effort refresh.
  }

  const routes = [];
  if (promptNumber) routes.push(`/completions/${encodeURIComponent(projectSlug)}?number=${encodeURIComponent(promptNumber)}&count=50`);
  routes.push(`/completions/${encodeURIComponent(projectSlug)}?count=100`);
  for (const route of routes) {
    try {
      const result = await request(baseUrl, route, { timeoutMs: 20_000 });
      if (!result.ok) continue;
      const entries = extractItems(result.payload);
      const byRow = Number.isFinite(queueRowId) && queueRowId > 0
        ? entries.find((entry) => Number(entry?.queueRowId ?? entry?.queue_row_id ?? 0) === queueRowId)
        : null;
      if (byRow) return byRow;
      if (promptNumber) {
        const byNumber = entries.find((entry) => String(entry?.number ?? '').toLowerCase() === promptNumber.toLowerCase());
        if (byNumber) return byNumber;
      }
    } catch {
      // Try next route.
    }
  }
  return null;
}

function changedFilesFromRecord(row, completionEntry) {
  const metadata = typeof row?.metadata === 'string'
    ? (() => { try { return JSON.parse(row.metadata); } catch { return {}; } })()
    : (row?.metadata || {});
  const candidates = [
    row?.changedFiles,
    row?.changed_files,
    row?.filesChanged,
    row?.files_changed,
    metadata.changedFiles,
    metadata.changed_files,
    metadata.filesChanged,
    completionEntry?.changedFiles,
    completionEntry?.changed_files,
    completionEntry?.filesChanged,
    completionEntry?.files_changed,
  ];
  const out = [];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) out.push(String(item));
    } else if (typeof candidate === 'string') {
      for (const item of candidate.split(/[\r\n,]+/)) out.push(item.trim());
    }
  }
  return [...new Set(out.filter(Boolean).map((file) => file.replace(/\\/g, '/')))];
}

function recordIncludesFile(files, expectedFile) {
  const normalizedExpected = expectedFile.replace(/\\/g, '/').toLowerCase();
  return files.some((file) => {
    const normalized = file.replace(/\\/g, '/').toLowerCase();
    return normalized === normalizedExpected || normalized.endsWith(`/${normalizedExpected}`);
  });
}

async function verifySmokeFile(projectPath, relativeFile) {
  try {
    const content = await readFile(path.resolve(projectPath, relativeFile), 'utf8');
    return content === EXPECTED_FILE_CONTENT
      ? { ok: true }
      : { ok: false, reason: `file content mismatch: ${JSON.stringify(content)}` };
  } catch (error) {
    return { ok: false, reason: `file missing/unreadable: ${error.message}` };
  }
}

function classifyFinalizationMismatch(row, transcript) {
  const status = String(row?.status || '').toLowerCase();
  return (status === 'failed' || isFailedRetryStatus(status)) && transcriptHasCleanCompletion(transcript);
}

async function runRunnerSmoke(baseUrl, project, runnerConfig, options = {}) {
  if (runnerConfig.key === 'agy' && boolEnv('ORBIT_SMOKE_ALLOW_SKIP_AGY')) {
    return { runner: runnerConfig, outcome: 'SKIP', message: 'explicitly skipped by ORBIT_SMOKE_ALLOW_SKIP_AGY=1' };
  }

  await prepareSmokeFile(project.path, runnerConfig.smokeFile);
  const smokeQueuedAtMs = Date.now();
  const queued = await queuePrompt(baseUrl, project.slug, {
    model: modelForRunner(runnerConfig),
    content: buildSmokePrompt(runnerConfig),
    metadata: options.metadata
      ? { ...options.metadata, smokeRunner: runnerConfig.key, smokeQueuedAtMs }
      : undefined,
    headers: options.headers || {},
  });
  if (typeof options.afterQueue === 'function') {
    await options.afterQueue({ queued, runnerConfig });
  }

  const completed = await pollForMatrixCompletion(baseUrl, queued.id, {
    enqueuedAtMs: queued.enqueuedAtMs,
    queueWaitTimeoutMs: parseDurationEnv('ORBIT_SMOKE_QUEUE_WAIT_TIMEOUT_MS', DEFAULT_QUEUE_WAIT_TIMEOUT_MS),
    runTimeoutMs: parseDurationEnv('ORBIT_SMOKE_RUN_TIMEOUT_MS', DEFAULT_RUN_TIMEOUT_MS),
    pollIntervalMs: parseDurationEnv('ORBIT_SMOKE_POLL_INTERVAL_MS', DEFAULT_POLL_INTERVAL_MS),
  });

  const row = { ...completed.row, ...(await readQueueRow(baseUrl, queued.id)) };
  const runner = extractRunnerMetadata(row);
  const transcript = await readTranscript(baseUrl, project.slug, row);
  if (classifyFinalizationMismatch(row, transcript)) {
    return { runner: runnerConfig, runnerMetadata: runner, row, outcome: 'FAIL', message: `completed as ${row.status || 'unknown'}; possible finalization regression (#4791-class)` };
  }
  if (!runner.actualRunner) {
    const rowMessage = row?.error || row?.stderr || row?.completion_notes || '';
    return { runner: runnerConfig, runnerMetadata: runner, row, outcome: 'FAIL', message: `runner verification unavailable: metadata.launchRunner missing${rowMessage ? ` (${String(rowMessage).slice(0, 180)})` : ''}` };
  }
  if (runner.actualRunner !== runnerConfig.expectedRunner) {
    return { runner: runnerConfig, runnerMetadata: runner, row, outcome: 'FAIL', message: `runner verification mismatch: requested ${runnerConfig.expectedRunner}, actual ${runner.actualRunner}` };
  }
  if (!isCompletedStatus(row.status)) {
    return { runner: runnerConfig, runnerMetadata: runner, row, outcome: 'FAIL', message: `queue row ended as ${row.status || 'unknown'}` };
  }

  const completionEntry = await fetchCompletionEntry(baseUrl, project.slug, row);
  const changedFiles = changedFilesFromRecord(row, completionEntry);
  if (!recordIncludesFile(changedFiles, runnerConfig.smokeFile)) {
    return { runner: runnerConfig, runnerMetadata: runner, row, completionEntry, changedFiles, outcome: 'FAIL', message: `changed-files/artifact record missing ${runnerConfig.smokeFile}` };
  }

  const fileCheck = await verifySmokeFile(project.path, runnerConfig.smokeFile);
  if (!fileCheck.ok) {
    return { runner: runnerConfig, runnerMetadata: runner, row, completionEntry, changedFiles, outcome: 'FAIL', message: fileCheck.reason };
  }

  return { runner: runnerConfig, runnerMetadata: runner, row, completionEntry, changedFiles, outcome: 'PASS', message: `shipped #${PROMPT_NUMBER} and wrote ${runnerConfig.smokeFile}` };
}

async function pollForMatrixCompletion(baseUrl, id, options = {}) {
  const queueWaitTimeoutMs = options.queueWaitTimeoutMs ?? DEFAULT_QUEUE_WAIT_TIMEOUT_MS;
  const runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const enqueuedAtMs = options.enqueuedAtMs ?? Date.now();
  let firstStartedAtMs = null;

  while (true) {
    const row = await readQueueRow(baseUrl, id);
    const status = String(row.status || '').toLowerCase();
    const rowStartedAtMs = dateToMs(row.started_at);
    const rowCompletedAtMs = dateToMs(row.completed_at);

    if (!firstStartedAtMs && (rowStartedAtMs || ['launching', 'running'].includes(status))) {
      firstStartedAtMs = rowStartedAtMs || Date.now();
    }

    if (MATRIX_TERMINAL_STATUSES.has(status) || rowCompletedAtMs) {
      const completedAtMs = rowCompletedAtMs || Date.now();
      return {
        row,
        queueWaitMs: (firstStartedAtMs || completedAtMs) - enqueuedAtMs,
        runMs: firstStartedAtMs ? completedAtMs - firstStartedAtMs : 0,
      };
    }

    if (!firstStartedAtMs && Date.now() - enqueuedAtMs > queueWaitTimeoutMs) {
      throw new MatrixSmokeError(
        `queued but did not start within ${Math.round(queueWaitTimeoutMs / 60000)} minutes`,
        { row }
      );
    }

    if (firstStartedAtMs && Date.now() - firstStartedAtMs > runTimeoutMs) {
      throw new MatrixSmokeError(
        `queued but did not finish within ${Math.round(runTimeoutMs / 60000)} minutes`,
        { row }
      );
    }

    await sleep(pollIntervalMs);
  }
}

function reportLine(result) {
  const message = String(result.message || '').replace(/\s+/g, ' ').trim();
  if (result.outcome === 'PASS') return `${result.runner.label}: PASS - ${message}`;
  if (result.outcome === 'SKIP') return `${result.runner.label}: SKIP - ${message}`;
  if (result.outcome === 'TIMEOUT') return `${result.runner.label}: TIMEOUT - ${message}`;
  return `${result.runner.label}: FAIL - ${message}`;
}

function printReport(startupPassed, results, message = '') {
  console.log(`Startup: ${startupPassed ? 'PASS' : `FAIL - ${String(message).replace(/\s+/g, ' ').trim()}`}`);
  for (const runnerConfig of RUNNER_MATRIX) {
    const existing = results.find((result) => result.runner.key === runnerConfig.key);
    const fallback = startupPassed
      ? `not run because preflight failed: ${String(message).replace(/\s+/g, ' ').trim()}`
      : 'not run because startup failed';
    console.log(existing ? reportLine(existing) : `${runnerConfig.label}: FAIL - ${fallback}`);
  }
  const agySkipAllowed = boolEnv('ORBIT_SMOKE_ALLOW_SKIP_AGY');
  const overallPass = startupPassed && results.length === RUNNER_MATRIX.length && results.every((result) => (
    result.outcome === 'PASS' || (agySkipAllowed && result.runner.key === 'agy' && result.outcome === 'SKIP')
  ));
  console.log(`Overall: ${overallPass ? 'PASS' : 'FAIL'}`);
  if (!overallPass) process.exitCode = 1;
}

async function main() {
  const results = [];
  let startupPassed = false;
  let launchedApp = null;
  try {
    const baseUrl = resolveBaseUrl();
    console.log('Orbit smoke test (Part B runner matrix)');
    console.log(`Target base URL: ${baseUrl}`);
    if (process.env.ORBIT_SMOKE_APP_PATH) launchedApp = await launchBuiltApp(process.env.ORBIT_SMOKE_APP_PATH);
    const health = await pollHealth(baseUrl, parseDurationEnv('ORBIT_SMOKE_HEALTH_TIMEOUT_MS', DEFAULT_HEALTH_TIMEOUT_MS));
    console.log(`Health OK via ${health.route}`);
    startupPassed = true;
    await waitForQuietQueue(baseUrl, { timeoutMs: parseDurationEnv('ORBIT_SMOKE_QUIET_TIMEOUT_MS', DEFAULT_QUIET_TIMEOUT_MS) });
    const projectResult = await ensureTestProject(baseUrl);
    const project = { ...projectResult, path: projectPathFromResult(projectResult) };
    await ensureGitRepo(project.path);

    for (const runnerConfig of RUNNER_MATRIX) {
      try {
        const result = await runRunnerSmoke(baseUrl, project, runnerConfig);
        results.push(result);
      } catch (error) {
        const message = error?.message || String(error);
        const timeout = /timeout|did not start|did not finish/i.test(message);
        results.push({ runner: runnerConfig, outcome: timeout ? 'TIMEOUT' : 'FAIL', message });
      }
    }
    printReport(startupPassed, results);
  } catch (error) {
    printReport(startupPassed, results, error?.message || String(error));
  } finally {
    if (launchedApp && !boolEnv('ORBIT_SMOKE_KEEP_APP')) launchedApp.stop();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = 1;
  });
}

export {
  RUNNER_MATRIX,
  buildSmokePrompt,
  ensureGitRepo,
  printReport,
  runRunnerSmoke,
};
