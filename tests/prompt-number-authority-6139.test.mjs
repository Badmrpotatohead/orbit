import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const testRoot = join(tmpdir(), `orbit-prompt-authority-6139-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeFileSync(join(testRoot, 'config.json'), JSON.stringify({
  projectsRoot: testRoot,
  projects: { orbit: { path: testRoot } },
}));
process.env.ORBIT_CONFIG_DIR = testRoot;

const queue = await import('../src/queue.js');
const { getDatabase } = await import('../src/db-driver.js');
const {
  acceptPromptNumberBlockLeaseWithDb,
  ensurePromptNumberBlockLeaseSchema,
  issuePromptNumberBlockLeaseWithDb,
} = await import('../src/prompt-number-block-leases.js');

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';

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

test.skip('authority honors the requester floor for a project absent from its own history (block issuance retired by #6196)', () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: AUTHORITY,
    authorityNodeId: AUTHORITY,
    authorityReady: true,
  });

  const lease = queue.issuePromptNumberBlockLease({
    project: 'requester-only',
    nodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    requesterFloor: 7401,
    blockSize: 8,
    requestKey: 'requester-only-first',
  });
  const later = queue.issuePromptNumberBlockLease({
    project: 'requester-only',
    nodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    requesterFloor: 1,
    blockSize: 8,
    requestKey: 'requester-only-later',
  });

  assert.deepEqual([lease.startNumber, lease.endNumber], [7401, 7408]);
  assert.deepEqual([later.startNumber, later.endNumber], [7409, 7416]);
  assert.throws(
    () => queue.issuePromptNumberBlockLease({
      project: 'another-requester-only',
      nodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      blockSize: 8,
      requestKey: 'missing-requester-floor',
    }),
    error => error.code === 'requester_floor_required'
      && /provide its current prompt-number floor/i.test(error.message),
  );
});

test.skip('the legacy minStart wire field remains a requester-floor alias during rolling upgrades (block issuance retired by #6196)', () => {
  const lease = queue.issuePromptNumberBlockLease({
    project: 'rolling-upgrade',
    nodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    minStart: 8101,
    blockSize: 8,
    requestKey: 'rolling-upgrade-v1',
  });
  assert.deepEqual([lease.startNumber, lease.endNumber], [8101, 8108]);
});

test('acceptance rejects a directly offered block at or below local history', () => {
  const db = database();
  try {
    const badLease = {
      leaseId: 'bad-local-history-lease',
      project: 'local-history',
      nodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      startNumber: 7300,
      endNumber: 7400,
      requestKey: 'overlapping-history',
    };

    assert.throws(
      () => acceptPromptNumberBlockLeaseWithDb(db, badLease, {
        expectedNodeId: REQUESTER,
        expectedAuthorityNodeId: AUTHORITY,
        knownHistoryFloor: 7400,
      }),
      error => error.code === 'PROMPT_NUMBER_BLOCK_BELOW_HISTORY_FLOOR'
        && /7300-7400/.test(error.message)
        && /floor 7400/.test(error.message),
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_number_block_leases').get().count, 0);
  } finally {
    db.close();
  }
});

test('production acceptance derives the guard floor from the requesting node history', () => {
  queue.getDb().prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES (?, ?, ?, ?)
  `).run('node-history', 'existing prompt', 'completed', '7400');
  queue.configurePromptNumberBlockLeases({
    localNodeId: REQUESTER,
    authorityNodeId: AUTHORITY,
    authorityReady: true,
  });

  assert.throws(
    () => queue.acceptPromptNumberBlockLease({
      leaseId: 'bad-production-lease',
      project: 'node-history',
      nodeId: REQUESTER,
      authorityNodeId: AUTHORITY,
      startNumber: 7300,
      endNumber: 7400,
      requestKey: 'bad-production',
    }),
    error => error.code === 'PROMPT_NUMBER_BLOCK_BELOW_HISTORY_FLOOR'
      && /7300-7400/.test(error.message)
      && /floor 7400/.test(error.message),
  );
  assert.deepEqual(
    queue.getDb().prepare('SELECT project, prompt_number FROM prompts WHERE project = ?').all('node-history'),
    [{ project: 'node-history', prompt_number: '7400' }],
  );
  assert.equal(
    queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompt_number_block_leases WHERE project = ?')
      .get('node-history').count,
    0,
  );
});

test('shared-project issuance still follows the authority ledger head', () => {
  const db = database();
  try {
    const first = issuePromptNumberBlockLeaseWithDb(db, {
      project: 'shared', nodeId: AUTHORITY, authorityNodeId: AUTHORITY,
      minStart: 9000, blockSize: 8, requestKey: 'shared-first',
    });
    const second = issuePromptNumberBlockLeaseWithDb(db, {
      project: 'shared', nodeId: REQUESTER, authorityNodeId: AUTHORITY,
      minStart: 9000, blockSize: 8, requestKey: 'shared-second',
    });
    assert.deepEqual([first.startNumber, first.endNumber], [9000, 9007]);
    assert.deepEqual([second.startNumber, second.endNumber], [9008, 9015]);
  } finally {
    db.close();
  }
});

test('replaying an already accepted lease does not rewrite its range', () => {
  const authorityDb = database();
  const requesterDb = database();
  try {
    const lease = issuePromptNumberBlockLeaseWithDb(authorityDb, {
      project: 'accepted-replay', nodeId: REQUESTER, authorityNodeId: AUTHORITY,
      minStart: 9200, blockSize: 8, requestKey: 'accepted-replay',
    });
    const accepted = acceptPromptNumberBlockLeaseWithDb(requesterDb, lease, {
      expectedNodeId: REQUESTER,
      expectedAuthorityNodeId: AUTHORITY,
      knownHistoryFloor: 0,
    });
    const replay = acceptPromptNumberBlockLeaseWithDb(requesterDb, lease, {
      expectedNodeId: REQUESTER,
      expectedAuthorityNodeId: AUTHORITY,
      knownHistoryFloor: 9204,
    });
    assert.deepEqual(
      [replay.leaseId, replay.startNumber, replay.endNumber],
      [accepted.leaseId, 9200, 9207],
    );
    assert.equal(
      requesterDb.prepare('SELECT COUNT(*) AS count FROM prompt_number_block_leases').get().count,
      1,
    );
  } finally {
    authorityDb.close();
    requesterDb.close();
  }
});
