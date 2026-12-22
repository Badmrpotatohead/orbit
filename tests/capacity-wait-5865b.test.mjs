import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  buildExecutionSlotStatus,
  resolveExecutionLimits,
} from '../src/queue-live-slot-accounting.js';

const fixtureRoot = join(tmpdir(), `orbit-capacity-wait-${randomUUID()}`);
const configDir = join(fixtureRoot, '.orbit');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: {
    'capacity-fixture': {
      path: fixtureRoot,
      completion_log: 'COMPLETION_LOG.md',
    },
  },
}));

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { mountQueueRoutes } = await import('../src/routes/queue.js');
globalThis.OrbitPipelineItemContract = null;
await import('../src/modules/pipeline-store.js');
const pipelineStore = globalThis.OrbitPipelineStore;

let approveHandler;
let bypassHandler;
let spawnCalls = 0;
let snapshotCalls = 0;
let currentSnapshot = buildExecutionSlotStatus({
  limits: resolveExecutionLimits({}, { cpuCount: 8 }),
});
let snapshotError = null;
const app = {
  get() {},
  patch() {},
  put() {},
  delete() {},
  post(path, ...callbacks) {
    if (path === '/queue/:project/:id/approve') approveHandler = callbacks.at(-1);
    if (path === '/api/queue/:id/bypass') bypassHandler = callbacks.at(-1);
  },
};
const config = {
  projects: {
    'capacity-fixture': {
      path: fixtureRoot,
      completion_log: 'COMPLETION_LOG.md',
    },
  },
  settings: {},
  modelTiers: {},
};

mountQueueRoutes({
  app,
  config,
  requireLocalhost() {},
  requireLocalhostOrToken() {},
  requireLocalhostOrTokenOrSivantsJwt() {},
  activeCodeProcesses: new Map(),
  _pipelineDismissedIds: new Set(),
  broadcastDeployEvent() {},
  spawnClaudeCode(project, source, id) {
    spawnCalls++;
    if (source === 'queue-bypass') {
      db.prepare("UPDATE prompts SET status = 'running' WHERE id = ?").run(Number(id));
      return { launched: true };
    }
    return { launched: true };
  },
  markDashboardReady() {},
  isPromptShipped() { return false; },
  hasCompletionLogEntry() { return false; },
  parsePromptNumber(content) {
    return String(content || '').match(/#(\d+)/)?.[1] || null;
  },
  shouldEscalateLowPromptReview() { return false; },
  getExecutionSlotStatus() {
    snapshotCalls++;
    if (snapshotError) throw snapshotError;
    return currentSnapshot;
  },
});

function addRow(number, { dependsOn = null, status = 'pending_approval', metadata = {} } = {}) {
  const dependency = dependsOn ? `depends_on: ${dependsOn}\n` : '';
  const id = queue.enqueue(
    'capacity-fixture',
    `[Orbit] PROMPT #${number} — capacity fixture\n${dependency}\nBody`,
    metadata,
    status,
  );
  db.prepare('UPDATE prompts SET prompt_number = ?, authoritative_prompt_number = ?, depends_on = ? WHERE id = ?')
    .run(String(number), String(number), dependsOn, id);
  return id;
}

async function approve(id) {
  let statusCode = 200;
  let body;
  await approveHandler(
    {
      params: { project: 'capacity-fixture', id: String(id) },
      headers: {
        host: 'localhost:4853',
        origin: 'http://localhost:4853',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
      },
      body: {},
    },
    {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    },
  );
  return { statusCode, body };
}

async function bypass(id) {
  let statusCode = 200;
  let body;
  await bypassHandler(
    {
      params: { id: String(id) },
      headers: {
        host: 'localhost:4853',
        origin: 'http://localhost:4853',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
      },
      body: { surface: 'test-fixture' },
    },
    {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    },
  );
  return { statusCode, body };
}

function persisted(id) {
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  return {
    ...row,
    metadata: row?.metadata ? JSON.parse(row.metadata) : {},
  };
}

test('mounting without the live capacity dependency fails closed', () => {
  assert.throws(() => mountQueueRoutes({
    app: { get() {}, post() {}, patch() {}, put() {}, delete() {} },
    config,
  }), /requires getExecutionSlotStatus/);
});

test('project saturation holds an approved row as pending with truthful immutable capacity', async () => {
  currentSnapshot = buildExecutionSlotStatus({
    projectOccupied: 2,
    globalOccupied: 3,
    limits: { project: 2, global: 6 },
  });
  const id = addRow(58651);
  const result = await approve(id);
  const row = persisted(id);

  assert.equal(result.statusCode, 200);
  assert.equal(result.body.waiting, true);
  assert.equal(result.body.capacityBlocked, true);
  assert.equal(result.body.dependencyBlocked, false);
  assert.equal(result.body.waitingReason, 'no_execution_slot');
  assert.deepEqual(result.body.capacity, currentSnapshot);
  assert.equal(row.status, 'pending');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.metadata.prelaunchDeferral.reason, 'no_execution_slot');
  assert.equal(row.metadata.prelaunchDeferral.constraint, 'project');
  assert.deepEqual(row.metadata.prelaunchDeferral.project, currentSnapshot.project);
  assert.deepEqual(row.metadata.prelaunchDeferral.global, currentSnapshot.global);
  assert.equal(row.launch_attempt_id, null);
  assert.equal(row.owner_pid, null);
  assert.equal(row.owner_session_id, null);
  assert.equal(spawnCalls, 0);
  assert.equal(pipelineStore.derivePresentation(row).section, 'launchpad');
});

