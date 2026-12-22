#!/usr/bin/env node

import { spawn } from '../../src/managed-child-process.js';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_HEALTH_TIMEOUT_MS = 75_000;
const DEFAULT_QUIET_TIMEOUT_MS = 60_000;
const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_RUN_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

const ACTIVE_STATUSES = new Set([
  'pending',
  'pending_approval',
  'pending_review',
  'pending_confirmation',
  'queued',
  'waiting',
  'retrying',
  'launching',
  'running',
  'awaiting_input',
  'needs_input',
  'stuck',
  'cancel_requested',
  'orphaned',
  'failed_to_cancel',
  'detachment_failed',
]);

const TERMINAL_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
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

class SmokeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SmokeError';
    this.details = details;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function boolEnv(name) {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env[name] || '').toLowerCase());
}

function formatMs(ms) {
  if (!Number.isFinite(ms)) return 'unknown';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function parseJsonMaybe(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function dateToMs(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function printHeader(baseUrl, launchedAppPath) {
  console.log('Orbit smoke test (Part A)');
  console.log('');
  console.log('Expected cost and side effects:');
  console.log('- Queues one low-complexity smoke-test prompt after confirming the queue is quiet.');
  console.log('- Reuses the local Test project or creates it through the local REST project endpoint.');
  console.log('- May spend one low-cost agent run and may require normal queue approval.');
  console.log('- Does not force runners, run a three-runner matrix, verify artifacts, or clean up test rows.');
  if (launchedAppPath) {
    console.log(`- Launches built app: ${launchedAppPath}`);
  }
  console.log(`- Target base URL: ${baseUrl}`);
  console.log('');
}

async function requestJson(baseUrl, route, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = {
    Accept: 'application/json',
    ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers || {}),
  };

  try {
    const response = await fetch(`${baseUrl}${route}`, {
      method: options.method || 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text };
      }
    }
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      payload,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function launchBuiltApp(appPath, options = {}) {
  const resolved = path.resolve(appPath);
  const child = spawn(resolved, [], {
    detached: false,
    stdio: options.stdio || 'ignore',
    windowsHide: true,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });

  child.on('error', (error) => {
    console.error(`Smoke app launch failed: ${error.message}`);
  });

  return {
    path: resolved,
    child,
    stop() {
      if (!child.killed) {
        child.kill();
      }
    },
  };
}

function resolveBaseUrl() {
  const explicitBaseUrl = normalizeBaseUrl(process.env.ORBIT_SMOKE_BASE_URL);
  const appPath = process.env.ORBIT_SMOKE_APP_PATH;

  if (!explicitBaseUrl && !appPath) {
    throw new SmokeError(
      'Set ORBIT_SMOKE_BASE_URL=http://127.0.0.1:<port> for an already-running Orbit instance, or ORBIT_SMOKE_APP_PATH=<path> to launch a built app first.'
    );
  }

  if (explicitBaseUrl) return explicitBaseUrl;

  const port = process.env.ORBIT_SMOKE_PORT || process.env.ORBIT_PORT || '4853';
  return `http://127.0.0.1:${port}`;
}

async function pollHealth(baseUrl, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'health endpoint did not respond';

  while (Date.now() < deadline) {
    for (const route of ['/api/health', '/health']) {
      try {
        const result = await requestJson(baseUrl, route, { timeoutMs: 5_000 });
        if (result.ok) {
          return { route, payload: result.payload };
        }
        lastError = `${route} returned HTTP ${result.status}`;
      } catch (error) {
        lastError = `${route} failed: ${error.message}`;
      }
    }
    await sleep(1_000);
  }

  throw new SmokeError(`Orbit did not become healthy within ${formatMs(timeoutMs)}. Last error: ${lastError}`);
}

function extractItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['items', 'prompts', 'queue', 'rows', 'entries', 'data']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function itemStatus(item) {
  return String(item?.status || item?.queue_status || '').toLowerCase();
}

function itemSummary(item) {
  const id = item?.id ?? item?.queue_id ?? 'unknown';
  const status = itemStatus(item) || 'unknown';
  const project = item?.project || item?.slug || 'unknown';
  const description = item?.description || item?.title || item?.prompt_title || item?.content || '';
  return `id=${id} project=${project} status=${status} ${String(description).slice(0, 80)}`.trim();
}

async function fetchActiveQueueItems(baseUrl) {
  const primary = await requestJson(baseUrl, '/queue/all?activeOnly=true&limit=500', { timeoutMs: 15_000 });
  if (primary.ok) {
    return extractItems(primary.payload).filter((item) => ACTIVE_STATUSES.has(itemStatus(item)));
  }

  const fallback = await requestJson(baseUrl, '/api/queue/ledger', { timeoutMs: 15_000 });
  if (fallback.ok) {
    return extractItems(fallback.payload).filter((item) => ACTIVE_STATUSES.has(itemStatus(item)));
  }

  throw new SmokeError(
    `Could not inspect queue quietness. /queue/all returned HTTP ${primary.status}; /api/queue/ledger returned HTTP ${fallback.status}.`
  );
}

async function waitForQuietQueue(baseUrl, options = {}) {
  const waitForQuiet = boolEnv('ORBIT_SMOKE_WAIT_FOR_QUIET');
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUIET_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const activeItems = await fetchActiveQueueItems(baseUrl);
    if (activeItems.length === 0) {
      return;
    }

    if (!waitForQuiet || Date.now() >= deadline) {
      const summaries = activeItems.slice(0, 5).map(itemSummary).join('\n');
      throw new SmokeError(
        `Orbit queue is not quiet; refusing to interleave smoke prompts. Set ORBIT_SMOKE_WAIT_FOR_QUIET=1 to wait. Active rows:\n${summaries}`
      );
    }

    console.log(`Queue is busy (${activeItems.length} active row(s)); waiting for quiet...`);
    await sleep(DEFAULT_POLL_INTERVAL_MS);
  }
}

async function ensureTestProject(baseUrl, options = {}) {
  const existing = await requestJson(baseUrl, '/api/projects/test/settings', { timeoutMs: 15_000 });
  if (existing.ok && existing.payload?.success !== false) {
    return { slug: 'test', created: false, payload: existing.payload };
  }

  const localPath = options.localPath ||
    process.env.ORBIT_SMOKE_TEST_PROJECT_PATH ||
    path.resolve(process.cwd(), 'tmp', 'orbit-smoke-test-project');
  await mkdir(localPath, { recursive: true });

  const create = await requestJson(baseUrl, '/api/projects', {
    method: 'POST',
    timeoutMs: 20_000,
    body: {
      projectName: 'Test',
      slug: 'test',
      localPath,
      createFolder: true,
      scaffoldFiles: false,
      type: 'other',
      stack: 'smoke-test',
    },
  });

  if (create.ok || create.status === 409) {
    return { slug: 'test', created: create.status !== 409, payload: create.payload };
  }

  throw new SmokeError(
    `Could not create Test project through the local REST endpoint. POST /api/projects returned HTTP ${create.status}. Confirm Orbit is running with localhost project APIs enabled.`
  );
}

function buildSmokePrompt() {
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  return `[Orbit Smoke] Prompt #4802-${runId} - Smoke Test Probe
complexity: low
expected_outcome: none

## Context
This is an explicitly opt-in Orbit smoke-test prompt from scripts/smoke/orbit-smoke-test.mjs.

## Task
Do not edit files, do not commit, and do not launch additional tools unless your runner requires them to complete the prompt. Report that the smoke probe executed.

## Verification
No artifact verification is part of Part A. Orbit will read the queue row metadata to confirm which runner executed this prompt.

## FAILURE CONDITIONS
- Editing files or committing changes during this smoke probe = FAILURE
- Omitting the runner completion report = FAILURE`;
}

async function queuePrompt(baseUrl, projectSlug, options = {}) {
  const content = options.content || buildSmokePrompt();
  const body = {
    content,
    complexity: 'low',
    source: 'cli',
  };
  if (options.metadata && typeof options.metadata === 'object') {
    body.metadata = options.metadata;
  }
  if (options.model || process.env.ORBIT_SMOKE_MODEL) {
    body.model = options.model || process.env.ORBIT_SMOKE_MODEL;
  }

  const result = await requestJson(baseUrl, `/prompt/${encodeURIComponent(projectSlug)}`, {
    method: 'POST',
    timeoutMs: 20_000,
    body,
    headers: options.headers || {},
  });

  if (!result.ok || result.payload?.success === false) {
    throw new SmokeError(
      `Could not queue smoke prompt through POST /prompt/${projectSlug}. HTTP ${result.status}.`,
      { payload: result.payload }
    );
  }

  const id = result.payload?.id ?? result.payload?.queueId ?? result.payload?.promptId;
  if (!id) {
    throw new SmokeError('Queue response did not include a prompt id.', { payload: result.payload });
  }

  return { id, payload: result.payload, enqueuedAtMs: Date.now() };
}

function normalizeQueueRow(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  return payload.item || payload.prompt || payload.row || payload.data || payload;
}

async function readQueueRow(baseUrl, id) {
  const result = await requestJson(baseUrl, `/api/queue/item/${encodeURIComponent(id)}`, { timeoutMs: 15_000 });
  if (!result.ok || result.payload?.success === false) {
    throw new SmokeError(`Could not read queue row ${id}. HTTP ${result.status}.`, { payload: result.payload });
  }
  const row = normalizeQueueRow(result.payload);
  if (!row || typeof row !== 'object') {
    throw new SmokeError(`Queue row ${id} response was not an object.`, { payload: result.payload });
  }
  return row;
}

function extractRunnerMetadata(row) {
  const metadata = parseJsonMaybe(row.metadata);
  return {
    actualRunner: metadata.launchRunner || null,
    claimedBy: row.claimed_by || null,
    launchState: row.launch_state || null,
    launchSessionId: metadata.launchSessionId || null,
    launchCwd: metadata.launchCwd || null,
    resolvedProvider: metadata.resolvedProvider || null,
    resolvedModel: metadata.resolvedModel || null,
    rowModel: row.model || null,
    metadata,
  };
}

async function pollForCompletion(baseUrl, id, options = {}) {
  const queueWaitTimeoutMs = options.queueWaitTimeoutMs ?? DEFAULT_QUEUE_WAIT_TIMEOUT_MS;
  const runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const enqueuedAtMs = options.enqueuedAtMs ?? Date.now();
  let firstStartedAtMs = null;
  let lastRow = null;

  while (true) {
    const row = await readQueueRow(baseUrl, id);
    lastRow = row;
    const status = String(row.status || '').toLowerCase();
    const rowStartedAtMs = dateToMs(row.started_at);
    const rowCompletedAtMs = dateToMs(row.completed_at);

    if (!firstStartedAtMs && (rowStartedAtMs || ['launching', 'running'].includes(status))) {
      firstStartedAtMs = rowStartedAtMs || Date.now();
    }

    if (!firstStartedAtMs && Date.now() - enqueuedAtMs > queueWaitTimeoutMs) {
      throw new SmokeError(
        `Smoke prompt ${id} did not start within queue-wait timeout (${formatMs(queueWaitTimeoutMs)}). Current status: ${status || 'unknown'}.`,
        { row }
      );
    }

    if (firstStartedAtMs && Date.now() - firstStartedAtMs > runTimeoutMs) {
      throw new SmokeError(
        `Smoke prompt ${id} started but did not finish within run timeout (${formatMs(runTimeoutMs)}). Current status: ${status || 'unknown'}.`,
        { row }
      );
    }

    if (TERMINAL_STATUSES.has(status) || rowCompletedAtMs) {
      const runner = extractRunnerMetadata(row);
      if (!runner.actualRunner) {
        throw new SmokeError(
          'Runner metadata unavailable: queue row completed or stopped without metadata.launchRunner. This smoke tool cannot prove which runner executed the prompt.',
          { row, runner }
        );
      }
      const completedAtMs = rowCompletedAtMs || Date.now();
      return {
        row,
        runner,
        queueWaitMs: (firstStartedAtMs || completedAtMs) - enqueuedAtMs,
        runMs: firstStartedAtMs ? completedAtMs - firstStartedAtMs : 0,
      };
    }

    await sleep(pollIntervalMs);
  }
}

async function main() {
  const appPath = process.env.ORBIT_SMOKE_APP_PATH;
  const baseUrl = resolveBaseUrl();
  let launchedApp = null;

  printHeader(baseUrl, appPath);

  try {
    if (appPath) {
      launchedApp = await launchBuiltApp(appPath);
    }

    const health = await pollHealth(baseUrl, parseDurationEnv('ORBIT_SMOKE_HEALTH_TIMEOUT_MS', DEFAULT_HEALTH_TIMEOUT_MS));
    console.log(`Health OK via ${health.route}`);

    await waitForQuietQueue(baseUrl, {
      timeoutMs: parseDurationEnv('ORBIT_SMOKE_QUIET_TIMEOUT_MS', DEFAULT_QUIET_TIMEOUT_MS),
    });
    console.log('Queue quiet check passed');

    const project = await ensureTestProject(baseUrl);
    console.log(`${project.created ? 'Created' : 'Reused'} Test project`);

    const queued = await queuePrompt(baseUrl, project.slug);
    console.log(`Queued smoke prompt id=${queued.id}`);

    const completed = await pollForCompletion(baseUrl, queued.id, {
      enqueuedAtMs: queued.enqueuedAtMs,
      queueWaitTimeoutMs: parseDurationEnv('ORBIT_SMOKE_QUEUE_WAIT_TIMEOUT_MS', DEFAULT_QUEUE_WAIT_TIMEOUT_MS),
      runTimeoutMs: parseDurationEnv('ORBIT_SMOKE_RUN_TIMEOUT_MS', DEFAULT_RUN_TIMEOUT_MS),
      pollIntervalMs: parseDurationEnv('ORBIT_SMOKE_POLL_INTERVAL_MS', DEFAULT_POLL_INTERVAL_MS),
    });

    console.log('');
    console.log('Smoke result: PASS');
    console.log(`Status: ${completed.row.status}`);
    console.log(`Actual runner: ${completed.runner.actualRunner}`);
    console.log(`Queue wait: ${formatMs(completed.queueWaitMs)}`);
    console.log(`Run time: ${formatMs(completed.runMs)}`);
    if (completed.runner.resolvedProvider) console.log(`Resolved provider: ${completed.runner.resolvedProvider}`);
    if (completed.runner.resolvedModel) console.log(`Resolved model: ${completed.runner.resolvedModel}`);
  } finally {
    if (launchedApp && !boolEnv('ORBIT_SMOKE_KEEP_APP')) {
      launchedApp.stop();
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('');
    console.error('Smoke result: FAIL');
    console.error(error instanceof SmokeError ? error.message : error.stack || error.message);
    if (error?.details?.payload) {
      console.error(`Details: ${JSON.stringify(error.details.payload, null, 2)}`);
    }
    process.exitCode = 1;
  });
}

export {
  ensureTestProject,
  extractRunnerMetadata,
  launchBuiltApp,
  pollForCompletion,
  pollHealth,
  queuePrompt,
  requestJson,
  readQueueRow,
  waitForQuietQueue,
};
