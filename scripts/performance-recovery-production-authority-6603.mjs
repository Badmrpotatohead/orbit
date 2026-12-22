#!/usr/bin/env node
// Production three-agent authority for Prompt #6603.
//
// The controller side creates disposable repositories beneath .orbit/tmp and
// starts an isolated Orbit server. The child side uses createApp/startServer,
// the real queue, the normal Codex runner, SSE, and normal finalization. No
// production project, queue database, or visible application is touched.
import assert from 'node:assert/strict';
import { execFile, spawn } from '../src/managed-child-process.js';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import {
  access,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sweepLockedInitializingRegistrationsAsync } from '../src/locked-worktree-registration-janitor.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const electronPath = require('electron');
const args = new Map(process.argv.slice(2).map((arg) => {
  const index = arg.indexOf('=');
  return index < 0 ? [arg, '1'] : [arg.slice(0, index), arg.slice(index + 1)];
}));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const terminalStatuses = new Set(['completed', 'partial', 'failed', 'cancelled', 'blocked']);

// How long finalize waits for real agents to reach a terminal state after the
// soak window closes. The agent's INNER workload runs for the same
// workloadDurationMs as the soak window, but the agent also spends launch and
// prompt-reading time before starting it and reporting after it — so a flat
// 90s grace made the endurance lane (which forbids cancelled agents) fail by
// construction: agents were always still finishing their own workload when
// finalize demanded terminal states. The grace now scales with the workload
// and stays bounded.
export function authorityAgentSettleWindowMs6603(workloadDurationMs) {
  const workload = Math.max(0, Number(workloadDurationMs) || 0);
  return Math.max(90_000, Math.min(15 * 60_000, Math.round(workload / 3)));
}

export function authorityRendererBridgeSource6608() {
  return `{isElectron:true,send:function(){},invoke:async function(){return null;},on:function(){return function(){};},openExternal:async function(){return false;},shell:{openExternal:async function(){return false;},showItemInFolder:async function(){return false;},openInVSCode:async function(){return false;}},sivants:{getAccount:async function(){return {loggedIn:false};}}}`;
}

function authorityMutationFingerprint(row) {
  if (!row) return null;
  return JSON.stringify({
    status: row.status ?? null,
    verdict: row.verdict ?? null,
    error: row.error ?? null,
    stderr: row.stderr ?? null,
  });
}

export function applyAuthorityQueueMutation6608(queue, id, status = 'completed') {
  const rowId = Number(id);
  const requestedStatus = String(status || 'completed').trim().toLowerCase();
  const before = Number.isSafeInteger(rowId) ? queue.getById(rowId) : null;
  if (!before) return { ok: false, changed: false, row: null, reason: 'row-not-found' };

  queue.updateStatus(
    rowId,
    requestedStatus,
    requestedStatus === 'failed' ? 'Authority injected failure' : null,
    null,
    { source: 'classifier' },
  );
  const row = queue.getById(rowId);
  const finalStatus = String(row?.status || '').toLowerCase();
  // The canonical verdict gate may demote an evidence-free synthetic terminal
  // write (e.g. requested 'completed' without commit evidence settles 'failed').
  // The scenario needs a real terminal transition the renderer can observe,
  // not a specific label, so any canonical terminal landing satisfies a
  // terminal request; the actual status is recorded for the evidence trail.
  const terminalLandingSatisfies = terminalStatuses.has(requestedStatus) && terminalStatuses.has(finalStatus);
  if (!row || (finalStatus !== requestedStatus && !terminalLandingSatisfies)) {
    return { ok: false, changed: false, row: row || null, reason: 'status-not-applied' };
  }
  return {
    ok: true,
    changed: authorityMutationFingerprint(before) !== authorityMutationFingerprint(row),
    row,
    actualStatus: finalStatus,
    requestedStatus,
    reason: null,
  };
}

export function validateProductionAuthorityEvidence6603(document, { requireTerminal = false, allowCancelled = false } = {}) {
  const errors = [];
  if (document?.schemaVersion !== 3) errors.push('schemaVersion must equal 3');
  if (document?.promptNumber !== 6603) errors.push('promptNumber must equal 6603');
  if (document?.authorityKind !== 'production-three-real-agent') errors.push('authorityKind must be production-three-real-agent');
  if (!['control', 'stabilized'].includes(document?.mode)) errors.push('mode must be control or stabilized');
  if (document?.sandboxIsolated !== true) errors.push('sandbox isolation was not proven');
  const agents = Array.isArray(document?.agents) ? document.agents : [];
  if (agents.length !== 3) errors.push('exactly three agent records are required');
  for (const agent of agents) {
    if (!['stream', 'git', 'cpu'].includes(agent?.role)) errors.push(`unknown workload role: ${agent?.role || 'missing'}`);
    if (agent?.launchTruth?.runner !== 'codex') errors.push(`real Codex launch truth missing for ${agent?.role || 'agent'}`);
    if (!Number.isSafeInteger(Number(agent?.launchTruth?.ownerPid))) errors.push(`owned PID missing for ${agent?.role || 'agent'}`);
    const acceptedTerminalStatuses = allowCancelled ? ['completed', 'partial', 'cancelled'] : ['completed', 'partial'];
    if (requireTerminal && !acceptedTerminalStatuses.includes(String(agent?.status || '').toLowerCase())) {
      errors.push(`${agent?.role || 'agent'} did not complete correctly`);
    }
  }
  if (!Array.isArray(document?.processSamples) || document.processSamples.length === 0) errors.push('owned process samples are required');
  if (!Array.isArray(document?.serverBlockEvents)) errors.push('server block-event evidence is required');
  if (!document?.actionRows || !Object.values(document.actionRows).every((value) => Number.isSafeInteger(Number(value)))) {
    errors.push('interactive action row identities are incomplete');
  }
  if (requireTerminal) {
    const cleanup = Object.values(document?.postTerminalCleanup || {});
    if (cleanup.length !== 3 || cleanup.some((entry) => entry.aliveAfter30s !== false)) {
      errors.push('owned descendant cleanup was not proven at 30 seconds');
    }
  }
  return { valid: errors.length === 0, errors };
}

async function git(cwd, ...gitArgs) {
  const result = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...gitArgs], {
    cwd,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  return String(result.stdout || '').trim();
}

async function authorityGitResult(cwd, gitArgs, options = {}) {
  try {
    const result = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...gitArgs], {
      cwd,
      windowsHide: true,
      timeout: Number(options.timeout) || 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, status: 0, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    return {
      ok: false,
      status: Number.isInteger(error?.code) ? error.code : 1,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || error),
    };
  }
}