test('global occupancy remains telemetry and does not hold another project', async () => {
  currentSnapshot = buildExecutionSlotStatus({
    projectOccupied: 1,
    globalOccupied: 4,
    limits: { project: 3, global: 4 },
  });
  const id = addRow(58652);
  const beforeSpawnCalls = spawnCalls;
  const result = await approve(id);
  const row = persisted(id);

  assert.equal(result.statusCode, 200);
  assert.equal(currentSnapshot.constraint, null);
  assert.equal(currentSnapshot.project.available, true);
  assert.equal(currentSnapshot.global.available, true);
  assert.equal(currentSnapshot.global.monitoringOnly, true);
  assert.equal(row.metadata.prelaunchDeferral, undefined);
  assert.equal(spawnCalls, beforeSpawnCalls + 1);
});

test('paused queue bypass launches with project capacity while monitoring-only global occupancy is present', async () => {
  queue.setManualQueuePauseStateWithDb(db, true, { source: '7201-fixture' });
  currentSnapshot = buildExecutionSlotStatus({
    projectOccupied: 1,
    globalOccupied: 1,
    limits: { project: 3, global: null },
    occupants: [{ kind: 'queue run', project: 'capacity-fixture', promptNumber: '7189', pid: 4211, age: 4000 }],
  });
  const id = addRow(72011);
  const result = await bypass(id);

  assert.equal(result.statusCode, 202);
  assert.equal(result.body.launched, true);
  assert.equal(result.body.entry.status, 'running');
  assert.equal(spawnCalls > 0, true);
  queue.setManualQueuePauseStateWithDb(db, false, { source: '7201-fixture-cleanup' });
});

test('paused queue bypass refuses a full project lane with occupants and does not spawn', async () => {
  queue.setManualQueuePauseStateWithDb(db, true, { source: '7201-fixture' });
  currentSnapshot = buildExecutionSlotStatus({
    projectOccupied: 3,
    globalOccupied: 1,
    limits: { project: 3, global: null },
    occupants: [{ kind: 'queue run', project: 'capacity-fixture', promptNumber: '7189', pid: 4211, age: 4000 }],
  });
  const id = addRow(72012);
  const beforeSpawnCalls = spawnCalls;
  const result = await bypass(id);

  assert.equal(result.statusCode, 409);
  assert.equal(result.body.code, 'no_lane_available');
  assert.equal(result.body.constraint, 'project');
  assert.deepEqual(result.body.occupants, [{
    kind: 'queue run', project: 'capacity-fixture', promptNumber: '7189', pid: 4211, age: 4000,
  }]);
  assert.match(result.body.error, /No execution lane for capacity-fixture/);
  assert.equal(spawnCalls, beforeSpawnCalls);
  queue.setManualQueuePauseStateWithDb(db, false, { source: '7201-fixture-cleanup' });
});

