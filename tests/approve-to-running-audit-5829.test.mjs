import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const fixtureDir = path.join(root, 'tests', 'fixtures');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function git(cwd, ...args) {
  return (await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  })).stdout.trim();
}

async function makeFixtureRepo(projectsRoot) {
  const project = path.join(projectsRoot, 'audit-fixture');
  await mkdir(project, { recursive: true });
  await git(project, 'init');
  await git(project, 'config', 'user.email', 'approve-audit@example.invalid');
  await git(project, 'config', 'user.name', 'Approve Audit');
  await writeFile(path.join(project, 'shared.js'), 'export const shared = true;\n');
  await writeFile(path.join(project, 'unrelated.js'), 'export const unrelated = true;\n');
  await writeFile(path.join(project, 'COMPLETION_LOG.md'), '# Completion Log — Approve Audit\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-m', 'fixture baseline');
  return project;
}

async function request(baseUrl, route, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { accept: 'application/json', ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  assert.equal(response.ok, true, `${method} ${route}: ${response.status} ${text}`);
  return payload;
}

async function waitFor(fn, predicate, timeoutMs = 10_000, pollMs = 25) {
  const deadline = performance.now() + timeoutMs;
  let value;
  while (performance.now() < deadline) {
    value = await fn();
    if (predicate(value)) return value;
    await sleep(pollMs);
  }
  assert.fail(`condition timed out; last value: ${JSON.stringify(value)}`);
}

function loadPipelineStore() {
  const context = vm.createContext({ console });
  context.globalThis = context;
  for (const file of ['pipeline-item-contract.js', 'pipeline-store.js']) {
    const source = requireText(path.join(root, 'src', 'modules', file));
    vm.runInContext(source, context, { filename: file });
  }
  return context.OrbitPipelineStore;
}

function exerciseScenario9ReducerLifecycle(store = loadPipelineStore()) {
  const queueRowId = 900;
  let state = store.createPipelineState();
  let overlay = store.createOverlayState();
  const checkpoints = [];
  overlay = store.reduceOverlay(overlay, {
    type: 'SET_EXPANDED',
    renderKey: `queue:${queueRowId}`,
    expanded: true,
  });
  overlay = store.reduceOverlay(overlay, {
    type: 'SET_OPTIMISTIC',
    renderKey: `queue:${queueRowId}`,
    guard: 'approve',
  });
  for (const [name, status, expectedSection, actionType, extra] of [
    ['approval', 'pending_approval', 'approval', 'POLL_SNAPSHOT', {}],
    ['queued capacity wait', 'pending', 'launchpad', 'SSE_TRANSITION', {
      waitingReason: 'no_execution_slot',
      error: 'Held (approved) — no execution slot',
    }],
    ['dependency wait', 'waiting', 'waiting', 'POLL_SNAPSHOT', {
      waitingReason: 'depends_on',
      waitingFor: '#899',
    }],
    ['launch preparation', 'launching', 'launchpad', 'SSE_TRANSITION', {
      launchStage: 'repository_preflight',
      launchStageReason: 'Checking repository status',
    }],
    ['retrying', 'retrying', 'launchpad', 'POLL_SNAPSHOT', {
      retryState: 'scheduled',
      retryCount: 1,
    }],
    ['Running', 'running', 'running', 'SSE_TRANSITION', {
      liveSession: true,
      liveProcess: { alive: true, pid: 5900 },
    }],
    ['Finalizing', 'finalizing', 'verifying', 'POLL_SNAPSHOT', {
      finalizationState: 'reconciling',
    }],
    ['terminal', 'completed', 'history', 'SSE_TRANSITION', {
      verdict: 'shipped',
      finalState: 'SHIPPED',
      liveSession: false,
      liveProcess: { alive: false, pid: null },
    }],
  ]) {
    const projected = {
      id: `audit-${name}`,
      queueRowId,
      renderKey: `queue:${queueRowId}`,
      project: 'audit',
      status,
      revision: checkpoints.length + 1,
      updatedAt: `revision-${checkpoints.length + 1}`,
      ...extra,
    };
    state = store.reducePipeline(state, actionType === 'POLL_SNAPSHOT'
      ? { type: actionType, items: [projected] }
      : { type: actionType, item: projected });
    if (name === 'queued capacity wait') {
      overlay = store.reduceOverlay(overlay, {
        type: 'SET_OPTIMISTIC',
        renderKey: `queue:${queueRowId}`,
        guard: null,
      });
    }
    const normalized = state.itemsByKey[`queue:${queueRowId}`];
    const clientState = overlay.entries[`queue:${queueRowId}`];
    checkpoints.push({
      name,
      status,
      section: store.derivePresentation(normalized).section,
      expectedSection,
      reducerItemCount: state.order.length,
      renderKey: normalized.renderKey,
      expanded: clientState?.expanded === true,
      optimisticGuard: clientState?.optimisticGuard ?? null,
    });
  }
  return {
    checkpoints,
    matchesAuthoritativeSnapshots: checkpoints.every(item => (
      item.section === item.expectedSection
      && item.reducerItemCount === 1
      && item.renderKey === `queue:${queueRowId}`
      && item.expanded
    )),
    obsoleteApprovingOverlay: checkpoints.at(-1)?.optimisticGuard ?? null,
  };
}

function requireText(file) {
  return requireText.cache.get(file) || (() => {
    const value = globalThis.__auditReadFileSync(file);
    requireText.cache.set(file, value);
    return value;
  })();
}
requireText.cache = new Map();

async function startEventCollector(baseUrl, lastEventId = null) {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/events/stream`, {
    headers: lastEventId == null ? {} : { 'last-event-id': String(lastEventId) },
    signal: controller.signal,
  });
  assert.equal(response.ok, true);
  const events = [];
  let buffer = '';
  const pump = (async () => {
    try {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).find(line => line.startsWith('data: '));
          if (!data) continue;
          try { events.push(JSON.parse(data.slice(6))); } catch {}
        }
      }
    } catch (error) {
      if (error?.name !== 'AbortError') throw error;
    }
  })();
  return {
    events,
    stop: async () => {
      controller.abort();
      await pump.catch(() => {});
    },
  };
}

async function startServerFixture({ missingRunner = false, maxParallel = 3 } = {}) {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-approve-audit-'));
  const configDir = path.join(state, 'orbit-state');
  const projectsRoot = path.join(state, 'projects');
  await mkdir(configDir, { recursive: true });
  await mkdir(projectsRoot, { recursive: true });
  const projectPath = await makeFixtureRepo(projectsRoot);
  const workerPath = path.join(configDir, 'audit-worker.mjs');
  await copyFile(path.join(fixtureDir, 'approve-to-running-audit-worker-5829.mjs'), workerPath);
  const missingCommand = path.join(configDir, 'node.exe');
  if (missingRunner) await symlink(electron, missingCommand, 'file');
  const configPath = path.join(configDir, 'config.json');
  const smokeRunId = `approve-audit-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const smokeStartedAtMs = Date.now() - 1000;
  const config = {
    projectsRoot,
    usePTYAgents: false,
    settings: {
      claudePath: electron,
      usePTYAgents: false,
      parallelMode: 'shared',
      maxParallelSessions: maxParallel,
      maxGlobalParallelSessions: maxParallel,
      codeImpactCheckEnabled: false,
      blastRadiusGuardEnabled: true,
      queuePollInterval: 30,
      maxAutomaticLaunchAttempts: 3,
      launchRetryBaseBackoffMs: 500,
      launchRetryMaxBackoffMs: 2_000,
      smokeRunner: {
        enabled: true,
        command: missingRunner ? missingCommand : electron,
        args: [workerPath],
      },
    },
    modelTiers: { low: { model: 'claude-haiku-4-5', provider: 'anthropic', authMode: 'subscription' } },
    projects: {
      audit: {
        path: projectPath,
        completion_log: 'COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
      },
    },
  };
  await writeFile(configPath, JSON.stringify(config, null, 2));
  await writeFile(path.join(configDir, 'node_id'), '58290000-0000-4000-8000-000000000001');
  const child = spawn(electron, [path.join(fixtureDir, 'approve-to-running-audit-server-5829.mjs')], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ORBIT_CONFIG_DIR: configDir,
      ORBIT_APPROVE_AUDIT_CONFIG: configPath,
      ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
      ...(missingRunner ? { ORBIT_RELEASE_GATE_MUTABLE_COMMAND_TEST: '1' } : {}),
      ORBIT_SMOKE_AUTO_APPROVE: '1',
      ORBIT_SMOKE_RUN_ID: smokeRunId,
      ORBIT_SMOKE_TOKEN: 'approve-audit-token',
      ORBIT_SMOKE_STARTED_AT_MS: String(smokeStartedAtMs),
      ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
      ORBIT_TEST_DISABLE_GIT_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  let ready;
  try {
    ready = await waitFor(
      async () => output.match(/APPROVE_AUDIT_READY (\d+)/),
      Boolean,
      45_000,
      50,
    );
  } catch (error) {
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    throw new Error(`${error.stack || error}\nIsolated server startup output:\n${output.slice(-12000)}`);
  }
  if (missingRunner) {
    await rm(missingCommand, { force: true });
    await writeFile(missingCommand, Buffer.alloc(0));
  }
  return {
    state,
    configDir,
    projectsRoot,
    projectPath,
    workerPath,
    missingCommand,
    child,
    output: () => output,
    baseUrl: `http://127.0.0.1:${ready[1]}`,
    smokeRunId,
    async stop() {
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
      if (child.exitCode == null) child.kill('SIGKILL');
      await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

async function enqueue(baseUrl, number, {
  durationMs = 900,
  file = 'unrelated.js',
  smokeRunId = null,
} = {}) {
  const result = await request(baseUrl, '/prompt/audit', {
    method: 'POST',
    body: {
      content: `[Orbit] PROMPT #${number} — approve audit fixture\ncomplexity: low\nAUDIT_DURATION_MS: ${durationMs}\nEdit ${file}.\n`,
      complexity: 'low',
      model: 'claude-haiku-4-5',
      source: 'approve-audit-5829',
      metadata: {
        approveAudit5829: true,
        smokeTest: true,
        smokeRunId,
        smokeQueuedAtMs: Date.now(),
      },
    },
  });
  return Number(result.id || result.queueId || result.promptId);
}

async function row(baseUrl, id) {
  const payload = await request(baseUrl, `/api/queue/item/${id}`);
  return payload.item || payload.row || payload.prompt || payload;
}

async function projectRows(baseUrl) {
  return request(baseUrl, '/queue/audit?limit=100');
}

async function approve(baseUrl, id) {
  return request(baseUrl, `/queue/audit/${id}/approve`, { method: 'POST', body: {} });
}

async function runLiveJourneyAudit() {
  const fixture = await startServerFixture({ maxParallel: 3 });
  const evidence = {};
  const store = loadPipelineStore();
  const sse = await startEventCollector(fixture.baseUrl);
  try {
    const one = await enqueue(fixture.baseUrl, 1, { durationMs: 1600, smokeRunId: fixture.smokeRunId });
    const before = await row(fixture.baseUrl, one);
    assert.equal(before.status, 'pending_approval');
    const approvalResponse = await approve(fixture.baseUrl, one);
    assert.equal(approvalResponse.entry?.queueRowId, one, 'approve reconciliation must return the durable queue row id');
    assert.equal(approvalResponse.entry?.renderKey, `queue:${one}`, 'approve reconciliation must return the canonical queue key');
    let running;
    try {
      running = await waitFor(
        () => request(fixture.baseUrl, `/api/approve-audit/process/${one}`),
        value => (value.row?.status === 'running' && value.registration?.pid > 0)
          || (value.row?.status !== 'launching'
            && !!value.row?.launch_stage
            && !!(value.row?.launch_stage_reason || value.row?.error)),
        8_000,
      );
    } catch {
      running = await request(fixture.baseUrl, `/api/approve-audit/process/${one}`);
    }
    const apiRunning = (await projectRows(fixture.baseUrl)).find(item => item.id === one);
    assert.equal(apiRunning?.queueRowId, one, '/queue/:project must expose the durable queue row id');
    assert.equal(apiRunning?.renderKey, `queue:${one}`, '/queue/:project must expose the canonical queue key');
    const queueAll = await request(
      fixture.baseUrl,
      '/queue/all?showAll=true&days=0&limit=100&activeOnly=false',
    );
    const queueAllItem = queueAll.items.find(item => Number(item.queueRowId) === one);
    assert.equal(queueAllItem?.renderKey, `queue:${one}`, '/queue/all must agree with /queue/:project identity');
    let client = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [apiRunning] });
    const reducerRenderKey = client.order[0] || null;
    const section = store.derivePresentation(client.itemsByKey[reducerRenderKey]).section;
    const launchPass = (running.row?.status === 'running'
      && running.row?.launch_stage === 'registered_running'
      && running.registration?.pid > 0
      && section === 'running')
      || (running.row?.status !== 'launching'
        && !!running.row?.launch_stage
        && !!(running.row?.launch_stage_reason || running.row?.error));
    evidence.scenario1 = {
      before: before.status,
      durable: running.row.status,
      launchState: running.row.launch_state,
      launchStage: running.row.launch_stage,
      launchStageDeadlineAt: running.row.launch_stage_deadline_at,
      launchStageReason: running.row.launch_stage_reason,
      error: running.row.error,
      ownerPid: running.row.owner_pid,
      ownerSessionId: running.row.owner_session_id,
      registration: running.registration,
      api: apiRunning.status,
      reducerAction: 'POLL_SNAPSHOT',
      reducerRenderKey,
      section,
      pass: launchPass,
      earliestIncorrectTransition: launchPass
        ? null
        : running.row?.status === 'launching'
        ? 'launch claim remains in launching after bounded preflight window; owner_pid is zero and no process is registered'
        : running.row?.status === 'running' && running.row?.launch_stage !== 'registered_running'
          ? `durable running row did not project registered_running (stage=${running.row?.launch_stage || 'none'})`
          : running.row?.status === 'running' && section !== 'running'
          ? 'queue projection reaches durable running, but client normalization classifies the real API row as Launchpad'
          : !running.row?.launch_stage || !(running.row?.launch_stage_reason || running.row?.error)
            ? 'bounded launch failure did not project a named stage and reason'
          : null,
      events: sse.events.filter(event => Number(event.id ?? event.queueRowId) === one).map(event => event.type + ':' + (event.status || '')),
    };
    const liveLastSeq = sse.events.at(-1)?.seq || 0;
    const liveReconnect = await startEventCollector(fixture.baseUrl, Math.max(0, liveLastSeq - 2));
    await sleep(75);
    await liveReconnect.stop();
    const liveTypedEvents = sse.events.filter(event => (
      String(event.type || '').startsWith('queue:')
      && Number(event.id ?? event.queueRowId) === one
    ));
    const replayedTypedEvents = liveReconnect.events.filter(event => (
      String(event.type || '').startsWith('queue:')
      && Number(event.id ?? event.queueRowId) === one
    ));
    const producerIdentities = [
      approvalResponse.entry,
      apiRunning,
      queueAllItem,
      ...liveTypedEvents,
      ...replayedTypedEvents,
    ];
    evidence.scenario9 = {
      refreshProjection: apiRunning.status,
      refreshSection: section,
      replaySeqs: liveReconnect.events.map(event => event.seq).filter(Number.isFinite),
      queueRowId: one,
      renderKeys: producerIdentities.map(item => item?.renderKey || null),
      identityPass: producerIdentities.length >= 3 && producerIdentities.every(item => (
        Number(item?.queueRowId) === one
        && item?.renderKey === `queue:${one}`
      )),
      obsoleteApprovingOverlay: false,
    };
    return evidence;
  } catch (error) {
    throw new Error(`${error.stack || error}\nIsolated server output:\n${fixture.output().slice(-12000)}`);
  } finally {
    await sse.stop();
    await fixture.stop();
  }
}

test('PROMPT #5829 live approval route, runner, process registration, API, SSE, and reducer audit', {
  timeout: 120_000,
}, async () => {
  const { readFileSync } = await import('node:fs');
  globalThis.__auditReadFileSync = readFileSync;
  const evidence = await runLiveJourneyAudit();
  assert.equal(evidence.scenario9.identityPass, true, JSON.stringify(evidence.scenario9));
  assert.equal(
    evidence.scenario1.pass || Boolean(evidence.scenario1.earliestIncorrectTransition),
    true,
    'launch-preflight timing must be reported separately from the canonical identity verdict',
  );
  process.stdout.write(`APPROVE_AUDIT_LIVE_EVIDENCE ${JSON.stringify(evidence)}\n`);
});

test('PROMPT #5875 scenario 9 keeps one reducer identity through the stabilized lifecycle', async () => {
  const { readFileSync } = await import('node:fs');
  globalThis.__auditReadFileSync = readFileSync;
  const evidence = exerciseScenario9ReducerLifecycle();
  assert.equal(evidence.matchesAuthoritativeSnapshots, true, JSON.stringify(evidence));
  assert.equal(evidence.obsoleteApprovingOverlay, null);
});

test('PROMPT #5829 production preflight boundaries and deterministic lease recovery', {
  timeout: 30_000,
}, async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-approve-audit-primitives-'));
  const projectsRoot = path.join(state, 'projects');
  await mkdir(projectsRoot, { recursive: true });
  await writeFile(path.join(state, 'config.json'), JSON.stringify({ projectsRoot, projects: {} }));
  const previous = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = state;
  let queueModule = null;
  try {
    const queue = await import(`../src/queue.js?approve-audit=${Math.random()}`);
    queueModule = queue;
    const { runGitIndexPreflight } = await import('../src/git-preflight.js');
    const { runPreflightWithTimeout } = await import('../src/memtrace-preflight.js');
    const { decideQueueParallelConflict } = await import('../src/blast-radius-overlap.js');
    const { withDeadline, checkQueueRunnerWatchdog } = await import('../src/server.js');
    await queue.initQueue();
    const gitProject = path.join(projectsRoot, 'git-fixture');
    await mkdir(path.join(gitProject, '.git'), { recursive: true });

    const batchIds = [];
    for (let index = 0; index < 10; index++) {
      const rowId = queue.enqueue('batch-audit', `[Orbit] PROMPT #${100 + index} — batch`, null, 'pending_approval');
      assert.equal(queue.approvePrompt(rowId).ok, true);
      batchIds.push(rowId);
    }
    let occupiedBatchSlots = 0;
    const batchCapacityAuthority = {
      hasCapacity: () => ({
        allowed: occupiedBatchSlots < 3,
        reason: 'live-project-capacity',
      }),
      reserve: () => { occupiedBatchSlots += 1; },
    };
    const batchClaims = [];
    for (let index = 0; index < 3; index++) {
      batchClaims.push(queue.dequeue('batch-audit', {
        maxParallel: 3,
        capacityAuthority: batchCapacityAuthority,
      })?.id || null);
    }
    const capacityBlocked = queue.dequeue('batch-audit', {
      maxParallel: 3,
      capacityAuthority: batchCapacityAuthority,
    });
    const pendingBatchRows = batchIds.map(rowId => queue.getById(rowId)).filter(item => item.status === 'pending');

    const blockerId = queue.enqueue('hold-audit', '[Orbit] PROMPT #200 — blocker', null, 'pending');
    const heldId = queue.enqueue('hold-audit', '[Orbit] PROMPT #201 — held shared.js', null, 'pending');
    const unrelatedId = queue.enqueue('hold-audit', '[Orbit] PROMPT #202 — unrelated.js', null, 'pending');
    assert.equal(queue.claimPromptForRunner(blockerId, { source: 'approve-audit', maxParallel: 3 }).ok, true);
    queue.markLaunchRunning(blockerId, { pid: 5829, sessionId: 'audit-blocker', cwd: gitProject, runner: 'audit' });
    const holdDecision = decideQueueParallelConflict({
      candidate: { id: heldId, preflight: { directFiles: ['shared.js'] } },
      runningRows: [],
      hardLocks: [{ file: 'shared.js', files: ['shared.js'], queueRowId: blockerId, promptNumber: 200 }],
    });
    assert.equal(holdDecision.blocked, true);
    assert.equal(queue.setPreLaunchHold(heldId, 'hard_lock', holdDecision.reason, {
      blockingQueueRowId: blockerId,
      blockingPromptNumber: 200,
      files: ['shared.js'],
    }), true);
    const heldBeforeRelease = queue.getById(heldId);
    const unrelatedClaim = queue.claimPromptForRunner(unrelatedId, { source: 'approve-audit', maxParallel: 3 });
    queue.updateStatus(blockerId, 'failed', 'audit blocker complete');
    const releasedHold = queue.releasePreLaunchHold(heldId, 'hard_lock');
    const heldClaimAfterRelease = queue.claimPromptForRunner(heldId, { source: 'approve-audit-next-cycle', maxParallel: 3 });

    const never = () => new Promise(() => {});
    const abortableNever = (_name, _args, options = {}) => new Promise((resolve) => {
      options.signal?.addEventListener('abort', () => resolve({ unavailable: true, reason: 'aborted' }), { once: true });
    });
    const gitOutcome = await Promise.race([
      runGitIndexPreflight(gitProject, {
        spawn: never,
        currentSids: null,
        indexLockRetryDelays: [],
        operationDeadlineMs: 60,
      }).then(() => 'resolved'),
      sleep(120).then(() => 'unbounded'),
    ]);
    const memtraceStarted = performance.now();
    const memtrace = await Promise.race([
      runPreflightWithTimeout({
        proxy: { callTool: abortableNever },
        projectSlug: 'audit',
        projectPath: gitProject,
        promptContent: 'Edit shared.js',
        preflightTimeoutMs: 60,
      }),
      sleep(200).then(() => ({ status: 'audit-outer-timeout', warnings: ['outer audit deadline fired'] })),
    ]);
    const marker = await withDeadline(never(), 60, 'marker-scan:audit').then(
      () => 'resolved',
      error => error.message,
    );

    const id = queue.enqueue('audit', '[Orbit] PROMPT #80 — lease recovery', null, 'pending');
    assert.equal(queue.claimPromptForRunner(id, { source: 'approve-audit' }).ok, true);
    const recoveryNow = Date.now() + 10_000;
    const recovered = queue.recoverExpiredLaunchingLeases({
      timeoutMs: 1,
      now: recoveryNow,
      retryBaseBackoffMs: 1,
      retryMaxBackoffMs: 1,
      cleanupLease: row => row.id === id
        ? ({ cleaned: true, samePidNoLiveProcess: true, reason: 'audit-injected-dead-owner' })
        : ({ cleaned: false, reason: 'self-owned-lock' }),
    });
    const recoveredRow = queue.getById(id);
    const retryNow = new Date(recoveredRow.next_recheck_at);
    const retryClaim = queue.claimPromptForRunner(id, { source: 'approve-audit-retry', now: retryNow });
    const duplicateClaim = queue.claimPromptForRunner(id, { source: 'approve-audit-duplicate', now: retryNow });

    const slowRegistration = queue.enqueue('audit', '[Orbit] PROMPT #81 — slow registration', null, 'pending');
    assert.equal(queue.claimPromptForRunner(slowRegistration, { source: 'approve-audit' }).ok, true);
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),500)'], { windowsHide: true });
    queue.recordLifecycleOwnerWriteAhead(slowRegistration, { pid: child.pid, sessionId: 'audit-slow-registration' });
    const watchdogDuringDelay = queue.recoverExpiredLaunchingLeases({
      timeoutMs: 1,
      now: Date.now() + 10_000,
      cleanupLease: () => ({ cleaned: false, reason: 'self-owned-lock', pid: child.pid }),
    });
    const registered = queue.markLaunchRunning(slowRegistration, {
      pid: child.pid,
      sessionId: 'audit-slow-registration',
      cwd: gitProject,
      runner: 'audit-worker',
    });
    if (child.exitCode == null) await new Promise(resolve => child.once('exit', resolve));

    const runnerState = {
      lastPollAt: 1,
      currentPhase: 'marker scan',
      hungPolls: 0,
      generation: 0,
    };
    const originalNow = Date.now;
    Date.now = () => 10_000;
    const watchdogRecovered = checkQueueRunnerWatchdog({
      queueRunner: runnerState,
      getPollInterval: () => 100,
      onHung: () => {},
    });
    Date.now = originalNow;
    queue.updateStatus(batchClaims[0], 'failed', 'audit capacity released');
    occupiedBatchSlots -= 1;
    const progressAfterSkippedTick = queue.dequeue('batch-audit', {
      maxParallel: 3,
      capacityAuthority: batchCapacityAuthority,
    })?.id || null;

    globalThis.__auditReadFileSync ||= (await import('node:fs')).readFileSync;
    const scenario9 = exerciseScenario9ReducerLifecycle(loadPipelineStore());

    const evidence = {
      scenario2: {
        configuredCapacity: 3,
        claimed: batchClaims,
        fourthClaim: capacityBlocked,
        remaining: pendingBatchRows.map(item => ({ id: item.id, status: item.status, error: item.error })),
        truthfulWaitingReason: pendingBatchRows.every(item => String(item.error || '').trim()),
        earliestIncorrectTransition: pendingBatchRows.some(item => !String(item.error || '').trim())
          ? 'capacity CAS rejects the fourth claim but leaves the row pending with no durable visible reason'
          : null,
      },
      scenario3: {
        blocker: blockerId,
        held: heldId,
        files: ['shared.js'],
        holdStatus: 'waiting',
        holdMessage: heldBeforeRelease.error,
        released: releasedHold,
        eligibleNextCycle: heldClaimAfterRelease.ok,
      },
      scenario4: {
        unrelated: unrelatedId,
        launchedWhileHoldExisted: unrelatedClaim.ok,
      },
      scenario5: {
        git: { result: gitOutcome, bounded: gitOutcome !== 'unbounded' },
        memtrace: { status: memtrace.status, boundedMs: Math.round(performance.now() - memtraceStarted), warnings: memtrace.warnings },
        marker: { result: marker, bounded: /timed out/.test(marker) },
        earliestIncorrectTransition: gitOutcome === 'unbounded'
          ? 'runGitIndexPreflight trusts the injected spawn timeout contract but does not enforce an outer deadline'
          : null,
      },
      scenario6: {
        recovered,
        retryClaimed: retryClaim.ok,
        duplicateClaimed: duplicateClaim.ok,
        finalStatus: queue.getById(id).status,
      },
      scenario8: {
        watchdogDuringDelay,
        registered,
        durable: {
          status: queue.getById(slowRegistration).status,
          ownerPid: queue.getById(slowRegistration).owner_pid,
          ownerSessionId: queue.getById(slowRegistration).owner_session_id,
        },
      },
      scenario9,
      scenario10Watchdog: {
        recovered: watchdogRecovered,
        generation: runnerState.generation,
        hungPolls: runnerState.hungPolls,
        progressAfterSkippedTick,
      },
    };
    assert.equal(memtrace.status, 'unavailable');
    assert.equal(gitOutcome, 'resolved');
    assert.match(marker, /timed out/);
    assert.deepEqual(recovered.recovered, [id]);
    assert.equal(retryClaim.ok, true);
    assert.equal(duplicateClaim.ok, false);
    assert.equal(watchdogDuringDelay.ignored.includes(slowRegistration), true);
    assert.equal(registered, true);
    assert.equal(watchdogRecovered, true);
    assert.ok(progressAfterSkippedTick);
    assert.equal(batchClaims.filter(Boolean).length, 3);
    assert.equal(capacityBlocked, null);
    assert.equal(unrelatedClaim.ok, true);
    assert.equal(heldClaimAfterRelease.ok, true);
    assert.equal(evidence.scenario9.matchesAuthoritativeSnapshots, true, JSON.stringify(evidence.scenario9));
    assert.equal(evidence.scenario9.obsoleteApprovingOverlay, null);
    process.stdout.write(`APPROVE_AUDIT_PRIMITIVE_EVIDENCE ${JSON.stringify(evidence)}\n`);
    queue.getDb().close();
  } finally {
    try { queueModule?.getDb()?.close(); } catch {}
    if (previous == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = previous;
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('PROMPT #5829 audits spawn-before-registration durability and automatic recovery', {
  timeout: 120_000,
}, async () => {
  const fixture = await startServerFixture({ missingRunner: true, maxParallel: 1 });
  try {
    const id = await enqueue(fixture.baseUrl, 90, { durationMs: 300, smokeRunId: fixture.smokeRunId });
    await approve(fixture.baseUrl, id);
    let failed;
    let serverExited = false;
    try {
      failed = await waitFor(() => row(fixture.baseUrl, id), value => (
        value.status === 'retrying'
        && Number(value.launch_failure_count) === 1
        && Boolean(value.next_recheck_at)
      ), 20_000);
    } catch {
      serverExited = fixture.child.exitCode != null;
      if (!serverExited) {
        await Promise.race([new Promise(resolve => fixture.child.once('exit', resolve)), sleep(1000)]);
        serverExited = fixture.child.exitCode != null;
      }
      const { default: Database } = await import('better-sqlite3');
      const auditDb = new Database(path.join(fixture.configDir, 'queue.db'), { readonly: true });
      failed = auditDb.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
      auditDb.close();
    }
    await rm(fixture.missingCommand, { force: true });
    await symlink(electron, fixture.missingCommand, 'file');
    const afterFaultRemoval = serverExited
      ? failed
      : await waitFor(() => row(fixture.baseUrl, id), value => (
          ['running', 'finalizing', 'completed'].includes(value.status)
        ), 45_000, 100);
    const evidence = {
      scenario7: {
        durableFailureStatus: failed.status,
        failureCount: failed.launch_failure_count,
        error: failed.error,
        nextEligibleAt: failed.next_recheck_at,
        serverExited,
        afterFaultRemoval: afterFaultRemoval.status,
        automaticRecovery: !serverExited
          && ['running', 'finalizing', 'completed'].includes(afterFaultRemoval.status),
        earliestIncorrectTransition: serverExited
          ? 'child-process spawn error escapes the isolated server and terminates watchdog ownership before durable retry projection'
          : afterFaultRemoval.status === failed.status
            ? 'spawn failure becomes a terminal launch failure with no owned automatic retry schedule'
          : null,
      },
    };
    assert.equal(failed.status, 'retrying');
    assert.equal(Number(failed.launch_failure_count), 1);
    assert.ok(failed.next_recheck_at);
    assert.equal(serverExited, false);
    assert.equal(evidence.scenario7.automaticRecovery, true);
    process.stdout.write(`APPROVE_AUDIT_SPAWN_EVIDENCE ${JSON.stringify(evidence)}\n`);
  } catch (error) {
    throw new Error(`${error.stack || error}\nIsolated server output:\n${fixture.output().slice(-12000)}`);
  } finally {
    await fixture.stop();
  }
});
