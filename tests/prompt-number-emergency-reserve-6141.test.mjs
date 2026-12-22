import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const testRoot = resolve('.orbit/tmp', `prompt-number-emergency-reserve-6141-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
const projects = Object.fromEntries([
  'bootstrap',
  'reconnect',
  'low-warning',
  'healthy',
].map(project => [project, { path: testRoot }]));
writeFileSync(resolve(testRoot, 'config.json'), JSON.stringify({ projectsRoot: testRoot, projects }));
process.env.ORBIT_CONFIG_DIR = testRoot;

const queue = await import('../src/queue.js');
const { queuePrompt } = await import('../src/prompt.js');
const { getDatabase } = await import('../src/db-driver.js');
const {
  PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD,
  PROMPT_NUMBER_EMERGENCY_BASE,
  PromptNumberDuplicateAlarmError,
  PromptNumberReservedSpaceError,
  derivePromptNumberEmergencyReserve,
  ensurePromptNumberBlockLeaseSchema,
  ensurePromptNumberEmergencyReserveWithDb,
  isEmergencyPromptNumber,
  issuePromptNumberBlockLeaseWithDb,
} = await import('../src/prompt-number-block-leases.js');

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const appConfig = JSON.parse(await import('node:fs/promises').then(({ readFile }) => readFile(
  resolve(testRoot, 'config.json'),
  'utf8',
)));

await queue.initQueue();

test.after(() => {
  try { queue.getDb().close(); } catch { /* already closed */ }
  rmSync(testRoot, { recursive: true, force: true });
});

function authorityDatabase() {
  const db = getDatabase(':memory:');
  ensurePromptNumberBlockLeaseSchema(db);
  return db;
}

function issueRemoteLease(db, request, requestKey, blockSize = 512) {
  return issuePromptNumberBlockLeaseWithDb(db, {
    project: request.project,
    nodeId: request.nodeId,
    authorityNodeId: request.authorityNodeId,
    minStart: request.requesterFloor,
    blockSize,
    requestKey,
  });
}

test.skip('a bootstrap node queues from its derived reserve when the authority is unreachable (superseded by explicit provisional override #6196)', async () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    authorityReady: true,
    requestLease: () => Promise.reject(Object.assign(new Error('relay offline'), { code: 'node_offline' })),
    leaseWaitTimeoutMs: 100,
  });

  const result = await queuePrompt(
    'bootstrap',
    '[Orbit] Prompt #NEXT — bootstrap while partitioned',
    appConfig,
  );
  assert.equal(result.success, true);
  assert.equal(result.numberAllocationEmergency, true);
  assert.equal(result.numberReconciliationRequired, false);
  assert.ok(isEmergencyPromptNumber(result.assignedNumber));
  assert.match(result.numberAllocationWarning, /emergency numbering active/i);
  assert.match(result.content, /numbering: emergency-reserve/i);

  const row = queue.getDb().prepare('SELECT metadata, content FROM prompts WHERE id = ?').get(result.id);
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.promptNumberAllocation, 'emergency-reserve');
  assert.equal(metadata.promptNumberEmergency, true);
  assert.equal(metadata.promptNumberReconciliationRequired, false);
  assert.match(row.content, /duplicate observations are alarms/i);
});

test('many stable node identities derive distinct emergency ranges in the reserved namespace', () => {
  const starts = new Set();
  for (let index = 0; index < 50_000; index += 1) {
    const nodeId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    const reserve = derivePromptNumberEmergencyReserve(nodeId);
    assert.ok(reserve.startNumber >= PROMPT_NUMBER_EMERGENCY_BASE);
    assert.ok(reserve.endNumber <= Number.MAX_SAFE_INTEGER);
    assert.equal(starts.has(reserve.startNumber), false, `derived reserve collision at synthetic node ${index}`);
    starts.add(reserve.startNumber);
  }
  assert.equal(starts.size, 50_000);
});

test('the normal authority refuses every block that reaches the emergency namespace', () => {
  const db = authorityDatabase();
  try {
    assert.throws(
      () => issuePromptNumberBlockLeaseWithDb(db, {
        project: 'orbit',
        nodeId: REQUESTER,
        authorityNodeId: AUTHORITY,
        minStart: PROMPT_NUMBER_EMERGENCY_BASE,
        requestKey: 'reserved-request-floor',
      }),
      error => error instanceof PromptNumberReservedSpaceError
        && error.code === 'PROMPT_NUMBER_RESERVED_SPACE_OVERLAP',
    );
    assert.throws(
      () => issuePromptNumberBlockLeaseWithDb(db, {
        project: 'crosses-boundary',
        nodeId: REQUESTER,
        authorityNodeId: AUTHORITY,
        minStart: PROMPT_NUMBER_EMERGENCY_BASE - 100,
        blockSize: 512,
        requestKey: 'cross-reserved-boundary',
      }),
      error => error.code === 'PROMPT_NUMBER_RESERVED_SPACE_OVERLAP',
    );
    db.prepare(`
      INSERT INTO prompt_number_block_authority (project, next_block_start, updated_at)
      VALUES (?, ?, ?)
    `).run('state-overlap', PROMPT_NUMBER_EMERGENCY_BASE, new Date().toISOString());
    assert.throws(
      () => issuePromptNumberBlockLeaseWithDb(db, {
        project: 'state-overlap',
        nodeId: REQUESTER,
        authorityNodeId: AUTHORITY,
        minStart: 1,
        requestKey: 'reserved-ledger-floor',
      }),
      error => error.code === 'PROMPT_NUMBER_RESERVED_SPACE_OVERLAP',
    );
  } finally {
    db.close();
  }
});

test.skip('reconnect resumes normal leases without reconciling or advancing from the emergency number (superseded by provisional reconciliation #6196)', async () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    authorityReady: true,
    requestLease: () => Promise.reject(Object.assign(new Error('partitioned'), { code: 'transport_offline' })),
    leaseWaitTimeoutMs: 100,
  });
  const emergency = await queuePrompt(
    'reconnect',
    '[Orbit] Prompt #NEXT — emergency before reconnect',
    appConfig,
  );
  assert.equal(emergency.numberAllocationEmergency, true);

  const authorityDb = authorityDatabase();
  try {
    queue.configurePromptNumberBlockLeases({
      localNodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      authorityReady: true,
      requestLease: request => Promise.resolve(issueRemoteLease(authorityDb, request, 'reconnected-normal')),
      leaseWaitTimeoutMs: 500,
    });
    const reconnectedStatus = await queue.waitForPromptNumberBlockForAllocation('reconnect');
    assert.equal(reconnectedStatus.emergency, undefined);
    assert.equal(reconnectedStatus.remaining, 512);
    const normal = await queuePrompt(
      'reconnect',
      '[Orbit] Prompt #NEXT — normal after reconnect',
      appConfig,
    );
    assert.equal(normal.success, true);
    assert.equal(normal.numberAllocationEmergency, false);
    assert.equal(isEmergencyPromptNumber(normal.assignedNumber), false);
    assert.ok(Number(normal.assignedNumber) < PROMPT_NUMBER_EMERGENCY_BASE);
    assert.doesNotMatch(normal.content, /numbering: emergency-reserve/i);
    assert.equal(queue.getPromptNumberBlockLeaseStatus('reconnect', REQUESTER).remaining, 511);
  } finally {
    authorityDb.close();
  }
});

test('a forced duplicate derived reserve raises an alarm instead of merging', () => {
  const db = authorityDatabase();
  try {
    const reserve = derivePromptNumberEmergencyReserve(REQUESTER);
    db.prepare(`
      INSERT INTO prompt_number_emergency_reserves
        (project, node_id, start_number, end_number, next_number, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'collision',
      'cloned-or-colliding-node',
      reserve.startNumber,
      reserve.endNumber,
      reserve.startNumber,
      new Date().toISOString(),
    );
    assert.throws(
      () => ensurePromptNumberEmergencyReserveWithDb(db, { project: 'collision', nodeId: REQUESTER }),
      error => error instanceof PromptNumberDuplicateAlarmError
        && error.code === 'PROMPT_NUMBER_DUPLICATE_ALARM'
        && /not merged, reused, or reconciled/i.test(error.message),
    );
  } finally {
    db.close();
  }
});

