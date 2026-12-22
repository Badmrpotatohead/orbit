import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import WebSocket from 'ws';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'tests', 'fixtures');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const FORBIDDEN_CHILD_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GEMINI_CONFIG_DIR',
  'ORBIT_UNRELATED_CANARY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'BROWSER',
  'CHROME_PATH',
  'PLAYWRIGHT_BROWSERS_PATH',
];

function assertIsolatedChildEnvironment(observation, label) {
  const envKeys = new Set(
    (observation?.envKeys || []).map(key => String(key).toUpperCase()),
  );
  for (const forbidden of FORBIDDEN_CHILD_ENV_KEYS) {
    assert.equal(envKeys.has(forbidden), false, `${label} inherited ${forbidden}`);
  }
}

function assertOneNormalFinalizer(combinedLogs, rowId) {
  const normalFinalizers = combinedLogs.match(new RegExp(
    `\\[finalize-trace\\] q${rowId} event=finalizer-enter detail=finalizer=normal-exit`,
    'g',
  )) || [];
  assert.equal(normalFinalizers.length, 1, combinedLogs.slice(-16000));
}

function finalizerEnterCount(combinedLogs, rowId) {
  return (combinedLogs.match(new RegExp(
    `\\[finalize-trace\\] q${rowId} event=finalizer-enter`,
    'g',
  )) || []).length;
}

function releaseGateEnv() {
  const env = { ...process.env, MEMTRACE_PRECOMMIT: 'off' };
  delete env.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let index = 0; Number.isFinite(configCount) && index < configCount; index += 1) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  delete env.GIT_CONFIG_COUNT;
  return env;
}

const run = (command, args, cwd) => execFileAsync(command, args, {
  cwd,
  env: releaseGateEnv(),
  windowsHide: true,
  maxBuffer: 8 * 1024 * 1024,
});

async function git(cwd, ...args) {
  return (await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], cwd)).stdout.trim();
}

async function readQueueDbSnapshot(localElectron, dbPath, rowId) {
  const source = [
    "const Database = require('better-sqlite3');",
    "const db = new Database(process.argv[1], { readonly: true, fileMustExist: true });",
    "const rowId = Number(process.argv[2]);",
    "const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);",
    "const history = db.prepare('SELECT * FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id ASC').all(rowId);",
    "process.stdout.write(JSON.stringify({ row, history }));",
  ].join('');
  const result = await execFileAsync(localElectron, ['-e', source, dbPath, String(rowId)], {
    cwd: root,
    env: {
      ...releaseGateEnv(),
      ELECTRON_RUN_AS_NODE: '1',
    },
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(result.stdout);
}

async function makeRepo(base, name = 'capacity-project') {
  const work = path.join(base, name);
  const origin = path.join(base, `${name}-origin.git`);
  await mkdir(work, { recursive: true });
  await git(base, 'init', '--bare', origin);
  await git(work, 'init');
  await git(work, 'config', 'user.email', 'release-gate@example.invalid');
  await git(work, 'config', 'user.name', 'Orbit Release Gate');
  await writeFile(path.join(work, 'README.md'), 'capacity gate\n');
  await writeFile(path.join(work, '.gitignore'), '.orbit/\n');
  await writeFile(path.join(work, 'COMPLETION_LOG.md'), '# Completion Log — Release Gate\n');
  await writeFile(path.join(work, 'COMPLETION_LOG.archive.md'), '# Completion Log Archive — Release Gate\n');
  await git(work, 'add', '.');
  await git(work, 'commit', '-m', 'fixture baseline');
  await git(work, 'remote', 'add', 'origin', origin);
  await git(work, 'push', '-u', 'origin', 'HEAD');
  return { work, origin, baseline: await git(work, 'rev-parse', 'HEAD') };
}

async function request(baseUrl, route, { method = 'GET', body, headers = {} } = {}) {
  const retryableMethod = ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'].includes(method);
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      break;
    } catch (error) {
      if (!retryableMethod || attempt >= 8) throw error;
      await sleep(250);
    }
  }
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  assert.equal(response.ok, true, `${method} ${route} failed: ${response.status} ${text}`);
  return payload;
}

async function queuePrompt(baseUrl, variant, extraLines = [], {
  expectedOutcome = 'commit',
  project = 'gate_capacity',
  stubFile = null,
} = {}) {
  const response = await request(baseUrl, `/prompt/${project}`, {
    method: 'POST',
    body: {
      content: [
        `[Orbit] Prompt #5865 — ${variant}`,
        'complexity: low',
        `expected_outcome: ${expectedOutcome}`,
        `STUB_VARIANT: ${variant}`,
        `STUB_FILE: ${stubFile || (variant === 'pty-capacity-blocker'
          ? 'capacity-blocker-fixture.txt'
          : 'capacity-target-fixture.txt')}`,
        ...extraLines,
        '',
      ].join('\n'),
      complexity: 'low',
      expected_outcome: expectedOutcome,
      outcome_paths: expectedOutcome === 'commit'
        ? [stubFile || (variant === 'pty-capacity-blocker'
          ? 'capacity-blocker-fixture.txt'
          : 'capacity-target-fixture.txt')]
        : [],
      model: 'claude-sonnet-4-6',
      source: 'release-gate',
    },
  });
  const id = Number(response.id || response.queueId || response.promptId);
  assert.equal(Number.isSafeInteger(id) && id > 0, true, JSON.stringify(response));
  const queuedRow = await request(baseUrl, `/api/queue/item/${id}`);
  const canonicalContent = `${
    String(queuedRow.content || '')
      .replaceAll('{{QUEUE_ROW_ID}}', String(id))
      .trimEnd()
  }\n\n**Queue Row ID:** q${id}\n`;
  await request(baseUrl, `/queue/${project}/${id}`, {
    method: 'PATCH',
    body: { content: canonicalContent },
  });
  return { id, response };
}

async function rowById(baseUrl, id) {
  return request(baseUrl, `/api/queue/item/${id}`);
}

function parsedObject(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '{}')); } catch { return {}; }
}

function pipelineSnapshot(store, queueAll, id) {
  const items = Array.isArray(queueAll) ? queueAll : queueAll.items;
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items,
  });
  const item = state.itemsByKey[`queue:${id}`];
  return {
    key: item?.key || `queue:${id}`,
    status: item?.status || null,
    verdict: item?.verdict || null,
    reportedCommitHash: item?.reportedCommitHash || item?.reported_commit_hash || null,
    commitVerifiedHash: item?.commitVerifiedHash || item?.commit_verified_hash || null,
    expectedOutcome: item?.expectedOutcome || item?.expected_outcome || null,
    needsInputQuestion: item?.needsInputQuestion || item?.needs_input_question || null,
    sessionId: item?.sessionId || item?.owner_session_id || null,
    liveSession: item?.liveSession === true,
    terminalState: item?.terminalReason?.state || item?.terminal_reason?.state || null,
    presentation: store.derivePresentation(item),
  };
}

async function waitFor(baseUrl, predicate, {
  timeoutMs = 60_000,
  description = 'condition',
  logs = () => '',
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(100);
  }
  assert.fail(`${description} timed out; last=${JSON.stringify(last)}\n${logs().slice(-8000)}`);
}

async function waitRegisteredPty(baseUrl, project, id, logs) {
  return waitFor(baseUrl, async () => {
    const row = await rowById(baseUrl, id);
    const processes = await request(baseUrl, `/agent/processes?project=${project}`);
    const owners = processes.filter(entry => Number(entry.queueRowId) === id && entry.running);
    if (row.status !== 'running'
      || row.launch_stage !== 'registered_running'
      || !Number(row.owner_pid)
      || !row.owner_session_id
      || owners.length !== 1
      || owners[0]._ptyMode !== true
      || owners[0]._spawnMode !== 'pty') return null;
    return { row, owner: owners[0] };
  }, {
    timeoutMs: 150_000,
    description: `${project} q${id} exact PTY registration`,
    logs,
  });
}

async function releaseRegisteredPty(baseUrl, project, id, barrierFile, logs) {
  const registered = await waitRegisteredPty(baseUrl, project, id, logs);
  assert.equal(registered.owner.pid, registered.row.owner_pid);
  assert.equal(registered.owner.sessionId, registered.row.owner_session_id);
  await writeFile(barrierFile, 'release\n');
  return registered;
}

async function sendAgentTerminalInput(baseUrl, sessionId, data) {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/agent/terminal?session=${encodeURIComponent(sessionId)}`;
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error(`agent terminal input timed out for ${sessionId}`));
    }, 15_000);
    ws.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'input', data }), error => {
        if (error) {
          clearTimeout(timer);
          reject(error);
          return;
        }
        setTimeout(() => {
          clearTimeout(timer);
          try { ws.close(); } catch {}
          resolve();
        }, 100);
      });
    });
  });
}

async function expectAgentTerminalRejection(baseUrl, sessionId) {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/agent/terminal?session=${encodeURIComponent(sessionId)}`;
  const frame = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error(`agent terminal rejection timed out for ${sessionId}`));
    }, 15_000);
    ws.once('error', reject);
    ws.once('message', data => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(JSON.parse(String(data)));
    });
  });
  assert.equal(frame.type, 'error');
}

function loadPipelineStore() {
  const context = vm.createContext({ console, setTimeout, clearTimeout });
  const contractSource = requireText(path.join(root, 'src', 'modules', 'pipeline-item-contract.js'));
  const storeSource = requireText(path.join(root, 'src', 'modules', 'pipeline-store.js'));
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  return context.OrbitPipelineStore;
}

