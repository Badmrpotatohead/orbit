import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const testRoot = join(tmpdir(), `orbit-prompt-authority-6138-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeFileSync(join(testRoot, 'config.json'), JSON.stringify({
  projectsRoot: testRoot,
  projects: { orbit: { path: testRoot } },
}));
process.env.ORBIT_CONFIG_DIR = testRoot;

const queue = await import('../src/queue.js');
const { getDatabase } = await import('../src/db-driver.js');
const {
  PromptNumberAuthorityUnavailableError,
  ensurePromptNumberBlockLeaseSchema,
  exportPromptNumberBlockLedgerWithDb,
  importPromptNumberBlockLedgerWithDb,
  issuePromptNumberBlockLeaseWithDb,
  reservePromptNumberFromBlockWithDb,
} = await import('../src/prompt-number-block-leases.js');
const {
  promptNumberAuthorityHandoffPreflight,
  promptNumberPrimaryBootstrapCandidate,
} = await import('../src/prompt-number-primary-bootstrap.js');

const OLD_AUTHORITY = '11111111-1111-4111-8111-111111111111';
const NEW_AUTHORITY = '22222222-2222-4222-8222-222222222222';
const OFFLINE_NODE = '33333333-3333-4333-8333-333333333333';

await queue.initQueue();

test.after(() => {
  try { queue.getDb().close(); } catch { /* already closed */ }
  rmSync(testRoot, { recursive: true, force: true });
});

function database() {
  const db = getDatabase(':memory:');
  ensurePromptNumberBlockLeaseSchema(db);
  return db;
}

test('no authority rejects queueing with the actionable authority cause', () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: NEW_AUTHORITY,
    authorityNodeId: null,
    authorityReady: false,
  });
  assert.throws(
    () => queue.assignAndEnqueue('orbit', '[Orbit] Prompt #NEXT — authority missing'),
    error => error instanceof PromptNumberAuthorityUnavailableError
      && error.code === 'PROMPT_NUMBER_AUTHORITY_UNAVAILABLE'
      && /Open Settings → Account and choose which computer assigns task numbers\./.test(error.message)
      && !/block exhausted/i.test(error.message),
  );
});

test('the sole fresh-install node is the only eligible automatic primary and queues immediately', async () => {
  assert.equal(promptNumberPrimaryBootstrapCandidate([
    { node_id: NEW_AUTHORITY, is_primary: false },
  ], NEW_AUTHORITY), NEW_AUTHORITY);
  assert.equal(promptNumberPrimaryBootstrapCandidate([
    { node_id: OLD_AUTHORITY, is_primary: false },
    { node_id: NEW_AUTHORITY, is_primary: false },
  ], NEW_AUTHORITY), null);
  assert.equal(promptNumberPrimaryBootstrapCandidate([
    { node_id: NEW_AUTHORITY, is_primary: true },
  ], NEW_AUTHORITY), null);

  queue.configurePromptNumberBlockLeases({
    localNodeId: NEW_AUTHORITY,
    authorityNodeId: NEW_AUTHORITY,
    authorityReady: true,
  });
  const promptNumberAssignment = await queue.waitForPromptNumberBlockForAllocation('orbit');
  const queued = queue.assignAndEnqueue(
    'orbit',
    '[Orbit] Prompt #NEXT — fresh primary',
    null,
    'pending',
    null,
    { promptNumberAssignment },
  );
  assert.equal(queue.getDb().prepare('SELECT prompt_number FROM prompts WHERE id = ?').get(queued.id).prompt_number, '1');
});

test('two-authority handoff imports every issued range before the new authority issues', () => {
  const oldDb = database();
  const newDb = database();
  try {
    const authorityLease = issuePromptNumberBlockLeaseWithDb(oldDb, {
      project: 'orbit', nodeId: OLD_AUTHORITY, authorityNodeId: OLD_AUTHORITY,
      minStart: 6200, blockSize: 512, requestKey: 'old-self',
    });
    const offlineLease = issuePromptNumberBlockLeaseWithDb(oldDb, {
      project: 'orbit', nodeId: OFFLINE_NODE, authorityNodeId: OLD_AUTHORITY,
      minStart: 6200, blockSize: 512, requestKey: 'offline-node',
    });
    for (let index = 0; index < 11; index += 1) {
      reservePromptNumberFromBlockWithDb(oldDb, { project: 'orbit', nodeId: OLD_AUTHORITY });
    }

    const ledger = exportPromptNumberBlockLedgerWithDb(oldDb, { authorityNodeId: OLD_AUTHORITY });
    const imported = importPromptNumberBlockLedgerWithDb(newDb, ledger, {
      expectedAuthorityNodeId: OLD_AUTHORITY,
    });
    const newLease = issuePromptNumberBlockLeaseWithDb(newDb, {
      project: 'orbit', nodeId: NEW_AUTHORITY, authorityNodeId: NEW_AUTHORITY,
      minStart: 6211, blockSize: 512, requestKey: 'new-self',
    });

    assert.equal(imported.importedLeases, 2);
    assert.deepEqual([authorityLease.startNumber, authorityLease.endNumber], [6200, 6711]);
    assert.deepEqual([offlineLease.startNumber, offlineLease.endNumber], [6712, 7223]);
    assert.deepEqual([newLease.startNumber, newLease.endNumber], [7224, 7735]);
    assert.ok(newLease.startNumber > authorityLease.endNumber);
    assert.ok(newLease.startNumber > offlineLease.endNumber);
  } finally {
    oldDb.close();
    newDb.close();
  }
});

test('handoff stays closed while the prior authority ledger is unavailable', async () => {
  const accountNodes = [
    { node_id: OLD_AUTHORITY, is_primary: true },
    { node_id: NEW_AUTHORITY, is_primary: false },
  ];
  assert.match(
    promptNumberAuthorityHandoffPreflight(accountNodes, [
      { node_id: OLD_AUTHORITY, online: false, capabilities: ['prompt-number-authority-ledger-v1'] },
      { node_id: NEW_AUTHORITY, online: true, capabilities: ['prompt-number-authority-ledger-v1'] },
    ], NEW_AUTHORITY).error,
    /Open Orbit on the computer that last assigned task numbers/i,
  );
  assert.equal(promptNumberAuthorityHandoffPreflight(accountNodes, [
    { node_id: OLD_AUTHORITY, online: true, capabilities: ['prompt-number-authority-ledger-v1'] },
    { node_id: NEW_AUTHORITY, online: true, capabilities: ['prompt-number-authority-ledger-v1'] },
  ], NEW_AUTHORITY).ok, true);

  queue.configurePromptNumberBlockLeases({
    localNodeId: NEW_AUTHORITY,
    authorityNodeId: NEW_AUTHORITY,
    authorityReady: false,
    authorityError: 'Numbering-authority handoff refused: the prior authority is offline, so its issued-block ledger cannot be verified.',
  });
  await assert.rejects(
    queue.issuePromptNumberAssignment({
      project: 'orbit', sourceNodeId: NEW_AUTHORITY, authorityNodeId: NEW_AUTHORITY,
      requesterFloor: 1,
    }),
    error => error.code === 'PROMPT_NUMBER_AUTHORITY_UNAVAILABLE'
      && /handoff refused.*prior authority is offline/i.test(error.message),
  );
});

test('ledger import does not mutate existing prompt numbers', () => {
  const oldDb = database();
  const newDb = database();
  try {
    issuePromptNumberBlockLeaseWithDb(oldDb, {
      project: 'orbit', nodeId: OLD_AUTHORITY, authorityNodeId: OLD_AUTHORITY,
      minStart: 8000, blockSize: 8, requestKey: 'history-safety',
    });
    newDb.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT)');
    newDb.prepare('INSERT INTO prompts (project, prompt_number) VALUES (?, ?)').run('orbit', '6138');
    importPromptNumberBlockLedgerWithDb(
      newDb,
      exportPromptNumberBlockLedgerWithDb(oldDb, { authorityNodeId: OLD_AUTHORITY }),
      { expectedAuthorityNodeId: OLD_AUTHORITY },
    );
    assert.deepEqual(newDb.prepare('SELECT project, prompt_number FROM prompts').all(), [
      { project: 'orbit', prompt_number: '6138' },
    ]);
  } finally {
    oldDb.close();
    newDb.close();
  }
});

test('startup and relay sources expose authority errors and authenticated ledger transfer', async () => {
  const { readFile } = await import('node:fs/promises');
  const [serverSource, relaySource, electronSource] = await Promise.all([
    readFile(new URL('../src/server.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/relay-client.js', import.meta.url), 'utf8'),
    readFile(new URL('../electron/main.js', import.meta.url), 'utf8'),
  ]);
  assert.match(serverSource, /Open Settings → Account and choose which computer assigns task numbers\./);
  assert.match(serverSource, /\[prompt-number-live\] \$\{diagnostic\}/);
  assert.match(relaySource, /case 'prompt-number:ledger:request'/);
  assert.match(relaySource, /case 'prompt-number:ledger:response'/);
  assert.match(relaySource, /msg\.relayAuthenticated === false/);
  assert.match(electronSource, /promptNumberPrimaryBootstrapCandidate/);
  assert.match(electronSource, /accounts\/primary-node/);
});

test('anonymous reservations follow a signed-in computer to another computer without reissuing a number', async () => {
  const { getOrCreateInstallId } = await import('../src/install-count.js');
  const { assignPromptNumberWithDb, ensurePromptNumberAssignmentSchema } = await import('../src/prompt-number-block-leases.js');
  const installPath = join(testRoot, 'install-count-id');
  const installId = getOrCreateInstallId(installPath);
  assert.equal(getOrCreateInstallId(installPath), installId);
  queue.configurePromptNumberAssignments({ localNodeId: installId, authorityNodeId: installId });
  const assignment = await queue.waitForPromptNumberBlockForAllocation('orbit');
  const row = queue.assignAndEnqueue('orbit', '[Orbit] Prompt #NEXT — anonymous task', null, 'pending_approval', null, { promptNumberAssignment: assignment });
  queue.adoptInstallPromptNumbers(installId, OLD_AUTHORITY);
  const ledger = queue.exportInstallPromptNumbers(installId, OLD_AUTHORITY);
  assert.deepEqual(ledger.assignments.map(item => item.queue_row_id), [row.id]);
  const db = database();
  try {
    ensurePromptNumberAssignmentSchema(db);
    const relay = await import('../src/relay-client.js');
    const { PROMPT_NUMBER_AUTHORITY_LEDGER_CAPABILITY } = await import('../src/prompt-number-block-leases.js');
    const nodes = [{ node_id: NEW_AUTHORITY, is_primary: true, online: true, capabilities: [PROMPT_NUMBER_AUTHORITY_LEDGER_CAPABILITY] }];
    const handoff = () => relay.requestPromptNumberAuthorityLedger({ authorityNodeId: NEW_AUTHORITY, nodeId: OLD_AUTHORITY, installId });
    try {
      // An older peer answers a pull request but never acknowledges an import.
      relay.__setPromptNumberBlockRelayTestHooks({ nodes, send(msg) {
        relay.__handlePromptNumberBlockMessageForTests({ type: 'prompt-number:ledger:response', sourceNodeId: NEW_AUTHORITY, requestId: msg.requestId, ledger });
      } });
      await assert.rejects(handoff(), /Update Orbit/);
      relay.__setPromptNumberBlockRelayTestHooks({ nodes, send(msg) {
        assert.equal(msg.type, 'prompt-number:ledger:request');
        const imported = queue.importInstallPromptNumbers(msg.installLedger, OLD_AUTHORITY, NEW_AUTHORITY, db);
        relay.__handlePromptNumberBlockMessageForTests({ type: 'prompt-number:ledger:response', sourceNodeId: NEW_AUTHORITY, requestId: msg.requestId, imported });
      } });
      assert.equal((await handoff()).importedAssignments, 1);
    } finally {
      relay.__setPromptNumberBlockRelayTestHooks(null);
    }
    assert.equal(queue.importInstallPromptNumbers(ledger, OLD_AUTHORITY, NEW_AUTHORITY, db).importedAssignments, 0);
    const next = assignPromptNumberWithDb(db, { project: 'orbit', authorityNodeId: NEW_AUTHORITY, sourceNodeId: OLD_AUTHORITY, requestKey: 'after-login', minimumNumber: 1 });
    assert.ok(next.number > assignment.number);
    assert.equal(db.prepare('SELECT queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?').get(assignment.assignmentId).queue_row_id, row.id);
  } finally {
    db.close();
  }
});
