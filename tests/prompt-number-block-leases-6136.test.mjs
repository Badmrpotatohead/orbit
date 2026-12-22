import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { getDatabase } from '../src/db-driver.js';
import {
  PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD,
  PromptNumberBlockExhaustedError,
  acceptPromptNumberBlockLeaseWithDb,
  ensurePromptNumberBlockLeaseSchema,
  getPromptNumberBlockLeaseStatusWithDb,
  issuePromptNumberBlockLeaseWithDb,
  reservePromptNumberFromBlockWithDb,
} from '../src/prompt-number-block-leases.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const PC = AUTHORITY;
const MAC = '22222222-2222-4222-8222-222222222222';

function database() {
  const db = getDatabase(':memory:');
  ensurePromptNumberBlockLeaseSchema(db);
  return db;
}

test('two offline nodes allocate concurrently from separate leases without collisions', () => {
  const authorityDb = database();
  const pcDb = database();
  const macDb = database();
  try {
    const pcLease = issuePromptNumberBlockLeaseWithDb(authorityDb, {
      project: 'orbit', nodeId: PC, authorityNodeId: AUTHORITY, minStart: 6200,
      blockSize: 100, requestKey: 'pc-initial',
    });
    const macLease = issuePromptNumberBlockLeaseWithDb(authorityDb, {
      project: 'orbit', nodeId: MAC, authorityNodeId: AUTHORITY, minStart: 6200,
      blockSize: 100, requestKey: 'mac-initial',
    });
    acceptPromptNumberBlockLeaseWithDb(pcDb, pcLease, {
      expectedNodeId: PC, expectedAuthorityNodeId: AUTHORITY, knownHistoryFloor: 0,
    });
    acceptPromptNumberBlockLeaseWithDb(macDb, macLease, {
      expectedNodeId: MAC, expectedAuthorityNodeId: AUTHORITY, knownHistoryFloor: 0,
    });

    // The authority is deliberately not involved after acceptance: these are the
    // exact local/offline allocation calls each node uses while partitioned.
    const pcNumbers = new Set();
    const macNumbers = new Set();
    for (let index = 0; index < 50; index += 1) {
      pcNumbers.add(reservePromptNumberFromBlockWithDb(pcDb, { project: 'orbit', nodeId: PC }).number);
      macNumbers.add(reservePromptNumberFromBlockWithDb(macDb, { project: 'orbit', nodeId: MAC }).number);
    }
    assert.deepEqual([...pcNumbers].slice(0, 3), [6200, 6201, 6202]);
    assert.deepEqual([...macNumbers].slice(0, 3), [6300, 6301, 6302]);
    assert.equal([...pcNumbers].some(number => macNumbers.has(number)), false);
  } finally {
    authorityDb.close();
    pcDb.close();
    macDb.close();
  }
});

test('offline allocation uses the same local reservation function as online allocation', () => {
  const authorityDb = database();
  const nodeDb = database();
  try {
    const lease = issuePromptNumberBlockLeaseWithDb(authorityDb, {
      project: 'orbit', nodeId: MAC, authorityNodeId: AUTHORITY, minStart: 7000,
      blockSize: 4, requestKey: 'offline-existing',
    });
    acceptPromptNumberBlockLeaseWithDb(nodeDb, lease, {
      expectedNodeId: MAC, expectedAuthorityNodeId: AUTHORITY, knownHistoryFloor: 0,
    });
    authorityDb.close();
    assert.equal(reservePromptNumberFromBlockWithDb(nodeDb, { project: 'orbit', nodeId: MAC }).number, 7000);
    assert.equal(reservePromptNumberFromBlockWithDb(nodeDb, { project: 'orbit', nodeId: MAC }).number, 7001);
  } finally {
    if (authorityDb.open) authorityDb.close();
    nodeDb.close();
  }
});

test('exhaustion fails closed and never reuses a number or falls back to a counter', () => {
  const db = database();
  try {
    issuePromptNumberBlockLeaseWithDb(db, {
      project: 'orbit', nodeId: PC, authorityNodeId: AUTHORITY, minStart: 8000,
      blockSize: 2, requestKey: 'tiny-block',
    });
    assert.equal(reservePromptNumberFromBlockWithDb(db, { project: 'orbit', nodeId: PC }).number, 8000);
    assert.equal(reservePromptNumberFromBlockWithDb(db, { project: 'orbit', nodeId: PC }).number, 8001);
    assert.throws(
      () => reservePromptNumberFromBlockWithDb(db, { project: 'orbit', nodeId: PC }),
      error => error instanceof PromptNumberBlockExhaustedError && error.code === 'PROMPT_NUMBER_BLOCK_EXHAUSTED',
    );
    assert.equal(getPromptNumberBlockLeaseStatusWithDb(db, 'orbit', PC).remaining, 0);
  } finally {
    db.close();
  }
});