test.skip('a normal block warns while capacity remains, before exhaustion (block allocation retired by #6196)', async () => {
  const authorityDb = authorityDatabase();
  try {
    const lease = issuePromptNumberBlockLeaseWithDb(authorityDb, {
      project: 'low-warning',
      nodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      minStart: 7000,
      blockSize: PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD + 1,
      requestKey: 'low-warning-block',
    });
    queue.configurePromptNumberBlockLeases({
      localNodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      authorityReady: true,
      requestLease: () => Promise.reject(Object.assign(new Error('offline before travel'), { code: 'node_offline' })),
      leaseWaitTimeoutMs: 100,
    });
    queue.acceptPromptNumberBlockLease(lease, {
      expectedNodeId: REQUESTER,
      expectedAuthorityNodeId: AUTHORITY,
    });
    const result = await queuePrompt(
      'low-warning',
      '[Orbit] Prompt #NEXT — warn before exhaustion',
      appConfig,
    );
    assert.equal(result.success, true);
    assert.equal(result.numberAllocationEmergency, false);
    assert.match(result.numberAllocationWarning, /running low/i);
    assert.match(result.numberAllocationWarning, new RegExp(`\\(${PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD} remaining`));
    const metadata = JSON.parse(queue.getDb().prepare('SELECT metadata FROM prompts WHERE id = ?').get(result.id).metadata);
    assert.match(metadata.promptNumberAllocationWarning, /before travel/i);
    assert.equal(queue.getPromptNumberBlockLeaseStatus('low-warning', REQUESTER).remaining, PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD);
  } finally {
    authorityDb.close();
  }
});

test.skip('healthy authority allocation remains normal and unchanged (superseded by live primary assignment #6196)', async () => {
  const authorityDb = authorityDatabase();
  try {
    queue.configurePromptNumberBlockLeases({
      localNodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      authorityReady: true,
      requestLease: request => Promise.resolve(issueRemoteLease(authorityDb, request, 'healthy-normal')),
      leaseWaitTimeoutMs: 500,
    });
    const result = await queuePrompt(
      'healthy',
      '[Orbit] Prompt #NEXT — healthy allocation',
      appConfig,
    );
    assert.equal(result.success, true);
    assert.equal(result.numberAllocationEmergency, false);
    assert.equal(isEmergencyPromptNumber(result.assignedNumber), false);
    const metadata = JSON.parse(queue.getDb().prepare('SELECT metadata FROM prompts WHERE id = ?').get(result.id).metadata);
    assert.equal(metadata.promptNumberAllocation, 'normal-lease');
    assert.equal(metadata.promptNumberEmergency, undefined);
  } finally {
    authorityDb.close();
  }
});

test('desktop and actual mobile PWA queue cards visibly surface emergency numbering and warnings', () => {
  const desktop = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
  for (const source of [desktop, mobile]) {
    assert.match(source, /promptNumberEmergency/);
    assert.match(source, /Emergency #/);
    assert.match(source, /promptNumberAllocationWarning/);
    assert.match(source, /Numbering warning/);
  }
});
