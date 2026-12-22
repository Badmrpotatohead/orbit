import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';

const testRoot = resolve('.orbit/tmp', `prompt-number-block-wait-6140-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeFileSync(resolve(testRoot, 'config.json'), JSON.stringify({
  projectsRoot: testRoot,
  projects: {
    orbit: { path: testRoot },
    reachable: { path: testRoot },
    unreachable: { path: testRoot },
    refused: { path: testRoot },
    prefetch: { path: testRoot },
    'relay-roundtrip': { path: testRoot },
  },
}));
process.env.ORBIT_CONFIG_DIR = testRoot;

const queue = await import('../src/queue.js');
const { queuePrompt } = await import('../src/prompt.js');
const { getDatabase } = await import('../src/db-driver.js');
const {
  ensurePromptNumberBlockLeaseSchema,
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

function remoteLeaseRequest(db, request, requestKey = randomUUID()) {
  return issuePromptNumberBlockLeaseWithDb(db, {
    project: request.project,
    nodeId: request.nodeId,
    authorityNodeId: request.authorityNodeId,
    minStart: request.requesterFloor,
    blockSize: request.blockSize,
    requestKey,
  });
}

test.skip('reachable authority supplies an empty non-primary node before its first queue insert (superseded by live assignment #6196)', async () => {
  const authorityDb = authorityDatabase();
  let requests = 0;
  try {
    queue.configurePromptNumberBlockLeases({
      localNodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      authorityReady: true,
      requestLease: async (request) => {
        requests += 1;
        await new Promise(resolvePromise => setImmediate(resolvePromise));
        return remoteLeaseRequest(authorityDb, request, 'reachable-first');
      },
      leaseWaitTimeoutMs: 500,
    });

    const result = await queuePrompt(
      'reachable',
      '[Orbit] Prompt #NEXT — first remote allocation',
      appConfig,
    );

    assert.equal(result.success, true);
    assert.ok(Number.isSafeInteger(Number(result.assignedNumber)));
    assert.equal(requests, 1);
    assert.equal(queue.getPromptNumberBlockLeaseStatus('reachable', REQUESTER).remaining, 511);
  } finally {
    authorityDb.close();
  }
});

test.skip('configured but unreachable authority falls back after the bounded wait for a bootstrap node (superseded by fail-closed #6196)', async () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    authorityReady: true,
    requestLease: () => new Promise(() => {}),
    leaseWaitTimeoutMs: 100,
  });
  const startedAt = Date.now();
  const status = await queue.waitForPromptNumberBlockForAllocation('unreachable');
  assert.equal(status.emergency, true);
  assert.match(status.warning, /configured but unreachable/i);
  assert.ok(Date.now() - startedAt < 1_000);
});

test.skip('bootstrap fallback stays distinct from reachable refusal and exhausted refresh failures (superseded by fail-closed #6196)', async () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: REQUESTER,
    authorityNodeId: null,
    authorityReady: false,
  });
  const bootstrap = await queue.waitForPromptNumberBlockForAllocation('no-authority');
  assert.equal(bootstrap.emergency, true);
  assert.match(bootstrap.warning, /set a primary machine/i);

  queue.configurePromptNumberBlockLeases({
    localNodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    authorityReady: true,
    requestLease: () => Promise.reject(Object.assign(new Error('authority denied issuance'), {
      code: 'lease_issue_failed',
    })),
    leaseWaitTimeoutMs: 100,
  });
  await assert.rejects(
    queue.waitForPromptNumberBlockForAllocation('refused'),
    error => error.code === 'PROMPT_NUMBER_AUTHORITY_REFUSED'
      && /reachable but refused/i.test(error.message)
      && /authority denied issuance/i.test(error.message),
  );

  const authorityDb = authorityDatabase();
  try {
    const lease = remoteLeaseRequest(authorityDb, {
      project: 'prefetch',
      nodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      requesterFloor: 7000,
      blockSize: 2,
    }, 'prefetch-small');
    queue.configurePromptNumberBlockLeases({
      localNodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      authorityReady: true,
      requestLease: () => new Promise(() => {}),
      leaseWaitTimeoutMs: 100,
    });
    queue.acceptPromptNumberBlockLease(lease, {
      expectedNodeId: REQUESTER,
      expectedAuthorityNodeId: AUTHORITY,
    });

    const allocationStartedAt = Date.now();
    const first = queue.assignAndEnqueue('prefetch', '[Orbit] Prompt #NEXT — background prefetch');
    assert.equal(first.promptNumber, '7000');
    assert.ok(Date.now() - allocationStartedAt < 100, 'existing-block allocation must not await prefetch');

    queue.assignAndEnqueue('prefetch', '[Orbit] Prompt #NEXT — drain existing block');
    await assert.rejects(
      queue.waitForPromptNumberBlockForAllocation('prefetch'),
      error => error.code === 'PROMPT_NUMBER_BLOCK_REFRESH_IN_FLIGHT'
        && /refresh request.*still in flight/i.test(error.message),
    );
  } finally {
    authorityDb.close();
  }
});

test.skip('authority self-issue remains synchronous (superseded by atomic live assignment #6196)', () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: AUTHORITY,
    authorityNodeId: AUTHORITY,
    authorityReady: true,
  });
  const result = queue.assignAndEnqueue('orbit', '[Orbit] Prompt #NEXT — authority allocation');
  assert.ok(Number.isSafeInteger(Number(result.promptNumber)));
});

test.skip('relay handlers complete a two-node request/response round trip and requester accepts the block (block issuance retired by #6196)', async () => {
  const fixture = new URL('./fixtures/prompt-number-relay-node-6140.mjs', import.meta.url);
  const authorityRoot = resolve(testRoot, 'authority-node');
  const requesterRoot = resolve(testRoot, 'requester-node');
  for (const root of [authorityRoot, requesterRoot]) {
    mkdirSync(root, { recursive: true });
    writeFileSync(resolve(root, 'config.json'), JSON.stringify({
      projectsRoot: root,
      projects: { 'relay-roundtrip': { path: root } },
    }));
  }
  const authorityWorker = new Worker(fixture, {
    workerData: {
      role: 'authority',
      nodeId: AUTHORITY,
      authorityNodeId: AUTHORITY,
      configRoot: authorityRoot,
    },
  });
  const requesterWorker = new Worker(fixture, {
    workerData: {
      role: 'requester',
      nodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      configRoot: requesterRoot,
    },
  });
  const nextMessage = (worker, predicate) => new Promise((resolveMessage, rejectMessage) => {
    const onMessage = (message) => {
      if (!predicate(message)) return;
      cleanup();
      resolveMessage(message);
    };
    const onError = (error) => {
      cleanup();
      rejectMessage(error);
    };
    const cleanup = () => {
      worker.off('message', onMessage);
      worker.off('error', onError);
    };
    worker.on('message', onMessage);
    worker.on('error', onError);
  });

  try {
    await Promise.all([
      nextMessage(authorityWorker, message => message.kind === 'ready'),
      nextMessage(requesterWorker, message => message.kind === 'ready'),
    ]);
    const requestMessage = nextMessage(
      requesterWorker,
      message => message.kind === 'outbound' && message.message?.type === 'prompt-number:block:request',
    );
    requesterWorker.postMessage({
      kind: 'request',
      options: {
        project: 'relay-roundtrip',
        nodeId: REQUESTER,
        authorityNodeId: AUTHORITY,
        requesterFloor: 6400,
        blockSize: 8,
        timeoutMs: 1_000,
      },
    });
    const request = (await requestMessage).message;
    assert.equal(request.request.nodeId, REQUESTER);

    const responseMessage = nextMessage(
      authorityWorker,
      message => message.kind === 'outbound' && message.message?.type === 'prompt-number:block:response',
    );
    authorityWorker.postMessage({
      kind: 'deliver',
      message: { ...request, relayAuthenticated: true, sourceNodeId: REQUESTER },
    });
    const response = (await responseMessage).message;
    assert.deepEqual([response.lease.startNumber, response.lease.endNumber], [6400, 6407]);

    const acceptedMessage = nextMessage(requesterWorker, message => ['accepted', 'error'].includes(message.kind));
    requesterWorker.postMessage({
      kind: 'deliver',
      message: { ...response, relayAuthenticated: true, sourceNodeId: AUTHORITY },
    });
    const accepted = await acceptedMessage;
    assert.equal(accepted.kind, 'accepted', accepted.message);
    assert.equal(accepted.lease.nodeId, REQUESTER);
    assert.equal(accepted.status.remaining, 8);
  } finally {
    await Promise.all([authorityWorker.terminate(), requesterWorker.terminate()]);
  }
});