test('a satisfied dependency proceeds to the same truthful capacity hold', async () => {
  addRow(58650, { status: 'completed' });
  const beforeCalls = snapshotCalls;
  currentSnapshot = buildExecutionSlotStatus({
    projectOccupied: 2,
    globalOccupied: 2,
    limits: { project: 2, global: 6 },
  });
  const id = addRow(58656, { dependsOn: '58650' });
  const result = await approve(id);
  const row = persisted(id);

  assert.equal(snapshotCalls, beforeCalls + 1);
  assert.equal(result.body.capacityBlocked, true);
  assert.equal(result.body.dependencyBlocked, false);
  assert.equal(result.body.capacity.constraint, 'project');
  assert.equal(row.status, 'pending');
  assert.equal(row.metadata.prelaunchDeferral.reason, 'no_execution_slot');
});

test('unmet dependency wins before capacity and never reads the capacity snapshot', async () => {
  const beforeCalls = snapshotCalls;
  currentSnapshot = buildExecutionSlotStatus({
    projectOccupied: 3,
    globalOccupied: 4,
    limits: { project: 3, global: 4 },
  });
  const id = addRow(58653, { dependsOn: '99999' });
  const result = await approve(id);
  const row = persisted(id);

  assert.equal(snapshotCalls, beforeCalls);
  assert.equal(result.body.dependencyBlocked, true);
  assert.equal(result.body.capacityBlocked, false);
  assert.equal(result.body.waitingReason, 'depends_on');
  assert.equal(row.status, 'waiting');
  assert.equal(row.metadata.prelaunchDeferral.reason, 'depends_on');
});

test('capacity snapshot exceptions fail approval and leave the eligible row byte-for-byte unchanged', async () => {
  const id = addRow(58654, {
    metadata: { unrelated: { keep: true } },
  });
  const before = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const beforeSpawnCalls = spawnCalls;
  snapshotError = new Error('live registry unavailable');
  const result = await approve(id);
  snapshotError = null;
  const after = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);

  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, 'execution_capacity_unavailable');
  assert.deepEqual(after, before);
  assert.equal(spawnCalls, beforeSpawnCalls);
});

test('stale no-slot marker clears only inside a successful atomic claim', () => {
  const id = addRow(58655, {
    status: 'pending',
    metadata: {
      unrelated: { keep: true },
      prelaunchNotes: ['dependency #58654 shipped'],
      prelaunchDeferral: {
        reason: 'no_execution_slot',
        constraint: 'project',
      },
    },
  });

  const observedAvailable = buildExecutionSlotStatus({
    projectOccupied: 0,
    globalOccupied: 0,
    limits: { project: 1, global: 1 },
  });
  assert.equal(observedAvailable.available, true);

  const refused = queue.claimPromptForRunner(id, {
    source: 'capacity-race-test',
    maxParallel: 1,
    maxGlobalParallel: 1,
    capacityAuthority: {
      hasCapacity: () => ({ allowed: false, reason: 'live-project-capacity' }),
    },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'live-project-capacity');
  assert.equal(persisted(id).metadata.prelaunchDeferral.reason, 'no_execution_slot');

  const claimed = queue.claimPromptForRunner(id, {
    source: 'capacity-race-test',
    maxParallel: 1,
    maxGlobalParallel: 1,
    capacityAuthority: {
      hasCapacity: () => ({ allowed: true }),
    },
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.row.id, id);
  assert.equal(claimed.row.status, 'launching');
  assert.equal(claimed.row.metadata.prelaunchDeferral, undefined);
  assert.deepEqual(claimed.row.metadata.unrelated, { keep: true });
  assert.deepEqual(claimed.row.metadata.prelaunchNotes, ['dependency #58654 shipped']);
});

test.after(() => {
  try { db.close(); } catch { /* best-effort */ }
  try { rmSync(fixtureRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});