test('authority request keys are idempotent and issued blocks are never reused', () => {
  const db = database();
  try {
    const first = issuePromptNumberBlockLeaseWithDb(db, {
      project: 'orbit', nodeId: PC, authorityNodeId: AUTHORITY, minStart: 9000,
      blockSize: 10, requestKey: 'same-request',
    });
    const replay = issuePromptNumberBlockLeaseWithDb(db, {
      project: 'orbit', nodeId: PC, authorityNodeId: AUTHORITY, minStart: 1,
      blockSize: 10, requestKey: 'same-request',
    });
    const next = issuePromptNumberBlockLeaseWithDb(db, {
      project: 'orbit', nodeId: MAC, authorityNodeId: AUTHORITY, minStart: 1,
      blockSize: 10, requestKey: 'next-request',
    });
    assert.equal(replay.leaseId, first.leaseId);
    assert.deepEqual([first.startNumber, first.endNumber], [9000, 9009]);
    assert.deepEqual([next.startNumber, next.endNumber], [9010, 9019]);
  } finally {
    db.close();
  }
});

test('allocation requests refresh with 128 numbers still available', () => {
  const db = database();
  try {
    issuePromptNumberBlockLeaseWithDb(db, {
      project: 'orbit', nodeId: PC, authorityNodeId: AUTHORITY, minStart: 10000,
      blockSize: 130, requestKey: 'refresh-threshold',
    });
    const first = reservePromptNumberFromBlockWithDb(db, { project: 'orbit', nodeId: PC });
    const second = reservePromptNumberFromBlockWithDb(db, { project: 'orbit', nodeId: PC });
    assert.equal(first.refreshNeeded, false);
    assert.equal(second.remaining, PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD);
    assert.equal(second.refreshNeeded, true);
  } finally {
    db.close();
  }
});

test('local allocation skips suppression and renumber exclusions inside its block', () => {
  const db = database();
  try {
    issuePromptNumberBlockLeaseWithDb(db, {
      project: 'orbit', nodeId: PC, authorityNodeId: AUTHORITY, minStart: 11000,
      blockSize: 10, requestKey: 'exclusions',
    });
    const excluded = new Set([11000, 11001, 11002, 11003]);
    const result = reservePromptNumberFromBlockWithDb(db, {
      project: 'orbit', nodeId: PC, isUnavailable: number => excluded.has(number),
    });
    assert.equal(result.number, 11004);
    assert.equal(getPromptNumberBlockLeaseStatusWithDb(db, 'orbit', PC).leases[0].nextNumber, 11005);
  } finally {
    db.close();
  }
});

test('production queue allocation uses live assignment and retired dispatch renumbering cannot consume blocks', () => {
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const relaySource = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
  const capabilitySource = readFileSync(new URL('../src/node-capabilities.js', import.meta.url), 'utf8');
  assert.doesNotMatch(queueSource, /function\s+_nextPromptNumberInTransaction\b/);
  assert.doesNotMatch(queueSource, /candidateFactory/);
  assert.doesNotMatch(serverSource, /function\s+reserveNextPromptNumber\b/);
  const assignSource = queueSource.slice(queueSource.indexOf('export function assignAndEnqueue'), queueSource.indexOf('export function enqueueBuild'));
  const renumberSource = queueSource.slice(queueSource.indexOf('export function renumberClaimedPromptInTransaction'), queueSource.indexOf('export function claimPromptForRunner'));
  assert.match(assignSource, /promptNumberAssignment/);
  assert.doesNotMatch(assignSource, /reservePromptNumberFromBlockWithDb/);
  assert.doesNotMatch(renumberSource, /reservePromptNumberFromBlockWithDb/);
  assert.match(relaySource, /case 'prompt-number:assignment:request'/);
  assert.match(relaySource, /case 'prompt-number:assignment:response'/);
  assert.match(capabilitySource, /PROMPT_NUMBER_LIVE_ASSIGNMENT_CAPABILITY/);
});
