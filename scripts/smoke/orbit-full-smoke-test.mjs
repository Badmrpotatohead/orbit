#!/usr/bin/env node

import { spawn } from '../../src/managed-child-process.js';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  ensureTestProject,
  launchBuiltApp,
  pollHealth,
  requestJson,
  waitForQuietQueue,
} from './orbit-smoke-test.mjs';
import {
  RUNNER_MATRIX,
  ensureGitRepo,
  runRunnerSmoke,
} from './orbit-runner-matrix-smoke.mjs';

const DEFAULT_HEALTH_TIMEOUT_MS = 75_000;
const DEFAULT_FULL_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;
const DEFAULT_DELETE_TIMEOUT_MS = 20_000;
const DEFAULT_DELETE_INTERVAL_MS = 500;

class FullSmokeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'FullSmokeError';
    this.details = details;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function resolveBaseUrl() {
  const explicitBaseUrl = normalizeBaseUrl(process.env.ORBIT_SMOKE_BASE_URL);
  if (explicitBaseUrl) return explicitBaseUrl;
  const port = process.env.ORBIT_SMOKE_PORT || process.env.ORBIT_PORT || '4853';
  return `http://127.0.0.1:${port}`;
}

function makeSmokeRunId() {
  return randomBytes(18).toString('hex');
}

async function createSmokeSandboxDir(options = {}) {
  const root = options.root || tmpdir();
  const now = options.now || new Date();
  const stamp = now.toISOString().replace(/[^0-9A-Za-z]/g, '');
  const random = options.random || randomBytes(6).toString('hex');
  const dir = path.join(root, `orbit-smoke-${stamp}-${random}`);
  await mkdir(dir, { recursive: false });
  return dir;
}