function requireText(file) {
  return process.getBuiltinModule('fs').readFileSync(file, 'utf8');
}

async function runCapacityProjectionRegression(repetition, {
  includeCapacityJourney = true,
  includeOutcomeJourneys = true,
  includeInputJourneys = false,
  includeOrderingJourneys = false,
  includeRestartJourney = false,
} = {}) {
  assert.equal(process.platform, 'win32', 'PROMPT #5865 mandatory PTY gate requires Windows');
  const state = await mkdtemp(path.join(os.tmpdir(), `orbit-pty-golden-5865-${repetition}-`));
  const configDir = path.join(state, 'orbit-state');
  const barrierFile = path.join(state, 'release-capacity-blocker');
  const commitBarrierFile = path.join(state, 'release-exact-commit');
  const noCommitBarrierFile = path.join(state, 'release-declared-no-commit');
  const negativeBarrierFile = path.join(state, 'release-undeclared-no-commit');
  const reportBeforeCommitBarrierFile = path.join(state, 'release-report-before-commit');
  const reportBeforeCommitReadyFile = path.join(state, 'report-before-commit-ready');
  const reportBeforeCommitExitBarrierFile = path.join(state, 'release-report-before-commit-exit');
  const lostExitReadyFile = path.join(state, 'lost-exit-commit-ready');
  const lostExitBarrierFile = path.join(state, 'lost-exit-child-exit');
  const restartFinalizingBarrierFile = path.join(state, 'release-restart-finalizing');
  const restartFinalizingMarker = `ORBIT_5865F_RESTART_${process.pid}_${repetition}`;
  const sentinelQuestionBarrierFile = path.join(state, 'release-sentinel-question');
  const sentinelFinishBarrierFile = path.join(state, 'release-sentinel-finish');
  const nativeQuestionBarrierFile = path.join(state, 'release-native-question');
  const nativeFinishBarrierFile = path.join(state, 'release-native-finish');
  const exitQuestionBarrierFile = path.join(state, 'release-exit-question');
  const parkedExitBarrierFile = path.join(state, 'release-parked-exit');
  const poisonDir = path.join(state, 'provider-poison');
  const poisonMarker = path.join(state, 'PROVIDER_FALLTHROUGH.txt');
  await mkdir(configDir, { recursive: true });
  await mkdir(poisonDir, { recursive: true });
  for (const executable of ['claude', 'codex', 'agy', 'gemini', 'aider']) {
    await writeFile(
      path.join(poisonDir, `${executable}.cmd`),
      `@echo ${executable}>>"${poisonMarker}"\r\n@exit /b 91\r\n`,
    );
  }
  const nodeId = `58650000-0000-4000-8000-00000000000${repetition}`;
  await writeFile(path.join(configDir, 'node_id'), nodeId);
  const repo = await makeRepo(state);
  const commitRepo = await makeRepo(state, 'commit-project');
  const noCommitRepo = await makeRepo(state, 'no-commit-project');
  const sentinelInputRepo = await makeRepo(state, 'sentinel-input-project');
  const nativeInputRepo = await makeRepo(state, 'native-input-project');
  const exitInputRepo = await makeRepo(state, 'exit-input-project');
  const stubPath = path.join(configDir, 'release-gate-stub-agent.mjs');
  await copyFile(path.join(fixtureDir, 'release-gate-stub-agent.mjs'), stubPath);

  const localElectron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const configPath = path.join(configDir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    usePTYAgents: true,
    settings: {
      requireQueueApproval: true,
      usePTYAgents: true,
      parallelMode: 'shared',
      maxParallelSessions: 1,
      maxGlobalParallelSessions: 1,
      codeImpactCheckEnabled: false,
      claudePath: path.join(poisonDir, 'claude.cmd'),
      // Without a numbering authority this node refuses every enqueue with
      // PROMPT_NUMBER_AUTHORITY_UNAVAILABLE (src/server.js:15413), so the gate
      // cannot queue its first prompt. Pin it to this fixture's own node_id.
      promptNumberAuthorityNodeId: nodeId,
      smokeRunner: {
        enabled: true,
        command: localElectron,
        args: [stubPath],
      },
    },
    modelTiers: {
      low: {
        model: 'claude-haiku-4-5',
        provider: 'anthropic',
        authMode: 'subscription',
      },
    },
    projects: {
      gate_capacity: {
        path: repo.work,
        completion_log: 'COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { isolation: 'disabled', dependencyMode: 'none' },
        },
      },
      gate_no_commit: {
        path: noCommitRepo.work,
        completion_log: '.orbit/COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { isolation: 'disabled', dependencyMode: 'none' },
        },
      },
      gate_commit: {
        path: commitRepo.work,
        completion_log: '.orbit/COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { isolation: 'disabled', dependencyMode: 'none' },
        },
      },
      gate_sentinel_input: {
        path: sentinelInputRepo.work,
        completion_log: '.orbit/COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { isolation: 'disabled', dependencyMode: 'none' },
        },
      },
      gate_native_input: {
        path: nativeInputRepo.work,
        completion_log: '.orbit/COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { isolation: 'disabled', dependencyMode: 'none' },
        },
      },
      gate_exit_input: {
        path: exitInputRepo.work,
        completion_log: '.orbit/COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { isolation: 'disabled', dependencyMode: 'none' },
        },
      },
    },
  }, null, 2));

  const runId = `pty-golden-5865-${process.pid}-${repetition}`;
  const serverEnv = {
    ...releaseGateEnv(),
    PATH: `${poisonDir};${process.env.PATH || ''}`,
    ELECTRON_RUN_AS_NODE: '1',
    ORBIT_CONFIG_DIR: configDir,
    ORBIT_RELEASE_GATE_CONFIG: configPath,
    ORBIT_RELEASE_GATE_PORT: '0',
    // Runner authorization is independent from smoke lifecycle mutation.
    // ORBIT_SMOKE_AUTO_APPROVE is deliberately absent in this fixture.
    ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
    ORBIT_RELEASE_GATE_RUN_ID: runId,
    ORBIT_SMOKE_RUN_ID: runId,
    ORBIT_SMOKE_TOKEN: `token-${repetition}`,
    ORBIT_SMOKE_STARTED_AT_MS: String(Date.now() - 1000),
    ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
    CLAUDE_CONFIG_DIR: path.join(state, 'claude-auth-poison'),
    CODEX_HOME: path.join(state, 'codex-auth-poison'),
    GEMINI_CONFIG_DIR: path.join(state, 'gemini-auth-poison'),
    ORBIT_UNRELATED_CANARY: 'must-not-cross',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '*',
    BROWSER: path.join(poisonDir, 'browser-must-not-run.cmd'),
    CHROME_PATH: path.join(poisonDir, 'chrome-must-not-run.cmd'),
    PLAYWRIGHT_BROWSERS_PATH: path.join(poisonDir, 'playwright-must-not-run'),
    ANTHROPIC_API_KEY: 'provider-secret-must-not-cross',
    OPENAI_API_KEY: 'provider-secret-must-not-cross',
    GOOGLE_API_KEY: 'provider-secret-must-not-cross',
  };
  let output = '';
  let currentServerOutput = '';
  let child = null;
  const spawnFixtureServer = ({ crashMarker = null } = {}) => {
    currentServerOutput = '';
    const spawned = spawn(localElectron, [path.join(fixtureDir, 'release-gate-server.mjs')], {
      cwd: root,
      windowsHide: true,
      env: {
        ...serverEnv,
        ...(crashMarker ? { ORBIT_RELEASE_GATE_CRASH_FINALIZING_MARKER: crashMarker } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const capture = chunk => {
      const text = String(chunk || '');
      output += text;
      currentServerOutput += text;
    };
    spawned.stdout.on('data', capture);
    spawned.stderr.on('data', capture);
    child = spawned;
    return spawned;
  };
  spawnFixtureServer({
    crashMarker: includeRestartJourney ? restartFinalizingMarker : null,
  });
  const logs = () => output;
  let baseUrl = '';

  try {
    const ready = await waitFor('', async () => {
      const match = currentServerOutput.match(/RELEASE_GATE_READY (\d+)/);
      if (match) return match;
      if (child.exitCode != null) assert.fail(`release-gate server exited ${child.exitCode}:\n${output}`);
      return null;
    }, { timeoutMs: 45_000, description: 'release-gate server readiness', logs });
    baseUrl = `http://127.0.0.1:${ready[1]}`;
    const store = loadPipelineStore();

    if (includeCapacityJourney) {
    const blocker = await queuePrompt(baseUrl, 'pty-capacity-blocker', [
      `STUB_BARRIER_FILE: ${barrierFile}`,
    ], { expectedOutcome: 'none' });
    await request(baseUrl, `/queue/gate_capacity/${blocker.id}/approve`, { method: 'POST' });
    const blockerLive = await waitFor(baseUrl, async () => {
      const processes = await request(baseUrl, '/agent/processes?project=gate_capacity');
      const processEntry = processes.find(entry => Number(entry.queueRowId) === blocker.id);
      if (!processEntry?.running || processEntry?._ptyMode !== true || !Number(processEntry.pid)) return null;
      const row = await rowById(baseUrl, blocker.id);
      return row.status === 'running' ? { processEntry, row } : null;
    }, {
      timeoutMs: 90_000,
      description: 'real registered PTY blocker',
      logs,
    });
    assert.equal(blockerLive.processEntry._spawnMode, 'pty');
    assert.equal(blockerLive.processEntry.sessionId, `gate_capacity--q${blocker.id}`);
    assert.equal(blockerLive.row.owner_session_id, blockerLive.processEntry.sessionId);

    const target = await queuePrompt(baseUrl, 'pty-capacity-target');
    const approval = await request(baseUrl, `/queue/gate_capacity/${target.id}/approve`, {
      method: 'POST',
    });

    const targetRow = await rowById(baseUrl, target.id);
    const processes = await request(baseUrl, '/agent/processes?project=gate_capacity');
    const targetOwner = processes.find(entry => Number(entry.queueRowId) === target.id) || null;
    const queueAll = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    const pipelineItems = Array.isArray(queueAll) ? queueAll : queueAll.items;
    const targetItem = pipelineItems.find(item => Number(item.queueRowId) === target.id);
    assert.ok(targetItem, `target q${target.id} missing from /queue/all`);

    const metadata = typeof targetRow.metadata === 'string'
      ? JSON.parse(targetRow.metadata || '{}')
      : (targetRow.metadata || {});
    const stateAfterPoll = store.reducePipeline(store.createPipelineState(), {
      type: 'POLL_SNAPSHOT',
      items: pipelineItems,
    });
    const projected = stateAfterPoll.itemsByKey[`queue:${target.id}`];
    const presentation = store.derivePresentation(projected);

    assert.equal(targetRow.status, 'pending');
    assert.equal(targetRow.launch_attempt_id, null);
    assert.equal(targetRow.owner_session_id, null);
    assert.equal(targetRow.owner_pid, null);
    assert.equal(targetOwner, null);
    assert.equal(processes.filter(entry => entry.running).length, 1);

    assert.deepEqual({
      approvalWaiting: approval.waiting === true,
      persistedReason: metadata.prelaunchDeferral?.reason || null,
      projectedReason: targetItem.metadata?.prelaunchDeferral?.reason || null,
      projectedSection: presentation.section,
    }, {
      approvalWaiting: true,
      persistedReason: 'no_execution_slot',
      projectedReason: 'no_execution_slot',
      projectedSection: 'waiting',
    }, `target q${target.id} was capacity-blocked but its normal-route wait projection was not truthful`);

    assert.equal(approval.capacityBlocked, true);
    assert.equal(approval.dependencyBlocked, false);
    assert.equal(approval.waitingReason, 'no_execution_slot');
    assert.equal(approval.capacity.constraint, 'project');
    assert.deepEqual(approval.capacity.project, {
      occupied: 1,
      limit: 1,
      available: false,
      remaining: 0,
    });
    assert.deepEqual(approval.capacity.global, {
      occupied: 1,
      limit: 1,
      available: false,
      remaining: 0,
    });

    // Release only the blocker. The ordinary queue runner must discover the
    // still-pending, pre-approved target; the test never calls spawn directly
    // and never mutates the target into launching.
    await writeFile(barrierFile, 'release\n');
    const blockerReleased = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, blocker.id);
      const live = await request(baseUrl, '/agent/processes?project=gate_capacity');
      const owner = live.find(entry => Number(entry.queueRowId) === blocker.id);
      if (owner?.running || Number(row.owner_pid) || row.owner_session_id) return null;
      return ['finalizing', 'completed', 'partial'].includes(String(row.status)) ? row : null;
    }, {
      timeoutMs: 90_000,
      description: 'capacity blocker live-owner release',
      logs,
    });
    assert.equal(blockerReleased.owner_pid, null);
    assert.equal(blockerReleased.owner_session_id, null);

    const targetRunning = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, target.id);
      const live = await request(baseUrl, '/agent/processes?project=gate_capacity');
      const owner = live.find(entry => Number(entry.queueRowId) === target.id);
      if (row.status !== 'running'
        || row.launch_stage !== 'registered_running'
        || !Number(row.owner_pid)
        || !row.owner_session_id
        || !owner?.running
        || owner?._ptyMode !== true) return null;
      return { row, owner };
    }, {
      timeoutMs: 150_000,
      description: 'existing runner single target PTY registration',
      logs,
    });
    assert.equal(targetRunning.owner.sessionId, `gate_capacity--q${target.id}`);
    assert.equal(targetRunning.row.owner_session_id, targetRunning.owner.sessionId);

    const terminalTarget = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, target.id);
      return ['completed', 'partial', 'failed'].includes(String(row.status)) ? row : null;
    }, {
      timeoutMs: 240_000,
      description: 'single target terminal settlement',
      logs,
    });
    assert.equal(terminalTarget.status, 'completed', JSON.stringify(terminalTarget));
    assert.equal(Number(terminalTarget.verdict_write_seq || 0), 1);
    assert.equal(terminalTarget.owner_pid, null);
    assert.equal(terminalTarget.owner_session_id, null);
    const terminalMetadata = typeof terminalTarget.metadata === 'string'
      ? JSON.parse(terminalTarget.metadata || '{}')
      : (terminalTarget.metadata || {});
    assert.equal(terminalMetadata.prelaunchDeferral, undefined);

    const assignedNumber = String(terminalTarget.prompt_number);
    const attempts = await readFile(
      path.join(repo.work, '.orbit', 'stub-sessions', `${assignedNumber}.attempt`),
      'utf8',
    );
    assert.equal(attempts.trim(), '1');
    const observations = (await readFile(
      path.join(configDir, 'release-gate-child-observations.ndjson'),
      'utf8',
    )).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const exactTargetChildren = observations.filter(item => Number(item.queueRowId) === target.id);
    assert.equal(exactTargetChildren.length, 1, JSON.stringify(observations));
    assertIsolatedChildEnvironment(exactTargetChildren[0], 'target child');

    const combinedLogs = output
      + '\n'
      + await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
    const claimed = combinedLogs.match(new RegExp(
      `\\[queue-claim\\].*row=${target.id}.*result=claimed`,
      'g',
    )) || [];
    assert.equal(claimed.length, 1, combinedLogs.slice(-12000));
    assertOneNormalFinalizer(combinedLogs, target.id);
    assert.doesNotMatch(
      combinedLogs,
      /spawning claude-code|Codex spawned|Antigravity spawned|routing directly to Apollo|\[api-executor\]|\[agent-pretrust\]|\[local-provider\]|authentication failed/i,
    );
    await assert.rejects(readFile(poisonMarker, 'utf8'), /ENOENT/);
    }

    if (includeOutcomeJourneys) {
    const exactCommit = await queuePrompt(
      baseUrl,
      'pty-exact-commit',
      [
        `STUB_BARRIER_FILE: ${commitBarrierFile}`,
        `STUB_REPORT_FILE: ${path.join(configDir, 'release-gate-pty-report-q{{QUEUE_ROW_ID}}.txt')}`,
      ],
      {
        expectedOutcome: 'commit',
        project: 'gate_commit',
        stubFile: 'exact-commit-fixture.txt',
      },
    );
    const commitBeforeApproval = await rowById(baseUrl, exactCommit.id);
    assert.equal(commitBeforeApproval.expected_outcome, 'commit');
    assert.equal(parsedObject(commitBeforeApproval.metadata).expectedOutcomeSource, 'explicit');
    assert.equal(commitBeforeApproval.status, 'pending_approval');
    await request(baseUrl, `/queue/gate_commit/${exactCommit.id}/approve`, {
      method: 'POST',
    });
    await releaseRegisteredPty(
      baseUrl,
      'gate_commit',
      exactCommit.id,
      commitBarrierFile,
      logs,
    );
    const terminalCommit = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, exactCommit.id);
      return ['completed', 'partial', 'failed'].includes(String(row.status)) ? row : null;
    }, {
      timeoutMs: 240_000,
      description: 'exact commit terminal settlement',
      logs,
    });
    assert.equal(terminalCommit.status, 'completed', JSON.stringify(terminalCommit));
    assert.equal(Number(terminalCommit.verdict_write_seq || 0), 1);
    assert.equal(terminalCommit.owner_pid, null);
    assert.equal(terminalCommit.owner_session_id, null);
    const exactCommitHead = await git(commitRepo.work, 'rev-parse', 'HEAD');
    assert.equal(exactCommitHead, terminalCommit.reported_commit_hash);
    assert.equal(exactCommitHead, terminalCommit.commit_verified_hash);
    const exactCommitCount = await git(
      commitRepo.work,
      'rev-list',
      '--count',
      `${commitRepo.baseline}..${exactCommitHead}`,
    );
    const exactCommitLog = await git(
      commitRepo.work,
      'log',
      '--format=%H %s',
      `${commitRepo.baseline}..${exactCommitHead}`,
    );
    assert.equal(exactCommitCount, '1', exactCommitLog);
    assert.deepEqual(
      (await git(commitRepo.work, 'diff', '--name-only', `${commitRepo.baseline}..${exactCommitHead}`))
        .split(/\r?\n/)
        .filter(Boolean),
      ['exact-commit-fixture.txt'],
    );
    assert.equal(await git(commitRepo.work, 'status', '--porcelain=v1', '--untracked-files=all'), '');

    const declaredNoCommit = await queuePrompt(
      baseUrl,
      'pty-expected-no-commit',
      [
        `STUB_BARRIER_FILE: ${noCommitBarrierFile}`,
        `STUB_REPORT_FILE: ${path.join(configDir, 'release-gate-pty-report-q{{QUEUE_ROW_ID}}.txt')}`,
      ],
      {
        expectedOutcome: 'none',
        project: 'gate_no_commit',
        stubFile: 'must-not-be-created.txt',
      },
    );
    const declaredBeforeApproval = await rowById(baseUrl, declaredNoCommit.id);
    assert.equal(declaredBeforeApproval.expected_outcome, 'none');
    assert.equal(parsedObject(declaredBeforeApproval.metadata).expectedOutcomeSource, 'explicit');
    assert.equal(declaredBeforeApproval.status, 'pending_approval');
    await request(baseUrl, `/queue/gate_no_commit/${declaredNoCommit.id}/approve`, {
      method: 'POST',
    });
    await releaseRegisteredPty(
      baseUrl,
      'gate_no_commit',
      declaredNoCommit.id,
      noCommitBarrierFile,
      logs,
    );
    const terminalNoCommit = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, declaredNoCommit.id);
      return ['completed', 'partial', 'failed'].includes(String(row.status)) ? row : null;
    }, {
      timeoutMs: 240_000,
      description: 'declared no-commit terminal settlement',
      logs,
    });
    assert.deepEqual({
      expectedOutcome: terminalNoCommit.expected_outcome,
      status: terminalNoCommit.status,
      reportedCommitHash: terminalNoCommit.reported_commit_hash,
      commitVerifiedHash: terminalNoCommit.commit_verified_hash,
      verdictWriteSeq: Number(terminalNoCommit.verdict_write_seq || 0),
      ownerPid: terminalNoCommit.owner_pid,
      ownerSessionId: terminalNoCommit.owner_session_id,
    }, {
      expectedOutcome: 'none',
      status: 'completed',
      reportedCommitHash: null,
      commitVerifiedHash: null,
      verdictWriteSeq: 1,
      ownerPid: null,
      ownerSessionId: null,
    });
    assert.equal(String(terminalNoCommit.report_status || '').toLowerCase(), 'unchanged');
    assert.equal(terminalNoCommit.commit_verified_at, null);
    assert.equal(await git(noCommitRepo.work, 'rev-parse', 'HEAD'), noCommitRepo.baseline);
    assert.equal(await git(noCommitRepo.work, 'status', '--porcelain=v1', '--untracked-files=all'), '');
    const noCommitEvidence = JSON.stringify({
      terminalReason: parsedObject(terminalNoCommit.terminal_reason),
      metadata: parsedObject(terminalNoCommit.metadata),
      verdict: terminalNoCommit.verdict,
    });
    assert.doesNotMatch(
      noCommitEvidence,
      /FAILED|WORK_NOT_COMMITTED|COMMIT_HELD|EVIDENCE_INCOMPLETE|manual_override|retry/i,
    );

    const firstHistory = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    await sleep(250);
    const secondHistory = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    const firstProjection = pipelineSnapshot(store, firstHistory, declaredNoCommit.id);
    const secondProjection = pipelineSnapshot(store, secondHistory, declaredNoCommit.id);
    assert.deepEqual(secondProjection, firstProjection);
    assert.equal(firstProjection.key, `queue:${declaredNoCommit.id}`);
    assert.equal(firstProjection.status, 'completed');
    assert.equal(firstProjection.expectedOutcome, 'none');
    assert.equal(firstProjection.reportedCommitHash, null);
    assert.equal(firstProjection.commitVerifiedHash, null);

    const undeclaredNoCommit = await queuePrompt(
      baseUrl,
      'pty-expected-no-commit',
      [
        `STUB_BARRIER_FILE: ${negativeBarrierFile}`,
        `STUB_REPORT_FILE: ${path.join(configDir, 'release-gate-pty-report-q{{QUEUE_ROW_ID}}.txt')}`,
      ],
      {
        expectedOutcome: 'commit',
        project: 'gate_no_commit',
        stubFile: 'must-not-be-created.txt',
      },
    );
    const undeclaredBeforeApproval = await rowById(baseUrl, undeclaredNoCommit.id);
    assert.equal(undeclaredBeforeApproval.expected_outcome, 'commit');
    assert.equal(parsedObject(undeclaredBeforeApproval.metadata).expectedOutcomeSource, 'explicit');
    assert.equal(undeclaredBeforeApproval.status, 'pending_approval');
    await request(baseUrl, `/queue/gate_no_commit/${undeclaredNoCommit.id}/approve`, {
      method: 'POST',
    });
    await releaseRegisteredPty(
      baseUrl,
      'gate_no_commit',
      undeclaredNoCommit.id,
      negativeBarrierFile,
      logs,
    );
    const terminalUndeclared = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, undeclaredNoCommit.id);
      return ['completed', 'partial', 'failed'].includes(String(row.status)) ? row : null;
    }, {
      timeoutMs: 240_000,
      description: 'undeclared no-commit fail-closed settlement',
      logs,
    });
    assert.notEqual(terminalUndeclared.status, 'completed', JSON.stringify(terminalUndeclared));
    assert.equal(Number(terminalUndeclared.verdict_write_seq || 0), 1);
    assert.equal(terminalUndeclared.owner_pid, null);
    assert.equal(terminalUndeclared.owner_session_id, null);
    assert.equal(terminalUndeclared.reported_commit_hash, null);
    assert.equal(terminalUndeclared.commit_verified_hash, null);
    assert.match(
      JSON.stringify(parsedObject(terminalUndeclared.terminal_reason)),
      /WORK_NOT_COMMITTED|EVIDENCE_INCOMPLETE|FAILED/i,
    );
    assert.equal(await git(noCommitRepo.work, 'rev-parse', 'HEAD'), noCommitRepo.baseline);
    assert.equal(await git(noCommitRepo.work, 'status', '--porcelain=v1', '--untracked-files=all'), '');

    const finalObservations = (await readFile(
      path.join(configDir, 'release-gate-child-observations.ndjson'),
      'utf8',
    )).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    for (const rowId of [exactCommit.id, declaredNoCommit.id, undeclaredNoCommit.id]) {
      const exactChildren = finalObservations.filter(item => Number(item.queueRowId) === rowId);
      assert.equal(exactChildren.length, 1, JSON.stringify(finalObservations));
      assertIsolatedChildEnvironment(exactChildren[0], `outcome child q${rowId}`);
    }
    const outcomeLogs = output
      + '\n'
      + await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
    for (const rowId of [exactCommit.id, declaredNoCommit.id, undeclaredNoCommit.id]) {
      assertOneNormalFinalizer(outcomeLogs, rowId);
    }
    assert.doesNotMatch(
      outcomeLogs,
      /spawning claude-code|Codex spawned|Antigravity spawned|routing directly to Apollo|\[api-executor\]|\[agent-pretrust\]|\[local-provider\]|authentication failed/i,
    );
    await assert.rejects(readFile(poisonMarker, 'utf8'), /ENOENT/);
    }

    if (includeOrderingJourneys) {
    const ordered = await queuePrompt(
      baseUrl,
      'pty-report-before-commit',
      [
        `STUB_BARRIER_FILE: ${reportBeforeCommitBarrierFile}`,
        `STUB_COMMIT_READY_FILE: ${reportBeforeCommitReadyFile}`,
        `STUB_EXIT_BARRIER_FILE: ${reportBeforeCommitExitBarrierFile}`,
        `STUB_REPORT_FILE: ${path.join(configDir, 'release-gate-pty-report-q{{QUEUE_ROW_ID}}.txt')}`,
      ],
      {
        expectedOutcome: 'commit',
        project: 'gate_commit',
        stubFile: 'report-before-commit-fixture.txt',
      },
    );
    await request(baseUrl, `/queue/gate_commit/${ordered.id}/approve`, { method: 'POST' });
    const registered = await waitRegisteredPty(baseUrl, 'gate_commit', ordered.id, logs);
    const originalPid = Number(registered.owner.pid);
    const originalSessionId = registered.owner.sessionId;
    const baseline = await git(commitRepo.work, 'rev-parse', 'HEAD');
    assert.equal(baseline, commitRepo.baseline);

    await waitFor(baseUrl, async () => {
      const runtimeLogs = output
        + '\n'
        + await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
      return runtimeLogs.includes(
        `[agent-pty] claude: completion_report latched mid-stream`,
      ) ? runtimeLogs : null;
    }, {
      timeoutMs: 90_000,
      description: 'detector-local report latch before commit reachability',
      logs,
    });
    const detectorOnlyRow = await rowById(baseUrl, ordered.id);
    assert.equal(detectorOnlyRow.status, 'running');
    assert.ok(detectorOnlyRow.report_seen_at);
    assert.equal(detectorOnlyRow.report_status, 'shipped');
    assert.equal(detectorOnlyRow.report_summary, 'PTY report-before-commit exact ordering');
    assert.match(String(detectorOnlyRow.reported_commit_hash || ''), /^[0-9a-f]{40}$/);
    assert.equal(detectorOnlyRow.commit_verified_hash, null);
    assert.equal(detectorOnlyRow.commit_verified_at, null);
    assert.equal(Number(detectorOnlyRow.verdict_write_seq || 0), 0);
    assert.equal(detectorOnlyRow.completed_at, null);
    assert.equal(Number(detectorOnlyRow.owner_pid), originalPid);
    assert.equal(detectorOnlyRow.owner_session_id, originalSessionId);
    assert.equal(await git(commitRepo.work, 'rev-parse', 'HEAD'), baseline);
    const detectorOnlyQueue = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    const detectorOnlyProjection = pipelineSnapshot(store, detectorOnlyQueue, ordered.id);
    assert.equal(detectorOnlyProjection.status, 'verifying');
    assert.equal(detectorOnlyProjection.verdict, null);
    assert.equal(detectorOnlyProjection.liveSession, true);
    assert.match(String(detectorOnlyProjection.reportedCommitHash || ''), /^[0-9a-f]{40}$/);
    assert.equal(detectorOnlyProjection.commitVerifiedHash, null);
    const beforeReleaseLog = await readFile(
      path.join(commitRepo.work, '.orbit', 'COMPLETION_LOG.md'),
      'utf8',
    ).catch(() => '');
    assert.doesNotMatch(beforeReleaseLog, /PROMPT #5865\b/i);

    await writeFile(reportBeforeCommitBarrierFile, 'make exact commit reachable\n');
    await waitFor(baseUrl, async () => {
      const ready = await readFile(reportBeforeCommitReadyFile, 'utf8').catch(() => '');
      return /^[0-9a-f]{40}$/.test(ready.trim()) ? ready.trim() : null;
    }, {
      timeoutMs: 30_000,
      description: 'fixture made its exact predeclared commit reachable',
      logs,
    });
    const readyCommit = String(await readFile(reportBeforeCommitReadyFile, 'utf8')).trim();
    assert.equal(await git(commitRepo.work, 'rev-parse', 'HEAD'), readyCommit);
    const verifiedWhileOwned = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, ordered.id);
      if (row.commit_verified_hash !== readyCommit
        || row.reported_commit_hash !== readyCommit
        || row.status !== 'running') return null;
      return row;
    }, {
      timeoutMs: 90_000,
      description: 'exact commit verification after report-only state',
      logs,
    });
    assert.equal(String(verifiedWhileOwned.report_status || '').toLowerCase(), 'shipped');
    assert.equal(verifiedWhileOwned.report_summary, 'PTY report-before-commit exact ordering');
    assert.equal(verifiedWhileOwned.commit_verified_hash, readyCommit);
    assert.equal(verifiedWhileOwned.reported_commit_hash, readyCommit);
    assert.equal(verifiedWhileOwned.status, 'running');
    assert.equal(verifiedWhileOwned.verdict, null);
    assert.equal(Number(verifiedWhileOwned.verdict_write_seq || 0), 0);
    assert.equal(verifiedWhileOwned.completed_at, null);
    assert.equal(verifiedWhileOwned.push_result, null);
    assert.equal(verifiedWhileOwned.owner_pid, originalPid);
    assert.equal(verifiedWhileOwned.owner_session_id, originalSessionId);
    await sleep(750);
    const heldAfterEvidence = await rowById(baseUrl, ordered.id);
    const heldProcesses = await request(baseUrl, '/agent/processes?project=gate_commit');
    assert.equal(heldAfterEvidence.status, 'running');
    assert.equal(heldAfterEvidence.verdict, null);
    assert.equal(heldAfterEvidence.completed_at, null);
    assert.equal(heldAfterEvidence.push_result, null);
    assert.equal(
      heldProcesses.filter(entry => Number(entry.queueRowId) === ordered.id && entry.running).length,
      1,
    );
    const beforeExitLog = await readFile(
      path.join(commitRepo.work, '.orbit', 'COMPLETION_LOG.md'),
      'utf8',
    ).catch(() => '');
    assert.doesNotMatch(beforeExitLog, /PROMPT #5865\b/i);
    await writeFile(reportBeforeCommitExitBarrierFile, 'allow child exit after both signals\n');
    const terminalOrdered = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, ordered.id);
      return ['completed', 'partial', 'failed'].includes(String(row.status)) ? row : null;
    }, {
      timeoutMs: 240_000,
      description: 'report-before-commit terminal convergence',
      logs,
    });
    assert.equal(terminalOrdered.status, 'completed', JSON.stringify(terminalOrdered));
    assert.equal(Number(terminalOrdered.verdict_write_seq || 0), 1);
    assert.equal(terminalOrdered.owner_pid, null);
    assert.equal(terminalOrdered.owner_session_id, null);
    assert.equal(terminalOrdered.reported_commit_hash, readyCommit);
    assert.equal(terminalOrdered.commit_verified_hash, readyCommit);
    const orderedHead = await git(commitRepo.work, 'rev-parse', 'HEAD');
    assert.equal(orderedHead, terminalOrdered.reported_commit_hash);
    assert.equal(
      await git(commitRepo.work, 'rev-list', '--count', `${baseline}..${orderedHead}`),
      '1',
    );
    assert.deepEqual(
      (await git(commitRepo.work, 'diff', '--name-only', `${baseline}..${orderedHead}`))
        .split(/\r?\n/)
        .filter(Boolean),
      ['report-before-commit-fixture.txt'],
    );
    assert.equal(await git(commitRepo.work, 'status', '--porcelain=v1', '--untracked-files=all'), '');

    const firstHistory = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    await sleep(250);
    const secondHistory = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    assert.deepEqual(
      pipelineSnapshot(store, secondHistory, ordered.id),
      pipelineSnapshot(store, firstHistory, ordered.id),
    );

    const orderingObservations = (await readFile(
      path.join(configDir, 'release-gate-child-observations.ndjson'),
      'utf8',
    )).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const exactChildren = orderingObservations.filter(item => Number(item.queueRowId) === ordered.id);
    assert.equal(exactChildren.length, 1, JSON.stringify(orderingObservations));
    assertIsolatedChildEnvironment(exactChildren[0], `ordering child q${ordered.id}`);
    const orderingAttempts = await readFile(
      path.join(commitRepo.work, '.orbit', 'stub-sessions', '1.attempt'),
      'utf8',
    );
    assert.equal(orderingAttempts.trim(), '1');

    const lostExit = await queuePrompt(
      baseUrl,
      'pty-lost-exit-commit',
      [
        `STUB_COMMIT_READY_FILE: ${lostExitReadyFile}`,
        `STUB_EXIT_BARRIER_FILE: ${lostExitBarrierFile}`,
      ],
      {
        expectedOutcome: 'commit',
        project: 'gate_commit',
        stubFile: 'lost-exit-callback-fixture.txt',
      },
    );
    await request(baseUrl, `/queue/gate_commit/${lostExit.id}/approve`, { method: 'POST' });
    const lostRegistered = await waitRegisteredPty(baseUrl, 'gate_commit', lostExit.id, logs);
    await request(baseUrl, `/api/smoke/suppress-stalled-exit/${lostExit.id}`, {
      method: 'POST',
      headers: { 'x-orbit-smoke-token': `token-${repetition}` },
    });
    const lostCommit = await waitFor(baseUrl, async () => {
      const ready = await readFile(lostExitReadyFile, 'utf8').catch(() => '');
      return /^[0-9a-f]{40}$/.test(ready.trim()) ? ready.trim() : null;
    }, {
      timeoutMs: 60_000,
      description: 'lost-exit fixture commit readiness',
      logs,
    });
    const lostOwned = await rowById(baseUrl, lostExit.id);
    assert.equal(lostOwned.status, 'running');
    assert.equal(lostOwned.verdict, null);
    assert.equal(lostOwned.report_seen_at, null);
    assert.equal(Number(lostOwned.owner_pid), Number(lostRegistered.owner.pid));
    await writeFile(lostExitBarrierFile, 'exit without observed callback\n');
    await waitFor(baseUrl, async () => {
      const recovery = await request(baseUrl, '/api/smoke/recover-dead-process', {
        method: 'POST',
        body: { queueRowId: lostExit.id },
        headers: { 'x-orbit-smoke-token': `token-${repetition}` },
      });
      if (!recovery.recovered
          && !['process_alive', 'confirming_dead_process', 'spawn_grace'].includes(recovery.reason)) {
        assert.fail(`stalled-run fixture was refused: ${JSON.stringify(recovery)}`);
      }
      return recovery.recovered ? recovery : null;
    }, {
      timeoutMs: 90_000,
      description: 'lost exit callback exact-process stalled recovery',
      logs,
    });
    const lostTerminal = await rowById(baseUrl, lostExit.id);
    const lostReason = parsedObject(lostTerminal.terminal_reason);
    assert.equal(lostTerminal.status, 'completed', JSON.stringify(lostTerminal));
    assert.equal(lostTerminal.commit_verified_hash, lostCommit);
    assert.equal(Number(lostTerminal.verdict_write_seq || 0), 1);
    assert.equal(lostTerminal.owner_pid, null);
    assert.equal(lostTerminal.owner_session_id, null);
    assert.match(String(lostReason?.evidence?.settlementReceiptId || ''), /^stalled-run:/);

    const orderingLogs = output
      + '\n'
      + await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
    assertOneNormalFinalizer(orderingLogs, ordered.id);
    assert.equal(finalizerEnterCount(orderingLogs, lostExit.id), 0, orderingLogs.slice(-16000));
    assert.match(orderingLogs, new RegExp(`q${lostExit.id} settled by canonical coordinator receipt=`));
    const reportLatchIndex = orderingLogs.indexOf(
      `[agent-pty] claude: completion_report latched mid-stream`,
    );
    const verifiedIndex = orderingLogs.indexOf(
      `[agent-pty] claude: exact completion_report evidence persisted`,
    );
    assert.ok(reportLatchIndex >= 0, orderingLogs.slice(-16000));
    assert.ok(verifiedIndex > reportLatchIndex, orderingLogs.slice(-16000));
    assert.doesNotMatch(
      orderingLogs,
      /spawning claude-code|Codex spawned|Antigravity spawned|routing directly to Apollo|\[api-executor\]|\[agent-pretrust\]|\[local-provider\]|authentication failed/i,
    );
    await assert.rejects(readFile(poisonMarker, 'utf8'), /ENOENT/);
    }

    if (includeRestartJourney) {
    const restartTarget = await queuePrompt(
      baseUrl,
      'pty-expected-no-commit',
      [
        `STUB_BARRIER_FILE: ${restartFinalizingBarrierFile}`,
        `STUB_REPORT_FILE: ${path.join(configDir, 'release-gate-pty-report-q{{QUEUE_ROW_ID}}.txt')}`,
        `STUB_RESTART_FINALIZING_MARKER: ${restartFinalizingMarker}`,
      ],
      {
        expectedOutcome: 'none',
        project: 'gate_no_commit',
        stubFile: 'restart-finalizing-no-commit-fixture.txt',
      },
    );
    const restartBeforeApproval = await rowById(baseUrl, restartTarget.id);
    assert.equal(restartBeforeApproval.expected_outcome, 'none');
    assert.equal(parsedObject(restartBeforeApproval.metadata).expectedOutcomeSource, 'explicit');
    await request(baseUrl, `/queue/gate_no_commit/${restartTarget.id}/approve`, { method: 'POST' });
    const restartRegistered = await waitRegisteredPty(
      baseUrl,
      'gate_no_commit',
      restartTarget.id,
      logs,
    );
    const originalOwner = {
      pid: Number(restartRegistered.owner.pid),
      sessionId: restartRegistered.owner.sessionId,
    };
    assert.ok(originalOwner.pid > 0);
    assert.ok(originalOwner.sessionId);
    await writeFile(restartFinalizingBarrierFile, 'release into ordinary finalization\n');

    const crashedChild = child;
    await Promise.race([
      new Promise((resolve, reject) => {
        crashedChild.once('exit', (code, signal) => resolve({ code, signal }));
        crashedChild.once('error', reject);
      }),
      sleep(120_000).then(() => {
        throw new Error(`restart fixture did not crash in the natural FINALIZING window:\n${output.slice(-16000)}`);
      }),
    ]);
    assert.equal(crashedChild.exitCode, 86, output.slice(-16000));
    assert.equal(crashedChild.signalCode, null);
    const crashLine = output.split(/\r?\n/).find(line => line.startsWith('RELEASE_GATE_CRASH_FINALIZING '));
    assert.ok(crashLine, output.slice(-16000));
    const crashSnapshot = JSON.parse(crashLine.slice('RELEASE_GATE_CRASH_FINALIZING '.length));
    assert.equal(crashSnapshot.sentinel, 'ORBIT_RELEASE_GATE_CRASH_FINALIZING_V1');
    assert.equal(crashSnapshot.marker, restartFinalizingMarker);
    assert.deepEqual(crashSnapshot.capturedOwner, {
      pid: originalOwner.pid,
      sessionId: originalOwner.sessionId,
      queueRowId: restartTarget.id,
    });
    assert.equal(crashSnapshot.liveness.processAlive, false);
    assert.equal(crashSnapshot.liveness.registeredLive, false);
    assert.equal(typeof crashSnapshot.liveness.registeredPresent, 'boolean');
    const crashedRow = crashSnapshot.row;
    assert.equal(crashedRow.status, 'finalizing');
    assert.equal(crashedRow.launch_state, 'finalizing');
    assert.equal(crashedRow.verdict, null);
    assert.equal(Number(crashedRow.verdict_write_seq || 0), 0);
    assert.equal(crashedRow.owner_pid, null);
    assert.equal(crashedRow.owner_session_id, null);
    assert.ok(crashedRow.report_seen_at);
    assert.equal(crashedRow.report_status, 'Unchanged');
    assert.equal(crashedRow.reported_commit_hash, null);
    assert.equal(crashedRow.commit_verified_hash, null);
    assert.ok(crashedRow.finalizing_started_at);
    assert.ok(crashedRow.finalizing_deadline_at);
    assert.equal(crashedRow.expected_outcome, 'none');
    assert.equal(crashSnapshot.expectedOutcomeSource, 'explicit');

    const queueDbPath = path.join(configDir, 'queue.db');
    const postCrash = await readQueueDbSnapshot(
      localElectron,
      queueDbPath,
      restartTarget.id,
    );
    assert.equal(postCrash.row.status, 'finalizing');
    assert.equal(postCrash.row.verdict, null);
    assert.equal(Number(postCrash.row.verdict_write_seq || 0), 0);
    assert.equal(postCrash.row.owner_pid, null);
    assert.equal(postCrash.row.owner_session_id, null);
    assert.equal(postCrash.row.report_seen_at, crashedRow.report_seen_at);
    assert.equal(postCrash.row.report_status, crashedRow.report_status);
    assert.equal(postCrash.row.report_summary, crashedRow.report_summary);
    assert.equal(postCrash.row.reported_commit_hash, null);
    assert.equal(postCrash.row.commit_verified_hash, null);
    assert.equal(parsedObject(postCrash.row.metadata).expectedOutcomeSource, 'explicit');
    assert.equal(postCrash.history.length, 0);

    const restartArtifactsBefore = {
      observations: await readFile(
        path.join(configDir, 'release-gate-child-observations.ndjson'),
        'utf8',
      ),
      completionLog: await readFile(
        path.join(noCommitRepo.work, '.orbit', 'COMPLETION_LOG.md'),
        'utf8',
      ).catch(() => ''),
      attempt: await readFile(
        path.join(configDir, 'release-gate-stub-sessions', '1.attempt'),
        'utf8',
      ),
      head: await git(noCommitRepo.work, 'rev-parse', 'HEAD'),
      status: await git(noCommitRepo.work, 'status', '--porcelain=v1', '--untracked-files=all'),
      metadata: postCrash.row.metadata,
      reportSeenAt: postCrash.row.report_seen_at,
      reportStatus: postCrash.row.report_status,
      reportSummary: postCrash.row.report_summary,
      launchAttemptId: postCrash.row.launch_attempt_id,
    };
    assert.equal(restartArtifactsBefore.head, noCommitRepo.baseline);
    assert.equal(restartArtifactsBefore.status, '');
    assert.equal(restartArtifactsBefore.attempt.trim(), '1');

    spawnFixtureServer();
    const restartedReady = await waitFor('', async () => {
      const match = currentServerOutput.match(/RELEASE_GATE_READY (\d+)/);
      if (match) return match;
      if (child.exitCode != null) {
        assert.fail(`restarted release-gate server exited ${child.exitCode}:\n${output.slice(-16000)}`);
      }
      return null;
    }, {
      timeoutMs: 60_000,
      description: 'restarted release-gate server readiness',
      logs,
    });
    baseUrl = `http://127.0.0.1:${restartedReady[1]}`;
    const restartedTerminal = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, restartTarget.id);
      return row.status === 'completed' && row.verdict === 'shipped' ? row : null;
    }, {
      timeoutMs: 120_000,
      description: 'boot recovery of durable explicit Unchanged report',
      logs,
    });
    assert.equal(restartedTerminal.status, 'completed');
    assert.equal(restartedTerminal.verdict, 'shipped');
    assert.equal(restartedTerminal.report_status, 'Unchanged');
    assert.equal(Number(restartedTerminal.verdict_write_seq || 0), 1);
    assert.equal(restartedTerminal.owner_pid, null);
    assert.equal(restartedTerminal.owner_session_id, null);
    assert.equal(restartedTerminal.report_seen_at, restartArtifactsBefore.reportSeenAt);
    assert.equal(restartedTerminal.report_summary, restartArtifactsBefore.reportSummary);
    assert.equal(restartedTerminal.reported_commit_hash, null);
    assert.equal(restartedTerminal.commit_verified_hash, null);
    assert.equal(restartedTerminal.metadata, restartArtifactsBefore.metadata);
    assert.equal(restartedTerminal.launch_attempt_id, restartArtifactsBefore.launchAttemptId);
    assert.equal(parsedObject(restartedTerminal.metadata).expectedOutcomeSource, 'explicit');
    const terminalReason = parsedObject(restartedTerminal.terminal_reason);
    assert.equal(terminalReason.state, 'ALREADY_DONE');
    const verdictEvidence = parsedObject(restartedTerminal.verdict_evidence);
    assert.equal(verdictEvidence.source, 'agent_report');
    assert.equal(Number(restartedTerminal.verdict_rank), 40);
    assert.ok(restartedTerminal.finalization_evaluated_at);
    assert.equal(
      restartedTerminal.finalization_evaluation_source,
      'explicit-commitless-agent-report-reconciler',
    );

    const postRestart = await readQueueDbSnapshot(
      localElectron,
      queueDbPath,
      restartTarget.id,
    );
    assert.equal(postRestart.history.length, 1);
    assert.equal(postRestart.history[0].event_type, 'terminal_verdict');
    assert.equal(postRestart.history[0].new_verdict, 'shipped');
    assert.equal(Number(postRestart.history[0].write_seq), 1);
    assert.equal(
      await readFile(path.join(configDir, 'release-gate-child-observations.ndjson'), 'utf8'),
      restartArtifactsBefore.observations,
    );
    assert.equal(
      await readFile(path.join(noCommitRepo.work, '.orbit', 'COMPLETION_LOG.md'), 'utf8').catch(() => ''),
      restartArtifactsBefore.completionLog,
    );
    assert.equal(
      await readFile(path.join(configDir, 'release-gate-stub-sessions', '1.attempt'), 'utf8'),
      restartArtifactsBefore.attempt,
    );
    assert.equal(await git(noCommitRepo.work, 'rev-parse', 'HEAD'), restartArtifactsBefore.head);
    assert.equal(
      await git(noCommitRepo.work, 'status', '--porcelain=v1', '--untracked-files=all'),
      restartArtifactsBefore.status,
    );

    const restartHistoryOne = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    await sleep(250);
    const restartHistoryTwo = await request(
      baseUrl,
      '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
    );
    const restartProjectionOne = pipelineSnapshot(store, restartHistoryOne, restartTarget.id);
    const restartProjectionTwo = pipelineSnapshot(store, restartHistoryTwo, restartTarget.id);
    assert.deepEqual(restartProjectionTwo, restartProjectionOne);
    assert.equal(restartProjectionTwo.status, 'completed');
    assert.equal(restartProjectionTwo.verdict, 'shipped');
    assert.equal(restartProjectionTwo.liveSession, false);
    const restartLogs = output
      + '\n'
      + await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
    assertOneNormalFinalizer(restartLogs, restartTarget.id);
    assert.match(
      restartLogs,
      new RegExp(`boot-lifecycle-reconciler|explicit-commitless-agent-report-reconciler`),
    );
    assert.doesNotMatch(
      restartLogs,
      new RegExp(`\\[publish\\].*q${restartTarget.id}\\b|classification-fallback|evidence[_-]timeout`, 'i'),
    );
    assert.doesNotMatch(
      restartLogs,
      /spawning claude-code|Codex spawned|Antigravity spawned|routing directly to Apollo|\[api-executor\]|\[agent-pretrust\]|\[local-provider\]|authentication failed/i,
    );
    await assert.rejects(readFile(poisonMarker, 'utf8'), /ENOENT/);
    }

    if (includeInputJourneys) {
    const runInputJourney = async ({
      variant,
      project,
      repoState,
      questionBarrier,
      finishBarrier,
      answerFile,
      answer,
      duplicateAnswer,
      expectedQuestion,
      stubFile,
    }) => {
      const queued = await queuePrompt(
        baseUrl,
        variant,
        [
          `STUB_QUESTION_BARRIER_FILE: ${questionBarrier}`,
          `STUB_ANSWER_FILE: ${answerFile}`,
          `STUB_BARRIER_FILE: ${finishBarrier}`,
          `STUB_REPORT_FILE: ${path.join(configDir, 'release-gate-pty-report-q{{QUEUE_ROW_ID}}.txt')}`,
        ],
        {
          expectedOutcome: 'commit',
          project,
          stubFile,
        },
      );
      const beforeApproval = await rowById(baseUrl, queued.id);
      assert.equal(beforeApproval.expected_outcome, 'commit');
      assert.equal(parsedObject(beforeApproval.metadata).expectedOutcomeSource, 'explicit');
      assert.equal(beforeApproval.status, 'pending_approval');
      await request(baseUrl, `/queue/${project}/${queued.id}/approve`, { method: 'POST' });

      const registered = await waitRegisteredPty(baseUrl, project, queued.id, logs);
      const originalPid = Number(registered.owner.pid);
      const originalSession = registered.owner.sessionId;
      const baseline = await git(repoState.work, 'rev-parse', 'HEAD');
      assert.equal(baseline, repoState.baseline);
      await expectAgentTerminalRejection(baseUrl, `${originalSession}-wrong`);
      await sleep(650);

      const beforeQuestion = await rowById(baseUrl, queued.id);
      const beforeQuestionProcesses = await request(baseUrl, `/agent/processes?project=${project}`);
      const beforeQuestionOwners = beforeQuestionProcesses.filter(
        entry => Number(entry.queueRowId) === queued.id && entry.running,
      );
      assert.equal(beforeQuestion.status, 'running');
      assert.equal(beforeQuestion.needs_input_question, null);
      assert.equal(beforeQuestion.needs_input_answer, null);
      assert.equal(beforeQuestion.completed_at, null);
      assert.equal(Number(beforeQuestion.verdict_write_seq || 0), 0);
      assert.equal(beforeQuestion.reported_commit_hash, null);
      assert.equal(beforeQuestion.commit_verified_hash, null);
      assert.equal(beforeQuestionOwners.length, 1);
      assert.equal(beforeQuestionOwners[0]._awaitingInput === true, false);
      assert.equal(await git(repoState.work, 'rev-parse', 'HEAD'), baseline);

      await writeFile(questionBarrier, 'show question\n');
      const parked = await waitFor(baseUrl, async () => {
        const row = await rowById(baseUrl, queued.id);
        const processes = await request(baseUrl, `/agent/processes?project=${project}`);
        const owners = processes.filter(entry => Number(entry.queueRowId) === queued.id && entry.running);
        if (row.status !== 'awaiting_input'
          || row.needs_input_question !== expectedQuestion
          || owners.length !== 1
          || owners[0]._awaitingInput !== true) return null;
        return { row, owner: owners[0] };
      }, {
        timeoutMs: 90_000,
        description: `${variant} truthful parked PTY`,
        logs,
      });

      assert.equal(Number(parked.owner.pid), originalPid);
      assert.equal(parked.owner.sessionId, originalSession);
      assert.equal(Number(parked.row.owner_pid), originalPid);
      assert.equal(parked.row.owner_session_id, originalSession);
      assert.equal(parked.row.needs_input_answer, null);
      assert.equal(parked.row.completed_at, null);
      assert.equal(Number(parked.row.verdict_write_seq || 0), 0);
      assert.equal(parked.row.reported_commit_hash, null);
      assert.equal(parked.row.commit_verified_hash, null);
      assert.equal(await git(repoState.work, 'rev-parse', 'HEAD'), baseline);

      const parkedQueue = await request(
        baseUrl,
        '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
      );
      const parkedProjection = pipelineSnapshot(store, parkedQueue, queued.id);
      assert.equal(parkedProjection.key, `queue:${queued.id}`);
      assert.equal(parkedProjection.status, 'awaiting_input');
      assert.equal(parkedProjection.needsInputQuestion, expectedQuestion);
      assert.equal(parkedProjection.sessionId, originalSession);
      assert.equal(parkedProjection.liveSession, true);

      await sendAgentTerminalInput(baseUrl, originalSession, `${answer}\r\n`);
      const resumed = await waitFor(baseUrl, async () => {
        const row = await rowById(baseUrl, queued.id);
        const processes = await request(baseUrl, `/agent/processes?project=${project}`);
        const owners = processes.filter(entry => Number(entry.queueRowId) === queued.id && entry.running);
        if (row.status !== 'running'
          || row.needs_input_answer !== answer
          || owners.length !== 1
          || owners[0]._awaitingInput === true) return null;
        return { row, owner: owners[0] };
      }, {
        timeoutMs: 30_000,
        description: `${variant} resumed through public terminal input`,
        logs,
      });
      assert.equal(Number(resumed.owner.pid), originalPid);
      assert.equal(resumed.owner.sessionId, originalSession);

      // A duplicate keystroke remains ordinary PTY input. It must not create a
      // second state transition or replace the recorded answer.
      await sendAgentTerminalInput(baseUrl, originalSession, `${duplicateAnswer}\r\n`);
      await sleep(250);
      const afterDuplicate = await rowById(baseUrl, queued.id);
      assert.equal(afterDuplicate.status, 'running');
      assert.equal(afterDuplicate.needs_input_answer, answer);
      assert.equal(Number(afterDuplicate.verdict_write_seq || 0), 0);

      await writeFile(finishBarrier, 'finish\n');
      const terminal = await waitFor(baseUrl, async () => {
        const row = await rowById(baseUrl, queued.id);
        return ['completed', 'partial', 'failed'].includes(String(row.status)) ? row : null;
      }, {
        timeoutMs: 240_000,
        description: `${variant} one terminal settlement`,
        logs,
      });
      assert.equal(terminal.status, 'completed', JSON.stringify(terminal));
      assert.equal(Number(terminal.verdict_write_seq || 0), 1);
      assert.equal(terminal.owner_pid, null);
      assert.equal(terminal.owner_session_id, null);
      assert.equal(terminal.needs_input_answer, answer);
      assert.ok(terminal.report_seen_at, JSON.stringify(terminal));
      assert.equal(String(terminal.report_status || '').toLowerCase(), 'shipped');
      assert.equal(terminal.report_summary, `PTY résumé α - ${variant}`);

      const head = await git(repoState.work, 'rev-parse', 'HEAD');
      assert.equal(head, terminal.reported_commit_hash);
      assert.equal(head, terminal.commit_verified_hash);
      assert.equal(
        await git(repoState.work, 'rev-list', '--count', `${baseline}..${head}`),
        '1',
      );
      assert.deepEqual(
        (await git(repoState.work, 'diff', '--name-only', `${baseline}..${head}`))
          .split(/\r?\n/)
          .filter(Boolean),
        [stubFile],
      );
      assert.equal(await git(repoState.work, 'status', '--porcelain=v1', '--untracked-files=all'), '');
      assert.equal((await readFile(answerFile, 'utf8')).trim(), answer);

      await expectAgentTerminalRejection(baseUrl, originalSession);
      const firstHistory = await request(
        baseUrl,
        '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
      );
      await sleep(250);
      const secondHistory = await request(
        baseUrl,
        '/queue/all?showAll=true&days=0&limit=200&activeOnly=false',
      );
      assert.deepEqual(
        pipelineSnapshot(store, secondHistory, queued.id),
        pipelineSnapshot(store, firstHistory, queued.id),
      );
      return queued.id;
    };

    const sentinelAnswerFile = path.join(state, 'sentinel-answer.txt');
    const nativeAnswerFile = path.join(state, 'native-answer.txt');
    const nativeRowId = await runInputJourney({
      variant: 'pty-native-question-commit',
      project: 'gate_native_input',
      repoState: nativeInputRepo,
      questionBarrier: nativeQuestionBarrierFile,
      finishBarrier: nativeFinishBarrierFile,
      answerFile: nativeAnswerFile,
      answer: '2',
      duplicateAnswer: 'duplicate-2',
      expectedQuestion: 'Which release channel should I use?',
      stubFile: 'native-input-fixture.txt',
    });
    const sentinelRowId = await runInputJourney({
      variant: 'pty-needs-input-commit',
      project: 'gate_sentinel_input',
      repoState: sentinelInputRepo,
      questionBarrier: sentinelQuestionBarrierFile,
      finishBarrier: sentinelFinishBarrierFile,
      answerFile: sentinelAnswerFile,
      answer: 'blue',
      duplicateAnswer: 'duplicate-blue',
      expectedQuestion: 'Which release color should I use?',
      stubFile: 'sentinel-input-fixture.txt',
    });

    const parkedExit = await queuePrompt(
      baseUrl,
      'pty-needs-input-exit',
      [
        `STUB_QUESTION_BARRIER_FILE: ${exitQuestionBarrierFile}`,
        `STUB_EXIT_BARRIER_FILE: ${parkedExitBarrierFile}`,
      ],
      {
        expectedOutcome: 'commit',
        project: 'gate_exit_input',
        stubFile: 'must-not-exist-after-parked-exit.txt',
      },
    );
    await request(baseUrl, `/queue/gate_exit_input/${parkedExit.id}/approve`, { method: 'POST' });
    const exitRegistered = await waitRegisteredPty(
      baseUrl,
      'gate_exit_input',
      parkedExit.id,
      logs,
    );
    await writeFile(exitQuestionBarrierFile, 'show question\n');
    const exitParked = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, parkedExit.id);
      const processes = await request(baseUrl, '/agent/processes?project=gate_exit_input');
      const owner = processes.find(entry => Number(entry.queueRowId) === parkedExit.id && entry.running);
      return row.status === 'awaiting_input'
        && row.needs_input_question === 'Which release color should I use?'
        && owner?._awaitingInput === true
        ? { row, owner }
        : null;
    }, {
      timeoutMs: 90_000,
      description: 'parked owner before synthetic exit',
      logs,
    });
    assert.equal(exitParked.owner.pid, exitRegistered.owner.pid);
    assert.equal(exitParked.owner.sessionId, exitRegistered.owner.sessionId);
    assert.equal(Number(exitParked.row.verdict_write_seq || 0), 0);
    await writeFile(parkedExitBarrierFile, 'exit now\n');
    const exited = await waitFor(baseUrl, async () => {
      const row = await rowById(baseUrl, parkedExit.id);
      if (!row.completed_at
        || Number(row.verdict_write_seq || 0) !== 1
        || Number(row.owner_pid)
        || row.owner_session_id) return null;
      return row;
    }, {
      timeoutMs: 240_000,
      description: 'dead parked owner one failed settlement',
      logs,
    });
    assert.notEqual(exited.status, 'completed', JSON.stringify(exited));
    assert.equal(exited.needs_input_question, 'Which release color should I use?');
    assert.equal(exited.needs_input_answer, null);
    assert.equal(exited.reported_commit_hash, null);
    assert.equal(exited.commit_verified_hash, null);
    assert.equal(await git(exitInputRepo.work, 'rev-parse', 'HEAD'), exitInputRepo.baseline);
    assert.equal(await git(exitInputRepo.work, 'status', '--porcelain=v1', '--untracked-files=all'), '');
    await expectAgentTerminalRejection(baseUrl, exitRegistered.owner.sessionId);
    const exitProcesses = await request(baseUrl, '/agent/processes?project=gate_exit_input');
    assert.equal(
      exitProcesses.some(entry => Number(entry.queueRowId) === parkedExit.id && entry.running),
      false,
    );
    const exitAttempts = await readFile(
      path.join(exitInputRepo.work, '.orbit', 'stub-sessions', `${exited.prompt_number}.attempt`),
      'utf8',
    );
    assert.equal(exitAttempts.trim(), '1');

    const inputObservations = (await readFile(
      path.join(configDir, 'release-gate-child-observations.ndjson'),
      'utf8',
    )).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    for (const rowId of [sentinelRowId, nativeRowId, parkedExit.id]) {
      const exactChildren = inputObservations.filter(item => Number(item.queueRowId) === rowId);
      assert.equal(exactChildren.length, 1, JSON.stringify(inputObservations));
      assertIsolatedChildEnvironment(exactChildren[0], `input child q${rowId}`);
    }
    const inputLogs = output
      + '\n'
      + await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
    for (const rowId of [sentinelRowId, nativeRowId, parkedExit.id]) {
      assertOneNormalFinalizer(inputLogs, rowId);
    }
    for (const rowId of [sentinelRowId, nativeRowId]) {
      assert.match(
        inputLogs,
        new RegExp(
          `\\[finalize-trace\\] q${rowId} event=(?:report-cache detail=hit=true|finalizer-enter detail=finalizer=agent-report-latch reason=mid-stream-two-signal-report-and-commit)`,
        ),
      );
      assert.doesNotMatch(
        inputLogs,
        new RegExp(`\\[finalize-trace\\] q${rowId} event=(?:report-cache detail=hit=false|classification-fallback)`),
      );
    }
    for (const [rowId, source] of [
      [sentinelRowId, 'sentinel'],
      [nativeRowId, 'rendered-tui'],
      [parkedExit.id, 'sentinel'],
    ]) {
      const parks = inputLogs.match(new RegExp(
        `\\[agent-pty\\] q${rowId}: parked live PTY for ${source} question`,
        'g',
      )) || [];
      assert.equal(parks.length, 1, inputLogs.slice(-16000));
    }
    assert.doesNotMatch(
      inputLogs,
      /spawning claude-code|Codex spawned|Antigravity spawned|routing directly to Apollo|\[api-executor\]|\[agent-pretrust\]|\[local-provider\]|authentication failed/i,
    );
    await assert.rejects(readFile(poisonMarker, 'utf8'), /ENOENT/);
    }
  } catch (error) {
    const orbitLog = await readFile(path.join(configDir, 'orbit.log'), 'utf8')
      .catch(() => 'orbit.log unavailable');
    throw new Error(
      `${error.stack || error}\n`
      + `Server exit: code=${child.exitCode} signal=${child.signalCode}\n`
      + `Release-gate output:\n${output.slice(-10000)}\n`
      + `Orbit log:\n${orbitLog.slice(-16000)}`,
    );
  } finally {
    await writeFile(barrierFile, 'release\n').catch(() => {});
    await writeFile(commitBarrierFile, 'release\n').catch(() => {});
    await writeFile(noCommitBarrierFile, 'release\n').catch(() => {});
    await writeFile(negativeBarrierFile, 'release\n').catch(() => {});
    await writeFile(reportBeforeCommitBarrierFile, 'release\n').catch(() => {});
    await writeFile(reportBeforeCommitExitBarrierFile, 'release\n').catch(() => {});
    await writeFile(lostExitBarrierFile, 'release\n').catch(() => {});
    await writeFile(sentinelQuestionBarrierFile, 'release\n').catch(() => {});
    await writeFile(sentinelFinishBarrierFile, 'release\n').catch(() => {});
    await writeFile(nativeQuestionBarrierFile, 'release\n').catch(() => {});
    await writeFile(nativeFinishBarrierFile, 'release\n').catch(() => {});
    await writeFile(exitQuestionBarrierFile, 'release\n').catch(() => {});
    await writeFile(parkedExitBarrierFile, 'release\n').catch(() => {});
    await writeFile(restartFinalizingBarrierFile, 'release\n').catch(() => {});
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
    if (child.exitCode == null) child.kill('SIGKILL');
    if (process.env.ORBIT_RELEASE_GATE_KEEP_TEMP === '1') {
      process.stderr.write(`PRESERVED_RELEASE_GATE_STATE ${state}\n`);
    } else {
      await rm(state, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  }
}

for (const repetition of [1, 2]) {
  test(`PROMPT #5865b PTY blocker wait releases to one existing-runner launch (fresh run ${repetition})`, {
    timeout: 720_000,
  }, async () => {
    await runCapacityProjectionRegression(repetition, {
      includeCapacityJourney: true,
      includeOutcomeJourneys: false,
    });
  });

  test(`PROMPT #5865c public PTY commit and declared no-commit outcomes (fresh run ${repetition})`, {
    timeout: 720_000,
  }, async () => {
    await runCapacityProjectionRegression(repetition, {
      includeCapacityJourney: false,
      includeOutcomeJourneys: true,
    });
  });

  test(`PROMPT #5865d public PTY NEEDS_INPUT and native TUI resume (fresh run ${repetition})`, {
    timeout: 900_000,
  }, async () => {
    await runCapacityProjectionRegression(repetition, {
      includeCapacityJourney: false,
      includeOutcomeJourneys: false,
      includeInputJourneys: true,
    });
  });

  test(`PROMPT #5865e public PTY report-before-commit ordering (fresh run ${repetition})`, {
    timeout: 720_000,
  }, async () => {
    await runCapacityProjectionRegression(repetition, {
      includeCapacityJourney: false,
      includeOutcomeJourneys: false,
      includeInputJourneys: false,
      includeOrderingJourneys: true,
    });
  });

  test(`PROMPT #5865f public PTY restart during natural FINALIZING (fresh run ${repetition})`, {
    timeout: 720_000,
  }, async () => {
    await runCapacityProjectionRegression(repetition, {
      includeCapacityJourney: false,
      includeOutcomeJourneys: false,
      includeInputJourneys: false,
      includeOrderingJourneys: false,
      includeRestartJourney: true,
    });
  });
}