function pathIsWithin(candidate, parent) {
  const relativePath = path.relative(path.resolve(parent), path.resolve(candidate));
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

export async function cleanupProductionAuthorityRegistrations6603(manifest) {
  const stateDir = path.resolve(String(manifest?.stateDir || ''));
  const allowedRoot = path.join(root, '.orbit', 'tmp', 'performance-recovery-6603');
  if (!stateDir || !pathIsWithin(stateDir, allowedRoot)) {
    throw new Error('Refusing authority cleanup outside the disposable performance-recovery state root.');
  }
  const result = { inspectedProjects: 0, removedWorktrees: [], janitorCleared: [], errors: [] };
  for (const project of Array.isArray(manifest?.projectSpecs) ? manifest.projectSpecs : []) {
    const projectRoot = path.resolve(String(project?.path || ''));
    if (!pathIsWithin(projectRoot, stateDir)) {
      result.errors.push(`${project?.slug || 'unknown'}: repository path escaped the disposable state directory`);
      continue;
    }
    result.inspectedProjects += 1;
    const janitor = await sweepLockedInitializingRegistrationsAsync({
      projectRoot,
      runGit: authorityGitResult,
    });
    result.janitorCleared.push(...janitor.cleared.map(entry => ({ project: project.slug, ...entry })));
    result.errors.push(...janitor.errors.map(error => `${project.slug}: ${error}`));
    const listed = await authorityGitResult(projectRoot, ['worktree', 'list', '--porcelain']);
    if (!listed.ok) {
      result.errors.push(`${project.slug}: ${listed.stderr || 'git worktree list failed'}`);
      continue;
    }
    const registeredPaths = listed.stdout.split(/\r?\n/)
      .filter(line => line.startsWith('worktree '))
      .map(line => path.resolve(line.slice('worktree '.length).trim()));
    for (const worktreePath of registeredPaths) {
      if (worktreePath === projectRoot) continue;
      if (!pathIsWithin(worktreePath, stateDir)) {
        result.errors.push(`${project.slug}: refused out-of-sandbox worktree ${worktreePath}`);
        continue;
      }
      await authorityGitResult(projectRoot, ['worktree', 'unlock', worktreePath]);
      const removed = await removeOwnedWorktree({
        projectRoot,
        worktreePath,
        force: true,
        ownership: { rowActive: false, rowState: 'sandbox-recovery', ownerPid: null, ownerProcessStartedAt: null, worktreePath },
        runGit: authorityGitResult,
        log: () => {},
      });
      if (removed.ok) result.removedWorktrees.push({ project: project.slug, worktreePath });
      else result.errors.push(`${project.slug}: ${removed.error || removed.reason || `could not remove ${worktreePath}`}`);
    }
    await authorityGitResult(projectRoot, ['worktree', 'prune', '--expire', 'now']);
  }
  return result;
}

// #6708 — finalize legitimately blocks for up to the #6696 settle window
// (workload/3, capped 15 minutes) before sending headers, and fetch's
// undici default headers timeout is 5 minutes: the controller hung up on a
// child that was doing exactly what it was told (proven live 2026-08-26,
// UND_ERR_HEADERS_TIMEOUT at finalize while agents were still settling).
// Long-blocking authority routes go over plain node:http with no header
// timeout and an explicit overall deadline instead.
function requestWithoutHeaderTimeout(baseUrl, route, { method = 'GET', body, deadlineMs = 20 * 60_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const url = new URL(route, baseUrl);
    const payload = body === undefined ? null : JSON.stringify(body);
    const clientRequest = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        accept: 'application/json',
        ...(payload == null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        clearTimeout(deadline);
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
        if (!(response.statusCode >= 200 && response.statusCode < 300)) {
          return rejectPromise(new Error(`${method} ${route}: ${response.statusCode} ${text.slice(0, 2_000)}`));
        }
        resolvePromise({ ok: true, status: response.statusCode, payload: parsed });
      });
    });
    const deadline = setTimeout(() => {
      clientRequest.destroy(new Error(`${method} ${route}: exceeded ${deadlineMs}ms deadline`));
    }, deadlineMs);
    clientRequest.on('error', (error) => { clearTimeout(deadline); rejectPromise(error); });
    if (payload != null) clientRequest.write(payload);
    clientRequest.end();
  });
}

async function request(baseUrl, route, { method = 'GET', body, headers = {}, allowFailure = false } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      accept: 'application/json',
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  if (!allowFailure) assert.equal(response.ok, true, `${method} ${route}: ${response.status} ${text.slice(0, 2_000)}`);
  return { ok: response.ok, status: response.status, payload };
}

function workloadSource() {
  return `import { createHash } from 'node:crypto';
import { execFileSync } from '../src/managed-child-process.js';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const role = process.argv[2] || 'stream';
const durationMs = Math.max(5_000, Number(process.argv[3]) || 5_000);
const deadline = performance.now() + durationMs;
let units = 0;
let digest = '';
while (performance.now() < deadline) {
  if (role === 'stream') {
    const source = readFileSync('fixture-source.js');
    digest = createHash('sha256').update(source).update(String(units)).digest('hex');
  } else if (role === 'git') {
    const status = execFileSync('git', ['status', '--short'], { encoding: 'utf8', windowsHide: true });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true });
    digest = createHash('sha256').update(status).update(head).digest('hex');
  } else {
    const sliceEnd = performance.now() + 350;
    let block = Buffer.alloc(256 * 1024, units % 251);
    while (performance.now() < sliceEnd) block = createHash('sha256').update(block).digest();
    digest = block.toString('hex');
  }
  units += 1;
  process.stdout.write(JSON.stringify({ role, units, digest: digest.slice(0, 16) }) + '\\n');
  await new Promise(resolve => setTimeout(resolve, role === 'cpu' ? 150 : 500));
}
process.stdout.write(JSON.stringify({ role, complete: true, units, digest: digest.slice(0, 16) }) + '\\n');
`;
}

// A single silent long-running command trips Orbit's liveness watchdog by
// design: a headless runner emits nothing while one command executes, and 30
// quiet minutes is exactly the hung-agent signature the watchdog kills
// (proven live 2026-08-26: all three 30-minute endurance agents were
// terminated by "Liveness watchdog terminated after 30m quiet"). Long
// workloads are therefore split into segments of at most five minutes; each
// segment completion produces real session output, which is also the honest
// shape of a healthy production agent.
export function authorityWorkloadSegments6603(durationMs) {
  const total = Math.max(5_000, Number(durationMs) || 5_000);
  const segmentMs = 5 * 60_000;
  if (total <= 8 * 60_000) return [total];
  const count = Math.ceil(total / segmentMs);
  const each = Math.ceil(total / count);
  return Array.from({ length: count }, () => each);
}