function isPathInside(parent, candidate) {
  const resolvedParent = path.resolve(parent);
  const resolvedCandidate = path.resolve(candidate);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

async function assertRuntimeIsolation(baseUrl, token, sandboxDir) {
  const result = await requestJson(baseUrl, '/api/smoke/runtime-paths', {
    timeoutMs: 15_000,
    headers: { 'x-orbit-smoke-token': token },
  });
  if (!result.ok || result.payload?.ok !== true) {
    throw new FullSmokeError(`Runtime isolation proof failed: HTTP ${result.status}`, { payload: result.payload });
  }
  const payload = result.payload;
  const paths = payload.paths || {};
  const required = ['orbitDir', 'queueDb', 'vaultPath', 'projectRegistryPath', 'capturesDir'];
  for (const key of required) {
    if (!paths[key] || !isPathInside(sandboxDir, paths[key])) {
      throw new FullSmokeError(`Runtime isolation proof failed: ${key} is outside sandbox`, { paths, sandboxDir });
    }
  }
  if (!isPathInside(sandboxDir, payload.orbitConfigDir)) {
    throw new FullSmokeError('Runtime isolation proof failed: ORBIT_CONFIG_DIR is outside sandbox', { payload, sandboxDir });
  }
  return payload;
}

async function readNonEmpty(filePath) {
  try {
    const st = await stat(filePath);
    if (!st.isFile() || st.size <= 0) return false;
    const body = await readFile(filePath, 'utf8');
    return body.trim().length > 0;
  } catch {
    return false;
  }
}

function defaultAgyCliCandidates(env = process.env) {
  const candidates = [];
  if (process.platform === 'win32') {
    if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    candidates.push('agy.exe', 'agy');
  } else {
    candidates.push('agy');
  }
  return candidates;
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

async function firstHealthyAgyCli(candidates, commandRunner = runCommand) {
  const seen = new Set();
  for (const candidate of candidates.filter(Boolean)) {
    const key = process.platform === 'win32' ? String(candidate).toLowerCase() : String(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await commandRunner(candidate, ['--version']);
    if (result?.ok) return candidate;
  }
  return null;
}

async function credentialPreflight(options = {}) {
  const homeDir = options.homeDir || homedir();
  const sandboxDir = path.resolve(options.sandboxDir || '');
  const commandRunner = options.commandRunner || runCommand;
  const env = options.env || process.env;

  const outside = (filePath) => !sandboxDir || !isPathInside(sandboxDir, filePath);
  const claudeCandidates = [
    path.join(homeDir, '.claude.json'),
    path.join(homeDir, '.claude', '.credentials.json'),
  ];
  const codexCandidates = [
    path.join(homeDir, '.codex', 'auth.json'),
    path.join(homeDir, '.codex', 'config.toml'),
  ];
  const agySettingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');

  const claudePath = (await Promise.all(claudeCandidates.map(async (p) => (outside(p) && await readNonEmpty(p)) ? p : null))).find(Boolean);
  const codexPath = (await Promise.all(codexCandidates.map(async (p) => (outside(p) && await readNonEmpty(p)) ? p : null))).find(Boolean);
  const agySettingsAvailable = outside(agySettingsPath) && await readNonEmpty(agySettingsPath);
  const agyCli = await firstHealthyAgyCli(options.agyCliCandidates || defaultAgyCliCandidates(env), commandRunner);

  const results = {
    claude: {
      ok: !!claudePath,
      authSource: claudePath ? 'os-user-level' : null,
      authPath: claudePath || null,
      sandboxVaultTouched: false,
      message: claudePath ? 'Claude Code auth file is outside ORBIT_CONFIG_DIR.' : 'Claude Code auth file not found outside ORBIT_CONFIG_DIR.',
    },
    codex: {
      ok: !!codexPath,
      authSource: codexPath ? 'os-user-level' : null,
      authPath: codexPath || null,
      sandboxVaultTouched: false,
      message: codexPath ? 'Codex CLI auth/config is outside ORBIT_CONFIG_DIR.' : 'Codex CLI auth/config not found outside ORBIT_CONFIG_DIR.',
    },
    antigravity: {
      ok: !!agySettingsAvailable && !!agyCli,
      authSource: agySettingsAvailable ? 'os-user-level' : null,
      authPath: agySettingsAvailable ? agySettingsPath : null,
      cliPath: agyCli,
      sandboxVaultTouched: false,
      message: agySettingsAvailable && agyCli
        ? 'Antigravity settings and CLI are outside ORBIT_CONFIG_DIR.'
        : 'isolated Antigravity auth unavailable',
    },
  };

  if (!results.claude.ok) throw new FullSmokeError('isolated Claude Code auth unavailable', { credentials: results });
  if (!results.codex.ok) throw new FullSmokeError('isolated Codex auth unavailable', { credentials: results });
  if (!results.antigravity.ok) throw new FullSmokeError('isolated Antigravity auth unavailable', { credentials: results });
  return results;
}

function selectSmokeRowsForAutoApproval(rows, context) {
  const startedAtMs = Number(context?.startedAtMs || 0);
  const runId = String(context?.runId || '');
  const autoApprove = context?.autoApprove === true || context?.autoApprove === '1';
  const sandboxOk = context?.sandboxOk === true;
  return (rows || []).map((row) => {
    const metadata = typeof row.metadata === 'string'
      ? (() => { try { return JSON.parse(row.metadata) || {}; } catch { return {}; } })()
      : (row.metadata || {});
    const queuedAtMs = Number(metadata.smokeQueuedAtMs || 0);
    const ok = !!autoApprove
      && sandboxOk
      && metadata.smokeTest === true
      && metadata.smokeRunId === runId
      && Number.isFinite(queuedAtMs)
      && queuedAtMs > startedAtMs;
    return { row, approve: ok };
  });
}

async function autoApproveSmokeRows(baseUrl, token, ids) {
  const result = await requestJson(baseUrl, '/api/smoke/auto-approve', {
    method: 'POST',
    timeoutMs: 15_000,
    headers: { 'x-orbit-smoke-token': token },
    body: { ids },
  });
  if (!result.ok || result.payload?.ok !== true) {
    throw new FullSmokeError(`Smoke auto-approval failed: HTTP ${result.status}`, { payload: result.payload });
  }
  return result.payload;
}

function processIsGone(child) {
  if (!child?.pid) return true;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  try {
    process.kill(child.pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function waitForExit(child, timeoutMs) {
  if (!child || processIsGone(child)) return true;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function healthEndpointDown(baseUrl) {
  for (const route of ['/api/health', '/health']) {
    try {
      const result = await requestJson(baseUrl, route, { timeoutMs: 800 });
      if (result.ok) return false;
    } catch {
      // Expected when the process is down.
    }
  }
  return true;
}

async function waitForHealthDown(baseUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await healthEndpointDown(baseUrl)) return true;
    await sleep(500);
  }
  return false;
}

async function forceKillProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    await runCommand('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

async function terminateLaunchedInstance(launchedApp, baseUrl, options = {}) {
  const child = launchedApp?.child;
  const timeoutMs = options.timeoutMs || DEFAULT_SHUTDOWN_TIMEOUT_MS;
  if (!child) return { ok: true, exited: true, healthDown: await waitForHealthDown(baseUrl, 1000), forced: false };
  try { child.kill(); } catch { /* force path below */ }
  let exited = await waitForExit(child, timeoutMs);
  let forced = false;
  if (!exited && !processIsGone(child)) {
    forced = true;
    await forceKillProcessTree(child.pid);
    exited = await waitForExit(child, 5000) || processIsGone(child);
  }
  const healthDown = await waitForHealthDown(baseUrl, 5000);
  return { ok: exited && healthDown && !forced, exited, healthDown, forced, pid: child.pid };
}

async function cleanupTempDir(tempDir, options = {}) {
  if (boolEnv('ORBIT_SMOKE_KEEP_TEMP') || options.keep) {
    return { ok: true, kept: true, path: tempDir, attempts: 0 };
  }
  const timeoutMs = options.timeoutMs || DEFAULT_DELETE_TIMEOUT_MS;
  const intervalMs = options.intervalMs || DEFAULT_DELETE_INTERVAL_MS;
  const rmFn = options.rmFn || rm;
  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  let lastError = null;
  while (Date.now() <= deadline) {
    attempts += 1;
    try {
      await rmFn(tempDir, { recursive: true, force: true });
      if (!existsSync(tempDir)) return { ok: true, kept: false, path: tempDir, attempts };
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  return { ok: false, kept: false, path: tempDir, attempts, error: lastError?.message || 'delete timed out' };
}

function runnerDetails(result) {
  const meta = result?.runnerMetadata || {};
  const provider = meta.resolvedProvider || 'unknown';
  const model = meta.resolvedModel || meta.rowModel || result?.row?.model || 'unknown';
  const runner = meta.actualRunner || result?.runner?.expectedRunner || 'unknown';
  const assignedRunner = result?.outcome === 'PASS' ? 'match' : 'unknown';
  const artifact = result?.outcome === 'PASS' ? 'verified' : 'unknown';
  const finalizationMismatch = result?.outcome === 'PASS' ? 'none' : 'unknown';
  return `runner=${runner}, provider=${provider}, model=${model}, assignedRunner=${assignedRunner}, artifact=${artifact}, finalizationMismatch=${finalizationMismatch}`;
}

function runnerReportLabel(runnerConfig) {
  return runnerConfig.label;
}

function formatFullReport(state) {
  const lines = [];
  lines.push(`Sandbox: ${state.sandboxPass ? 'PASS' : 'FAIL'} - using ${state.sandboxDir || 'unknown'}`);
  lines.push(`Startup: ${state.startupPass ? 'PASS' : `FAIL - ${state.startupMessage || 'startup failed'}`}`);
  lines.push(`Auto-approval: ${state.autoApprovalPass ? 'PASS' : 'FAIL'} - approved ${state.autoApproved || 0} smoke prompts, ${state.nonSmokeApproved || 0} non-smoke prompts`);
  for (const runnerConfig of RUNNER_MATRIX) {
    const result = (state.results || []).find((item) => item.runner?.key === runnerConfig.key);
    if (!result) {
      lines.push(`${runnerReportLabel(runnerConfig)}: FAIL - not run (${runnerDetails({ runner: runnerConfig })})`);
      continue;
    }
    lines.push(`${runnerReportLabel(runnerConfig)}: ${result.outcome} - ${result.message} (${runnerDetails(result)})`);
  }
  lines.push(`Cleanup: ${state.cleanupPass ? 'PASS' : 'FAIL'} - ${state.cleanupMessage || 'cleanup incomplete'}`);
  lines.push(`Overall: ${state.overallPass ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

async function runFullSmoke() {
  const appPath = process.env.ORBIT_SMOKE_APP_PATH;
  if (!appPath) {
    throw new FullSmokeError('Set ORBIT_SMOKE_APP_PATH to a built Orbit executable. Full smoke must launch the built app.');
  }

  const baseUrl = resolveBaseUrl();
  const sandboxDir = await createSmokeSandboxDir();
  const smokeRunId = makeSmokeRunId();
  const smokeToken = makeSmokeRunId();
  const startedAtMs = Date.now();
  const projectPath = path.join(sandboxDir, 'projects', 'Test');
  const env = {
    ORBIT_CONFIG_DIR: sandboxDir,
    ORBIT_SMOKE_AUTO_APPROVE: '1',
    ORBIT_SMOKE_RUN_ID: smokeRunId,
    ORBIT_SMOKE_TOKEN: smokeToken,
    ORBIT_SMOKE_STARTED_AT_MS: String(startedAtMs),
    ORBIT_SMOKE_TEST_PROJECT_PATH: projectPath,
    ORBIT_SMOKE_PORT: process.env.ORBIT_SMOKE_PORT || process.env.ORBIT_PORT || '4853',
  };

  const state = {
    sandboxDir,
    sandboxPass: false,
    startupPass: false,
    autoApprovalPass: false,
    autoApproved: 0,
    nonSmokeApproved: 0,
    results: [],
    cleanupPass: false,
    cleanupMessage: '',
    overallPass: false,
  };

  let launchedApp = null;
  let cleanupResult = null;
  let terminateResult = null;
  let runError = null;
  try {
    console.log('Orbit smoke test (full isolated runner matrix)');
    console.log(`Sandbox: ${sandboxDir}`);
    console.log('Real runner usage: this test invokes Claude Code, Codex, and Antigravity; real cost/usage may be incurred.');
    launchedApp = await launchBuiltApp(appPath, { env });
    await pollHealth(baseUrl, parseDurationEnv('ORBIT_SMOKE_HEALTH_TIMEOUT_MS', DEFAULT_HEALTH_TIMEOUT_MS));
    state.startupPass = true;
    await assertRuntimeIsolation(baseUrl, smokeToken, sandboxDir);
    state.sandboxPass = true;
    const credentials = await credentialPreflight({ sandboxDir });
    state.credentials = credentials;
    await waitForQuietQueue(baseUrl);
    const projectResult = await ensureTestProject(baseUrl, { localPath: projectPath });
    const project = { ...projectResult, path: projectPath };
    if (!isPathInside(sandboxDir, project.path)) {
      throw new FullSmokeError('Test project path resolved outside smoke sandbox', { project });
    }
    await ensureGitRepo(project.path);

    const deadline = Date.now() + parseDurationEnv('ORBIT_SMOKE_FULL_TIMEOUT_MS', DEFAULT_FULL_TIMEOUT_MS);
    for (const runnerConfig of RUNNER_MATRIX) {
      if (Date.now() > deadline) {
        state.results.push({ runner: runnerConfig, outcome: 'TIMEOUT', message: 'overall full-smoke timeout reached before runner started' });
        continue;
      }
      try {
        const result = await runRunnerSmoke(baseUrl, project, runnerConfig, {
          headers: { 'x-orbit-smoke-token': smokeToken },
          metadata: { smokeTest: true, smokeRunId },
          afterQueue: async ({ queued }) => {
            const approval = await autoApproveSmokeRows(baseUrl, smokeToken, [queued.id]);
            state.autoApproved += Number(approval.approved || 0);
            state.nonSmokeApproved += Number(approval.nonSmokeApproved || 0);
          },
        });
        state.results.push(result);
      } catch (error) {
        state.results.push({ runner: runnerConfig, outcome: 'FAIL', message: error?.message || String(error) });
      }
    }
    state.autoApprovalPass = state.autoApproved === RUNNER_MATRIX.length && state.nonSmokeApproved === 0;
  } catch (error) {
    runError = error;
    state.startupMessage = error?.message || String(error);
  } finally {
    terminateResult = await terminateLaunchedInstance(launchedApp, baseUrl, {
      timeoutMs: parseDurationEnv('ORBIT_SMOKE_SHUTDOWN_TIMEOUT_MS', DEFAULT_SHUTDOWN_TIMEOUT_MS),
    }).catch((error) => ({ ok: false, error: error?.message || String(error) }));
    cleanupResult = await cleanupTempDir(sandboxDir, {
      timeoutMs: parseDurationEnv('ORBIT_SMOKE_DELETE_TIMEOUT_MS', DEFAULT_DELETE_TIMEOUT_MS),
    });
    state.cleanupPass = !!terminateResult?.ok && !!cleanupResult?.ok && !cleanupResult?.kept;
    if (cleanupResult?.kept) {
      state.cleanupMessage = `app closed; sandbox kept at ${sandboxDir}`;
    } else if (terminateResult?.forced) {
      state.cleanupMessage = `forced app termination; sandboxDeleted=${!!cleanupResult?.ok}, leftover=${cleanupResult?.ok ? 'none' : (cleanupResult?.path || sandboxDir)}`;
    } else if (state.cleanupPass) {
      state.cleanupMessage = 'app closed and sandbox deleted';
    } else {
      state.cleanupMessage = `appClosed=${!!terminateResult?.ok}, sandboxDeleted=${!!cleanupResult?.ok}, leftover=${cleanupResult?.path || sandboxDir}`;
    }
  }

  const allRunnersPassed = state.results.length === RUNNER_MATRIX.length
    && state.results.every((result) => result.outcome === 'PASS');
  state.overallPass = state.sandboxPass
    && state.startupPass
    && state.autoApprovalPass
    && allRunnersPassed
    && state.cleanupPass;

  console.log('');
  console.log(formatFullReport(state));

  if (!state.overallPass) {
    if (runError?.details) console.error(JSON.stringify(runError.details, null, 2));
    process.exitCode = 1;
  }
  return state;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFullSmoke().catch((error) => {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = 1;
  });
}

export {
  assertRuntimeIsolation,
  cleanupTempDir,
  credentialPreflight,
  createSmokeSandboxDir,
  formatFullReport,
  isPathInside,
  runFullSmoke,
  selectSmokeRowsForAutoApproval,
  terminateLaunchedInstance,
};