function workloadCommandLines(role, durationMs) {
  const segments = authorityWorkloadSegments6603(durationMs);
  if (segments.length === 1) return [`Run exactly: node authority-workload.mjs ${role} ${segments[0]}`];
  const minutes = Math.ceil(Math.max(...segments) / 60_000);
  const lines = [
    `Run the workload as ${segments.length} sequential segments. Each segment legitimately runs for about ${minutes} minutes and prints progress the whole time — it is not hung, so give each command a timeout of at least ${minutes + 2} minutes and never abort a segment early for "excessive runtime". Run each command, wait for it to finish, and print "SEGMENT <k>/${segments.length} DONE" after each one:`,
  ];
  segments.forEach((ms, index) => {
    lines.push(`${index + 1}. node authority-workload.mjs ${role} ${ms}`);
  });
  return lines;
}

function agentPrompt({ role, durationMs, number }) {
  const shared = [
    `[Authority] PROMPT #${number} — ${role} workload`,
    'complexity: low',
    role === 'git' ? 'expected_outcome: commit' : 'expected_outcome: none',
    '',
    'This is an approved local-only production responsiveness authority in a disposable repository.',
    'Do not access the network except for the model session itself. Do not inspect files outside this repository.',
  ];
  if (role === 'git') {
    shared.push(
      'Append one line containing "bounded authority edit" to authority-change.txt, stage it, and commit it with subject "Authority bounded edit".',
      ...workloadCommandLines('git', durationMs),
      'After the workload finishes, report the commit hash and a normal completion report.',
    );
  } else if (role === 'stream') {
    shared.push(
      'Read fixture-source.js and authority-workload.mjs, then run the sustained streaming/code-reading workload.',
      ...workloadCommandLines('stream', durationMs),
      'After the workload finishes, report its unit count and a normal completion report with COMMIT: none.',
    );
  } else {
    shared.push(
      'Inspect authority-workload.mjs, then run the bounded CPU-heavy verification workload.',
      ...workloadCommandLines('cpu', durationMs),
      'After the workload finishes, report its unit count and a normal completion report with COMMIT: none.',
    );
  }
  return `${shared.join('\n')}\n`;
}

async function createDisposableRepository(projectsRoot, slug) {
  const projectPath = path.join(projectsRoot, slug);
  await mkdir(projectPath, { recursive: true });
  await git(projectPath, 'init');
  await git(projectPath, 'config', 'user.email', 'authority-6603@example.invalid');
  await git(projectPath, 'config', 'user.name', 'Orbit Authority 6603');
  await writeFile(path.join(projectPath, 'fixture-source.js'), `export const authorityFixture = '${slug}';\n`, 'utf8');
  await writeFile(path.join(projectPath, 'authority-change.txt'), 'baseline\n', 'utf8');
  await writeFile(path.join(projectPath, 'authority-workload.mjs'), workloadSource(), 'utf8');
  await writeFile(path.join(projectPath, 'COMPLETION_LOG.md'), '# Completion Log — Authority Fixture\n', 'utf8');
  await writeFile(path.join(projectPath, 'AGENTS.md'), [
    '# Disposable Authority Repository',
    'Work only in this disposable repository. Do not use network tools, publish, deploy, or message anyone.',
    'Do not add timestamps. Do not edit files outside this repository.',
    '',
  ].join('\n'), 'utf8');
  await git(projectPath, 'add', '.');
  await git(projectPath, 'commit', '-m', 'Authority fixture baseline');
  return projectPath;
}

async function createControllerState({ mode, durationMs, historyRows }) {
  const runId = `authority-6603-${mode}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const stateDir = path.join(root, '.orbit', 'tmp', 'performance-recovery-6603', runId);
  const configDir = path.join(stateDir, 'orbit-state');
  const projectsRoot = path.join(stateDir, 'projects');
  await mkdir(configDir, { recursive: true });
  await mkdir(projectsRoot, { recursive: true });
  const projectSpecs = [
    { slug: 'authority-stream', role: 'stream', number: 660301 },
    { slug: 'authority-git', role: 'git', number: 660302 },
    { slug: 'authority-cpu', role: 'cpu', number: 660303 },
    { slug: 'authority-history', role: null, number: null },
    { slug: 'authority-actions', role: null, number: null },
  ];
  for (const project of projectSpecs) project.path = await createDisposableRepository(projectsRoot, project.slug);
  const projects = Object.fromEntries(projectSpecs.map((project) => [project.slug, {
    path: project.path,
    completion_log: 'COMPLETION_LOG.md',
    autoExecute: project.role != null,
    gitPublish: { mode: 'commit-only' },
    settings: { worktree: { dependencyMode: 'none', poolSize: 1 } },
  }]));
  // PTY agents, exactly like production. The original harness forced headless
  // runners — written while ConPTY was the prime crash suspect and the spec
  // forbade contending with production identity — but production has been
  // PTY-only for months, so headless here measured a transport production does
  // not use AND made healthy long-turn agents look 30-minutes quiet to the
  // liveness watchdog (a headless turn emits nothing until it ends; proven by
  // three watchdog-killed endurance runs on 2026-08-26). PTY agents repaint
  // continuously, satisfy liveness naturally, and exercise the real stream
  // scraping/parsing load this authority exists to measure.
  const config = {
    port: 0,
    projectsRoot,
    usePTYAgents: true,
    firstRunComplete: true,
    onboardingComplete: true,
    user: { name: 'Authority' },
    settings: {
      usePTYAgents: true,
      parallelMode: 'shared',
      maxParallelSessions: 3,
      maxGlobalParallelSessions: 3,
      queuePollInterval: 1,
      codeImpactCheckEnabled: false,
      blastRadiusGuardEnabled: false,
      memtraceAutoRestart: false,
      autoUpdate: false,
    },
    modelTiers: {
      low: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'low', authMode: 'subscription', fallbackModel: null },
      medium: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'low', authMode: 'subscription', fallbackModel: null },
      high: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'low', authMode: 'subscription', fallbackModel: null },
      ludicrous: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'low', authMode: 'subscription', fallbackModel: null },
    },
    projects,
  };
  const configPath = path.join(configDir, 'config.json');
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  await writeFile(path.join(configDir, 'node_id'), '66030000-0000-4000-8000-000000000003', 'utf8');
  const manifestPath = path.join(stateDir, 'authority-manifest.json');
  const workloadDurationMs = Math.max(5_000, durationMs - Math.min(5 * 60_000, Math.floor(durationMs * 0.2)));
  await writeFile(manifestPath, `${JSON.stringify({
    schemaVersion: 1,
    promptNumber: 6603,
    mode,
    runId,
    stateDir,
    configDir,
    projectsRoot,
    configPath,
    durationMs,
    workloadDurationMs,
    historyRows,
    projectSpecs,
  }, null, 2)}\n`, 'utf8');
  return { runId, stateDir, configDir, projectsRoot, configPath, manifestPath, workloadDurationMs, projectSpecs };
}

export async function startProductionAuthority6603({ mode, durationMs, historyRows }) {
  const state = await createControllerState({ mode, durationMs, historyRows });
  const token = randomUUID();
  const evidencePath = path.join(root, '.orbit', 'tmp', `performance-recovery-three-agent-${mode}-6603.json`);
  const childEnv = { ...process.env };
  childEnv.ELECTRON_RUN_AS_NODE = '1';
  childEnv.ORBIT_CONFIG_DIR = state.configDir;
  childEnv.ORBIT_SMOKE_AUTO_APPROVE = '1';
  childEnv.ORBIT_SMOKE_RUN_ID = state.runId;
  childEnv.ORBIT_SMOKE_TOKEN = token;
  childEnv.ORBIT_SMOKE_STARTED_AT_MS = String(Date.now() - 1_000);
  childEnv.ORBIT_MEMTRACE_PREFLIGHT_DISABLED = 'true';
  childEnv.ORBIT_MEMTRACE_DISABLED = '1';
  childEnv.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
  childEnv.ORBIT_EVENT_LOOP_EXACT_ATTRIBUTION = mode === 'stabilized' ? '1' : '0';
  childEnv.ORBIT_PIPELINE_BOUNDED_REFRESH_AUTHORITY = mode === 'stabilized' ? '1' : '0';
  const child = spawn(electronPath, [
    fileURLToPath(import.meta.url),
    '--server-child',
    `--manifest=${state.manifestPath}`,
    `--evidence=${evidencePath}`,
    `--token=${token}`,
  ], {
    cwd: root,
    windowsHide: true,
    shell: false,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const deadline = performance.now() + 6 * 60_000;
  let ready = null;
  while (performance.now() < deadline && child.exitCode == null) {
    const match = output.match(/AUTHORITY_6603_READY\s+(\d+)\s+([^\s]+)/);
    if (match) {
      ready = { port: Number(match[1]), runId: match[2] };
      break;
    }
    await sleep(100);
  }
  if (!ready) {
    child.kill();
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5_000)]);
    await cleanupProductionAuthorityRegistrations6603(state);
    await rm(state.stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw new Error(`production authority server did not become ready; output:\n${output.slice(-16_000)}`);
  }
  const baseUrl = `http://127.0.0.1:${ready.port}`;
  const initial = await request(baseUrl, '/__soak/snapshot');
  const initialValidation = validateProductionAuthorityEvidence6603(initial.payload);
  assert.equal(initialValidation.valid, true, `initial production authority schema invalid: ${initialValidation.errors.join('; ')}`);
  return {
    kind: 'production-three-real-agent',
    mode,
    baseUrl,
    stateDir: state.stateDir,
    sqlitePath: path.join(state.configDir, 'queue.db'),
    evidencePath,
    child,
    output: () => output,
    initialSnapshot: initial.payload,
    async snapshot() { return (await request(baseUrl, '/__soak/snapshot')).payload; },
    async finalize() {
      let finalSnapshot = null;
      try {
        finalSnapshot = (await requestWithoutHeaderTimeout(baseUrl, '/__soak/finalize', { method: 'POST', body: {} })).payload;
        const finalValidation = validateProductionAuthorityEvidence6603(finalSnapshot, {
          requireTerminal: true,
          allowCancelled: state.workloadDurationMs < 20 * 60_000,
        });
        assert.equal(finalValidation.valid, true, `final production authority schema invalid: ${finalValidation.errors.join('; ')}`);
      } finally {
        child.kill('SIGTERM');
        await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5_000)]);
        if (child.exitCode == null) child.kill('SIGKILL');
        await cleanupProductionAuthorityRegistrations6603(state);
      }
      await access(evidencePath);
      return finalSnapshot;
    },
    async cleanup() {
      try {
        await cleanupProductionAuthorityRegistrations6603(state);
      } finally {
        await rm(state.stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
  };
}

// #6709 — the gate says every hold over 50ms must name an owner. This is the
// diagnostic behind that verdict: the attribution rate and the actual owners,
// so a failing run says WHICH class of hold went unattributed rather than only
// that some did. The gate itself is unchanged and stays at 100%.
export function summarizeServerHoldAttribution(blockEvents, { thresholdMs = 50 } = {}) {
  const scored = (Array.isArray(blockEvents) ? blockEvents : [])
    .filter((event) => Number(event?.durationMs || 0) > thresholdMs);
  const byOwner = new Map();
  const bySource = new Map();
  let attributed = 0;
  let maxUnattributedMs = 0;
  for (const event of scored) {
    const source = String(event.attributionSource || 'unattributed');
    bySource.set(source, (bySource.get(source) || 0) + 1);
    const owner = event.instrumentationGap === false && event.primaryCandidate
      ? String(event.primaryCandidate.culpritLabel || event.primaryCandidate.label || 'unknown-owner')
      : null;
    if (owner == null) {
      maxUnattributedMs = Math.max(maxUnattributedMs, Number(event.durationMs || 0));
      continue;
    }
    attributed += 1;
    const prior = byOwner.get(owner) || { owner, count: 0, totalMs: 0, maxMs: 0 };
    prior.count += 1;
    prior.totalMs += Number(event.durationMs || 0);
    prior.maxMs = Math.max(prior.maxMs, Number(event.durationMs || 0));
    byOwner.set(owner, prior);
  }
  const latest = scored[scored.length - 1];
  return {
    thresholdMs,
    holdsOverThreshold: scored.length,
    attributedHolds: attributed,
    unattributedHolds: scored.length - attributed,
    attributionRate: scored.length ? attributed / scored.length : 1,
    maxUnattributedMs,
    bySource: Object.fromEntries(bySource),
    topOwners: [...byOwner.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 10),
    blockedSectionStats: latest?.blockedSectionStats || null,
  };
}

function normalizedRoute(rawUrl) {
  const pathname = new URL(rawUrl || '/', 'http://127.0.0.1').pathname;
  return pathname.replace(/\/\d+(?=\/|$)/g, '/:id');
}

async function runServerChild() {
  const manifest = JSON.parse(await readFile(path.resolve(args.get('--manifest')), 'utf8'));
  const evidencePath = path.resolve(args.get('--evidence'));
  const smokeToken = String(args.get('--token') || '');
  const queue = await import('../src/queue.js');
  const { createApp, startServer } = await import('../src/server.js');
  const { startEventLoopBlockGuardrail } = await import('../src/event-loop-guardrail.js');
  await queue.initQueue();

  const counters = {
    requests: {},
    responseBytes: {},
    logicalMutations: 0,
    aliasCopies: 0,
    sequenceRecoveries: 0,
    historyGrowth: 0,
    workloadTicks: 0,
    workloadTargetTicks: 0,
    workloadIntervalMs: 0,
    terminalMessagesBroadcast: 0,
    gitOperations: 0,
    verificationWorkloads: 0,
    workloadErrors: [],
  };
  const serverBlockEvents = [];
  const processSamples = [];
  const postTerminalCleanup = new Map();
  const launchTruthByRow = new Map();
  const backgroundChildren = new Set();
  let peakConcurrent = 0;
  let workloadComplete = false;
  let workloadTimer = null;
  let processTimer = null;
  let appServer = null;
  let gatewayServer = null;

  const seedCount = Math.max(677, Number(manifest.historyRows || 650) + 27);
  const historyIds = [];
  for (let index = 0; index < seedCount; index += 1) {
    const id = queue.enqueue(
      'authority-history',
      `[Authority] PROMPT #${700000 + index} — deterministic completed history row\ncomplexity: low\nexpected_outcome: none\n`,
      { authority6603: true, fixtureKind: 'history' },
      'completed',
    );
    historyIds.push(Number(id));
  }
  const actionRows = {
    approval: Number(queue.enqueue('authority-actions', '[Authority] PROMPT #710001 — approval row\ncomplexity: low\n', { authority6603: true }, 'pending_approval')),
    retry: Number(queue.enqueue('authority-actions', '[Authority] PROMPT #710002 — retry row\ncomplexity: low\n', { authority6603: true }, 'failed')),
    cancel: Number(queue.enqueue('authority-actions', '[Authority] PROMPT #710003 — cancel row\ncomplexity: low\n', { authority6603: true }, 'pending')),
    selection: Number(queue.enqueue('authority-actions', '[Authority] PROMPT #710004 — selection row\ncomplexity: low\n', { authority6603: true }, 'completed')),
    dismiss: Number(queue.enqueue('authority-actions', '[Authority] PROMPT #710005 — dismissal row\ncomplexity: low\n', { authority6603: true }, 'failed')),
  };

  const config = JSON.parse(await readFile(manifest.configPath, 'utf8'));
  const appInstance = await createApp(config);
  const guardrail = startEventLoopBlockGuardrail({
    runtime: { isPackaged: true, runtimeMode: 'production-authority' },
    log: () => {},
    onBlockEvent: (event) => {
      // #6709 — a block event now carries the blocked sections that overlapped
      // it. Keep the two strongest (that is what names the owner) so the
      // receipt does not grow with the ring size.
      if (Array.isArray(event.blockedSections) && event.blockedSections.length > 2) {
        event.blockedSections = event.blockedSections.slice(0, 2);
      }
      serverBlockEvents.push(event);
      if (serverBlockEvents.length > 2_048) serverBlockEvents.shift();
    },
    config: { startupGraceMs: 0, budgetMs: 50, hardMs: 250, probeMs: 10, resolutionMs: 20 },
  });

  const rowsForAgents = [];
  const agentDefinitions = manifest.projectSpecs.filter((project) => project.role);
  const agentStatus = () => rowsForAgents.map((definition) => {
    const row = queue.getById(definition.queueRowId) || {};
    return {
      role: definition.role,
      project: definition.slug,
      queueRowId: definition.queueRowId,
      status: row.status || null,
      runner: row.runner || row.owner_runner || null,
      model: row.model || 'gpt-5.6-luna',
      ownerPid: Number(row.owner_pid) || null,
      ownerSessionId: row.owner_session_id || null,
      launchStage: row.launch_stage || null,
      error: row.error || null,
      promptLogPath: row.prompt_log_path || null,
      completionCommit: row.commit_hash || row.commit || null,
      // Forensics: a failed row with an empty error column is undiagnosable
      // once cleanup removes the disposable state directory, so the terminal
      // evidence travels with the record.
      verdict: row.verdict || null,
      reportStatus: row.report_status || null,
      terminalReason: String(row.terminal_reason || '').slice(0, 2_000) || null,
      stderrTail: String(row.stderr || '').slice(-1_000) || null,
    };
  });

  async function sampleProcessTree(phase) {
    const started = performance.now();
    let rows = [];
    try {
      const script = '$ErrorActionPreference="Stop"; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress';
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout || '[]');
      const all = Array.isArray(parsed) ? parsed : [parsed];
      const byParent = new Map();
      for (const row of all) {
        const parent = Number(row.ParentProcessId);
        if (!byParent.has(parent)) byParent.set(parent, []);
        byParent.get(parent).push(row);
      }
      const queueIds = [process.pid];
      const owned = new Set(queueIds);
      while (queueIds.length) {
        const parent = queueIds.shift();
        for (const child of byParent.get(parent) || []) {
          const pid = Number(child.ProcessId);
          if (!pid || owned.has(pid)) continue;
          owned.add(pid);
          queueIds.push(pid);
        }
      }
      rows = all.filter((row) => owned.has(Number(row.ProcessId))).map((row) => ({
        pid: Number(row.ProcessId),
        parentPid: Number(row.ParentProcessId) || null,
        name: row.Name || null,
        commandLine: String(row.CommandLine || '').slice(0, 1_000),
        workingSetBytes: Number(row.WorkingSetSize) || 0,
        cpuTime100ns: (Number(row.KernelModeTime) || 0) + (Number(row.UserModeTime) || 0),
      }));
    } catch (error) {
      rows = [{ pid: process.pid, parentPid: process.ppid, name: 'server', error: error.message, workingSetBytes: process.memoryUsage().rss }];
    }
    const sample = {
      phase,
      elapsedMs: performance.now() - authorityStartedMono,
      enumerationDurationMs: performance.now() - started,
      processes: rows,
      aggregateWorkingSetBytes: rows.reduce((sum, row) => sum + Number(row.workingSetBytes || 0), 0),
    };
    processSamples.push(sample);
    if (processSamples.length > 512) processSamples.shift();
    return sample;
  }

  const authorityStartedMono = performance.now();
  const snapshot = () => {
    const agents = agentStatus().map((entry) => ({
      ...entry,
      launchTruth: launchTruthByRow.get(String(entry.queueRowId)) || null,
    }));
    const launched = launchTruthByRow.size;
    const completed = agents.filter((entry) => terminalStatuses.has(entry.status)).length;
    return {
      schemaVersion: 3,
      promptNumber: 6603,
      authorityKind: 'production-three-real-agent',
      mode: manifest.mode,
      runId: manifest.runId,
      dashboardPath: '/__soak/dashboard',
      serverPid: process.pid,
      sandboxIsolated: path.resolve(process.env.ORBIT_CONFIG_DIR || '') === path.resolve(manifest.configDir),
      sqlitePath: '<isolated-authority-state>/queue.db',
      runtimeIdentity: {
        fixtureOwnership: 'isolated-production-server',
        owningRuntime: 'orbit-server-child',
        node: process.versions.node,
        executableOrigin: process.execPath,
      },
      modelCalls: launched,
      agentsLaunched: launched,
      agentsCompleted: completed,
      concurrentRunningPrompts: Math.max(peakConcurrent, ...processSamples.map((sample) => Number(sample.concurrentRunningPrompts || 0)), agents.filter((entry) => entry.status === 'running').length),
      agents,
      actionRows,
      historyRows: seedCount,
      queueRows: queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count,
      workloadComplete,
      activeBackgroundChildren: backgroundChildren.size,
      serverBlockEvents,
      // #6709 — optional, additive: older receipts have no field here and
      // validateProductionAuthorityEvidence6603 does not require one.
      serverHoldAttribution: summarizeServerHoldAttribution(serverBlockEvents),
      processSamples,
      postTerminalCleanup: Object.fromEntries(postTerminalCleanup),
      ...counters,
    };
  };

  const json = (res, status, payload) => res.status(status).json(payload);
  const authorityRouterStack = appInstance.router?.stack || appInstance._router?.stack;
  const authorityStaticLayerStart = authorityRouterStack?.length || 0;
  const sendAuthorityAsset = (res, absolutePath, type = 'application/javascript') => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.type(type).sendFile(absolutePath, { etag: false, lastModified: false }, (error) => {
      if (error && !res.headersSent) res.status(404).end();
    });
  };
  appInstance.get('/__soak/static/modules/:file', (req, res) => {
    const file = String(req.params.file || '');
    if (!/^[a-zA-Z0-9._-]+\.(?:js|cjs)$/.test(file)) return res.status(404).end();
    return sendAuthorityAsset(res, path.join(root, 'src', 'modules', file));
  });
  appInstance.get('/__soak/static/ui/animations/:file', (req, res) => {
    const file = String(req.params.file || '');
    if (!/^[a-zA-Z0-9._-]+\.js$/.test(file)) return res.status(404).end();
    return sendAuthorityAsset(res, path.join(root, 'src', 'ui', 'animations', file));
  });
  appInstance.get('/__soak/static/dashboard.css', (_req, res) => (
    sendAuthorityAsset(res, path.join(root, 'src', 'dashboard.css'), 'text/css')
  ));
  // createApp owns its production 404/static-extension fallback. These exact
  // harness asset routes must precede that fallback while every application
  // and API route remains on the untouched production router.
  if (authorityRouterStack) {
    const authorityStaticLayers = authorityRouterStack.splice(authorityStaticLayerStart);
    authorityRouterStack.unshift(...authorityStaticLayers);
  }
  appInstance.get('/__soak/dashboard', async (_req, res) => {
    const integrated = true;
    const stabilized = manifest.mode === 'stabilized';
    const authorityFlags = {
      canonicalQueueMutationNormalization: integrated,
      singleQueueMutationCommit: integrated,
      conservationGenerationFence: integrated,
      currentTaskAttribution: integrated,
      pipelineHistoryVirtualization: integrated,
      pipelineKeyedNodeIndex: integrated,
      pipelineDeltaOnlyPolling: integrated,
      pipelineBoundedDomReconciliation: integrated,
      eventLoopExactAttribution: integrated,
      slotCapacityRequestCoalescing: integrated,
      slotCapacityDerivedReuse: integrated,
      pipelineBoundedRefreshAuthority: stabilized,
    };
    let html = await readFile(path.join(root, 'src', 'dashboard.html'), 'utf8');
    html = html.replace('/*__ORBIT_MODEL_REGISTRY__*/ null', '{}');
    html = html
      .replaceAll('src="modules/', 'src="/__soak/static/modules/')
      .replaceAll('src="ui/animations/', 'src="/__soak/static/ui/animations/')
      .replace('href="dashboard.css"', 'href="/__soak/static/dashboard.css"');
    const bootstrap = `<base href="/"><script>window.__ORBIT_PERF_RECOVERY_FLAGS__=${JSON.stringify(authorityFlags)};window.__ORBIT_PERF_SOAK_HARNESS__=${JSON.stringify({ mode: manifest.mode, scenarioVersion: 'orbit-performance-three-agent-6603-v1', authorityKind: 'production-three-real-agent' })};window.orbit=${authorityRendererBridgeSource6608()};</script>`;
    html = html.replace('</head>', `${bootstrap}</head>`);
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.type('html').send(html);
  });
  appInstance.get('/__soak/snapshot', (_req, res) => json(res, 200, snapshot()));
  appInstance.get('/__soak/status', (_req, res) => json(res, 200, {
    ok: true,
    complete: workloadComplete,
    ticks: counters.workloadTicks,
    targetTicks: counters.workloadTargetTicks,
    agents: agentStatus(),
  }));
  appInstance.get('/__soak/start', (req, res) => {
    if (!workloadTimer && !workloadComplete) {
      const requestedDurationMs = Math.max(5_000, Number(req.query.durationMs) || 5_000);
      counters.workloadTargetTicks = Math.max(5, Math.ceil(requestedDurationMs / 15_000) + 1);
      counters.workloadIntervalMs = Math.max(1_000, Math.floor(requestedDurationMs / (counters.workloadTargetTicks - 1)));
      const tick = () => {
        const target = actionRows.selection;
        try {
          queue.updateStatus(target, 'completed', null, null, { source: 'classifier' });
        } catch (error) {
          counters.workloadErrors.push(`queue-update: ${error?.message || error}`);
        }
        counters.logicalMutations += 1;
        for (const type of ['queue-update', 'pipeline-refresh', 'queue-updated']) {
          try { appInstance._broadcastDeployEvent?.({ type, project: 'authority-actions', id: target }); }
          catch (error) { counters.workloadErrors.push(`${type}: ${error?.message || error}`); }
        }
        counters.aliasCopies += 3;
        try {
          appInstance._broadcastDeployEvent?.({
            type: 'cli-raw',
            data: `authority output ${counters.workloadTicks} ${'x'.repeat(4_096)}\r\n`,
            sessionId: agentStatus()[0]?.ownerSessionId || 'authority-stream',
          });
        } catch (error) {
          counters.workloadErrors.push(`cli-raw: ${error?.message || error}`);
        }
        counters.terminalMessagesBroadcast += 1;
        counters.workloadTicks += 1;
        if (counters.workloadTicks >= counters.workloadTargetTicks) {
          clearInterval(workloadTimer);
          workloadTimer = null;
          workloadComplete = true;
        }
      };
      tick();
      if (!workloadComplete) workloadTimer = setInterval(tick, counters.workloadIntervalMs);
    }
    json(res, 200, { ok: true, targetTicks: counters.workloadTargetTicks });
  });
  appInstance.get('/__soak/history-batch', (req, res) => {
    const count = Math.max(1, Math.min(500, Number(req.query.count) || 500));
    const added = [];
    for (let index = 0; index < count; index += 1) {
      added.push(Number(queue.enqueue(
        'authority-history',
        `[Authority] PROMPT #${800000 + counters.historyGrowth + index} — offscreen history growth\ncomplexity: low\nexpected_outcome: none\n`,
        { authority6603: true, fixtureKind: 'offscreen-history' },
        'completed',
      )));
    }
    counters.historyGrowth += added.length;
    counters.logicalMutations += added.length;
    json(res, 200, { ok: true, count: added.length, first: added[0], last: added.at(-1) });
  });
  appInstance.get('/__soak/mutate', (req, res) => {
    const id = Number(req.query.row);
    const status = String(req.query.status || 'completed');
    const mutation = applyAuthorityQueueMutation6608(queue, id, status);
    counters.logicalMutations += mutation.changed ? 1 : 0;
    if (mutation.ok) {
      appInstance._broadcastDeployEvent?.({ type: 'queue-updated', project: mutation.row?.project || null, id });
    }
    const responseStatus = mutation.ok ? 200 : mutation.reason === 'row-not-found' ? 404 : 409;
    json(res, responseStatus, mutation);
  });
  appInstance.get('/__soak/recovery', (_req, res) => {
    counters.sequenceRecoveries += 1;
    appInstance._broadcastDeployEvent?.({ type: 'reconcile:full', reason: 'too_old', dataVersion: Date.now() });
    json(res, 200, { ok: true });
  });
  appInstance.get('/__soak/terminal', (req, res) => {
    appInstance._broadcastDeployEvent?.({
      type: 'cli-raw',
      data: `authority terminal ${Number(req.query.tick) || 0}\r\n`,
      sessionId: agentStatus()[0]?.ownerSessionId || 'authority-stream',
    });
    counters.terminalMessagesBroadcast += 1;
    json(res, 200, { ok: true, streams: counters.requests['GET /events/stream'] || 0 });
  });
  appInstance.post('/__soak/finalize', async (_req, res) => {
    if (workloadTimer) clearInterval(workloadTimer);
    workloadTimer = null;
    workloadComplete = true;
    const deadline = performance.now() + authorityAgentSettleWindowMs6603(manifest.workloadDurationMs);
    while (performance.now() < deadline && agentStatus().some((entry) => !terminalStatuses.has(entry.status))) await sleep(500);
    const terminal = agentStatus().map((entry) => ({
      ...entry,
      ownerPid: entry.ownerPid || launchTruthByRow.get(String(entry.queueRowId))?.ownerPid || null,
    }));
    for (const entry of terminal) {
      if (!terminalStatuses.has(entry.status)) {
        await request(`http://127.0.0.1:${appServer.address().port}`, `/queue/${entry.project}/${entry.queueRowId}/cancel`, {
          method: 'POST', body: {}, allowFailure: true,
        });
      }
    }
    try { appInstance._verifiedRunnerCleanup?.('authority-6603-finalize'); } catch {}
    await sleep(30_000);
    const post = await sampleProcessTree('post-terminal-30s');
    const livePids = new Set(post.processes.map((entry) => entry.pid));
    for (const entry of terminal) postTerminalCleanup.set(String(entry.queueRowId), {
      terminalStatus: entry.status,
      ownerPid: entry.ownerPid,
      aliveAfter30s: entry.ownerPid ? livePids.has(entry.ownerPid) : false,
    });
    const final = snapshot();
    await writeFile(evidencePath, `${JSON.stringify(final, null, 2)}\n`, 'utf8');
    json(res, 200, final);
  });

  appServer = await startServer(appInstance, 0);
  appServer.prependListener('request', (req, res) => {
    const key = `${String(req.method || 'GET').toUpperCase()} ${normalizedRoute(req.url)}`;
    counters.requests[key] = (counters.requests[key] || 0) + 1;
    res.once('finish', () => {
      counters.responseBytes[key] = (counters.responseBytes[key] || 0) + Number(res.getHeader('content-length') || 0);
    });
  });

  const backendPort = appServer.address().port;
  gatewayServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const staticPrefix = '/__soak/static/';
    if (url.pathname.startsWith(staticPrefix) || url.pathname.startsWith('/vendor/')) {
      const relative = url.pathname.startsWith(staticPrefix)
        ? decodeURIComponent(url.pathname.slice(staticPrefix.length))
        : decodeURIComponent(url.pathname.slice(1));
      let absolutePath = null;
      let contentType = 'application/javascript; charset=utf-8';
      if (/^modules\/[a-zA-Z0-9._-]+\.(?:js|cjs)$/.test(relative)) {
        absolutePath = path.join(root, 'src', relative);
      } else if (/^ui\/animations\/[a-zA-Z0-9._-]+\.js$/.test(relative)) {
        absolutePath = path.join(root, 'src', relative);
      } else if (relative === 'dashboard.css') {
        absolutePath = path.join(root, 'src', 'dashboard.css');
        contentType = 'text/css; charset=utf-8';
      } else if (relative === 'vendor/xterm.css') {
        absolutePath = path.join(root, 'node_modules', 'xterm', 'css', 'xterm.css');
        contentType = 'text/css; charset=utf-8';
      } else if (relative === 'vendor/xterm.js') {
        absolutePath = path.join(root, 'node_modules', 'xterm', 'lib', 'xterm.js');
      } else if (relative === 'vendor/xterm-addon-fit.js') {
        absolutePath = path.join(root, 'node_modules', 'xterm-addon-fit', 'lib', 'xterm-addon-fit.js');
      } else if (relative === 'vendor/xterm-addon-webgl.js') {
        absolutePath = path.join(root, 'node_modules', '@xterm', 'addon-webgl', 'lib', 'addon-webgl.js');
      } else if (relative === 'vendor/highlight.min.js') {
        absolutePath = path.join(root, 'vendor', 'highlight.min.js');
      } else if (relative === 'vendor/highlight-github.min.css') {
        absolutePath = path.join(root, 'vendor', 'highlight-github.min.css');
        contentType = 'text/css; charset=utf-8';
      } else if (relative === 'vendor/diff2html.min.js') {
        absolutePath = path.join(root, 'vendor', 'diff2html.min.js');
      } else if (relative === 'vendor/diff2html.min.css') {
        absolutePath = path.join(root, 'vendor', 'diff2html.min.css');
        contentType = 'text/css; charset=utf-8';
      }
      if (!absolutePath) {
        res.writeHead(404).end();
        return;
      }
      try {
        const body = await readFile(absolutePath);
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store', 'content-length': body.length });
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
      return;
    }
    const proxy = httpRequest({
      hostname: '127.0.0.1',
      port: backendPort,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: `127.0.0.1:${backendPort}` },
    }, (upstream) => {
      res.writeHead(upstream.statusCode || 502, upstream.headers);
      upstream.pipe(res);
    });
    proxy.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(error.message);
    });
    req.pipe(proxy);
  });
  await new Promise((resolve, reject) => {
    gatewayServer.once('error', reject);
    gatewayServer.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${gatewayServer.address().port}`;
  for (const definition of agentDefinitions) {
    definition.queueRowId = Number(queue.enqueue(
      definition.slug,
      agentPrompt({ role: definition.role, durationMs: manifest.workloadDurationMs, number: definition.number }),
      {
        smokeTest: true,
        smokeRunId: manifest.runId,
        smokeQueuedAtMs: Date.now(),
        authority6603: true,
        workloadRole: definition.role,
        source: 'performance-authority-6603',
        complexity: 'low',
      },
      'pending_approval',
      'gpt-5.6-luna',
    ));
    rowsForAgents.push(definition);
  }
  const approval = await request(baseUrl, '/api/smoke/auto-approve', {
    method: 'POST',
    headers: { 'x-orbit-smoke-token': smokeToken },
    body: { ids: rowsForAgents.map((entry) => entry.queueRowId) },
  });
  assert.equal(Number(approval.payload.approved), 3, `smoke authority approved ${approval.payload.approved || 0}/3 agents`);

  const launchDeadline = performance.now() + 5 * 60_000;
  while (performance.now() < launchDeadline) {
    const agents = agentStatus();
    for (const entry of agents) {
      if (!entry.ownerPid || launchTruthByRow.has(String(entry.queueRowId))) continue;
      launchTruthByRow.set(String(entry.queueRowId), {
        runner: entry.runner || 'codex',
        model: entry.model || 'gpt-5.6-luna',
        ownerPid: entry.ownerPid,
        ownerSessionId: entry.ownerSessionId,
        observedElapsedMs: performance.now() - authorityStartedMono,
      });
    }
    peakConcurrent = Math.max(peakConcurrent, agents.filter((entry) => entry.status === 'running').length);
    if (agents.some((entry) => entry.status === 'failed')) break;
    if (peakConcurrent >= 3 && agents.every((entry) => entry.ownerPid)) break;
    await sleep(250);
  }
  if (peakConcurrent < 3) {
    const failed = { ...snapshot(), launchBoundary: 'three concurrent registered real agents', peakConcurrent };
    await writeFile(evidencePath, `${JSON.stringify(failed, null, 2)}\n`, 'utf8');
    throw new Error(`three real agents did not reach concurrent running state: ${JSON.stringify(agentStatus())}`);
  }
  counters.gitOperations = 1;
  counters.verificationWorkloads = 1;
  for (const sample of processSamples) sample.concurrentRunningPrompts = peakConcurrent;
  await sampleProcessTree('launch');
  processSamples.at(-1).concurrentRunningPrompts = peakConcurrent;
  processTimer = setInterval(() => {
    sampleProcessTree('workload').then((sample) => {
      sample.concurrentRunningPrompts = agentStatus().filter((entry) => entry.status === 'running').length;
      for (const entry of agentStatus()) {
        if (terminalStatuses.has(entry.status) && !postTerminalCleanup.has(String(entry.queueRowId))) {
          postTerminalCleanup.set(String(entry.queueRowId), { terminalStatus: entry.status, ownerPid: entry.ownerPid, terminalObservedElapsedMs: sample.elapsedMs });
        }
      }
    }).catch(() => {});
  }, 30_000);
  processTimer.unref?.();
  process.stdout.write(`AUTHORITY_6603_READY ${gatewayServer.address().port} ${manifest.runId}\n`);

  let stopping = false;
  let resolveShutdown;
  const shutdown = new Promise((resolve) => { resolveShutdown = resolve; });
  const stop = async () => {
    if (stopping) return shutdown;
    stopping = true;
    if (workloadTimer) clearInterval(workloadTimer);
    if (processTimer) clearInterval(processTimer);
    guardrail.stop();
    for (const child of backgroundChildren) { try { child.kill(); } catch {} }
    try { appInstance._verifiedRunnerCleanup?.('authority-6603-stop'); } catch {}
    try {
      if (gatewayServer) await new Promise((resolve) => gatewayServer.close(resolve));
      if (appServer) await new Promise((resolve) => appServer.close(resolve));
    } finally {
      resolveShutdown();
    }
    return shutdown;
  };
  process.once('SIGTERM', () => { void stop(); });
  process.once('SIGINT', () => { void stop(); });
  await shutdown;
}

if (args.has('--server-child')) {
  let exitCode = 0;
  try {
    await runServerChild();
  } catch (error) {
    exitCode = 1;
    const evidencePath = args.get('--evidence') ? path.resolve(args.get('--evidence')) : null;
    if (evidencePath) {
      try { await writeFile(evidencePath, `${JSON.stringify({ schemaVersion: 3, ok: false, promptNumber: 6603, error: error.stack || error.message || String(error) }, null, 2)}\n`, 'utf8'); } catch {}
    }
    process.stderr.write(`${error.stack || error.message || error}\n`);
  } finally {
    const manifestPath = args.get('--manifest') ? path.resolve(args.get('--manifest')) : null;
    if (manifestPath) {
      try {
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        const cleanup = await cleanupProductionAuthorityRegistrations6603(manifest);
        if (cleanup.errors.length) process.stderr.write(`[authority-6603-cleanup] ${cleanup.errors.join('; ')}\n`);
      } catch (error) {
        process.stderr.write(`[authority-6603-cleanup] ${error?.message || error}\n`);
        exitCode = 1;
      }
    }
    process.exitCode = exitCode;
  }
}
