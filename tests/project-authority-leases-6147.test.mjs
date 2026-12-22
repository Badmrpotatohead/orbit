import assert from 'node:assert/strict';
import test from 'node:test';

import {
  claimProjectAuthorityLease,
  reconcileProjectAuthorityLeases,
  recordProjectAuthorityWrite,
} from '../src/project-authority.js';
import {
  isRosterNodeReachable,
  resolveProjectAuthorityReachability,
} from '../src/node-roster.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const WORKER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const T0 = '2026-08-08T12:00:00.000Z';
const T1 = '2026-08-08T12:01:00.000Z';
const T2 = '2026-08-08T12:02:00.000Z';

function authorityRecord() {
  return {
    schemaVersion: 1,
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    registrationId: 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authorityNodeId: AUTHORITY,
    slug: 'fixture',
  };
}

function confirmedAuthority(record, options = {}) {
  return claimProjectAuthorityLease(record, {
    nodeId: AUTHORITY,
    authorityNodeId: AUTHORITY,
    authorityReachable: true,
    now: T0,
    ttlMs: 5 * 60_000,
    ...options,
  });
}

test('one authority record cannot issue two simultaneous confirmed leases', () => {
  const record = authorityRecord();
  const first = confirmedAuthority(record);
  const second = claimProjectAuthorityLease(record, {
    nodeId: WORKER,
    authorityNodeId: AUTHORITY,
    authorityReachable: true,
    now: T1,
  });

  assert.equal(first.allowed, true);
  assert.equal(first.lease.state, 'confirmed');
  assert.equal(second.allowed, false);
  assert.equal(second.code, 'project_lease_held');
  assert.equal(record.projectLease.holderNodeId, AUTHORITY);
  assert.equal(record.projectLease.leaseId, first.lease.leaseId);
});

test('unreachable authority is fail-open and records a warning provisional lease', () => {
  const record = authorityRecord();
  confirmedAuthority(record);
  const result = recordProjectAuthorityWrite(record, {
    nodeId: WORKER,
    authorityNodeId: AUTHORITY,
    authorityReachable: false,
    now: T1,
    evidence: { head: 'abc123', worktreeId: 'tree-worker', writeId: 'worker-1' },
  });

  assert.equal(result.allowed, true);
  assert.equal(result.status, 'provisional');
  assert.equal(result.lease.state, 'provisional');
  assert.equal(result.lease.holderNodeId, WORKER);
  assert.match(result.warning, /continuing locally/i);
  assert.equal(result.lease.observedConfirmedLease.holderNodeId, AUTHORITY);
  assert.equal(result.lease.evidence[0].head, 'abc123');
});

test('roster reachability treats the local authority normally and remote offline state as unreachable', () => {
  assert.deepEqual(
    resolveProjectAuthorityReachability([], { authorityNodeId: AUTHORITY, localNodeId: AUTHORITY }),
    { reachable: true, reason: 'local_authority', node: null },
  );
  const offline = { node_id: AUTHORITY, online: false, compatibilityState: 'ready' };
  assert.equal(isRosterNodeReachable(offline), false);
  assert.equal(resolveProjectAuthorityReachability([offline], {
    authorityNodeId: AUTHORITY,
    localNodeId: WORKER,
  }).reachable, false);
});

test('an uncontested provisional lease confirms automatically on reconnect', () => {
  const authority = authorityRecord();
  confirmedAuthority(authority);
  const worker = structuredClone(authority);
  const provisional = recordProjectAuthorityWrite(worker, {
    nodeId: WORKER,
    authorityNodeId: AUTHORITY,
    authorityReachable: false,
    now: T1,
    evidence: { head: 'worker-head', worktreeId: 'worker-tree', writeId: 'worker-write' },
  }).lease;

  const result = reconcileProjectAuthorityLeases(authority, {
    provisionalLeases: [provisional],
    now: T2,
  });

  assert.equal(result.status, 'confirmed');
  assert.equal(authority.projectLease.state, 'confirmed');
  assert.equal(authority.projectLease.holderNodeId, WORKER);
  assert.equal(authority.authorityNodeId, WORKER);
  assert.equal(authority.projectLease.confirmedFromLeaseId, provisional.leaseId);
  assert.equal(authority.projectLease.evidence[0].writeId, 'worker-write');
});

test('competing work parks both sides as a ref, notifies, and never auto-merges', () => {
  const authority = authorityRecord();
  confirmedAuthority(authority);
  const worker = structuredClone(authority);
  const provisional = recordProjectAuthorityWrite(worker, {
    nodeId: WORKER,
    authorityNodeId: AUTHORITY,
    authorityReachable: false,
    now: T1,
    evidence: { head: 'worker-head', worktreeId: 'worker-tree', writeId: 'worker-write' },
  }).lease;
  recordProjectAuthorityWrite(authority, {
    nodeId: AUTHORITY,
    authorityNodeId: AUTHORITY,
    authorityReachable: true,
    now: T2,
    evidence: { head: 'authority-head', worktreeId: 'authority-tree', writeId: 'authority-write' },
  });

  const parked = [];
  const notifications = [];
  const beforeLease = structuredClone(authority.projectLease);
  const result = reconcileProjectAuthorityLeases(authority, {
    provisionalLeases: [provisional],
    now: '2026-08-08T12:03:00.000Z',
    parkEvidence: (entry) => {
      parked.push(entry);
      return { refName: entry.refName, parked: true };
    },
    notify: notification => notifications.push(notification),
  });

  assert.equal(result.status, 'conflict');
  assert.deepEqual(authority.projectLease, beforeLease, 'the confirmed side is not overwritten');
  assert.equal(result.conflicts[0].automaticMerge, false);
  assert.equal(result.conflicts[0].authority.evidence[0].head, 'authority-head');
  assert.equal(result.conflicts[0].provisional[0].evidence[0].head, 'worker-head');
  assert.match(parked[0].refName, /^refs\/orbit\/project-authority-conflicts\//);
  assert.equal(notifications[0].evidenceRef, parked[0].refName);
  assert.deepEqual(new Set(notifications[0].nodeIds), new Set([AUTHORITY, WORKER]));
});

test('multiple provisional workers are contested even when the authority was idle', () => {
  const authority = authorityRecord();
  confirmedAuthority(authority);
  const workerOne = structuredClone(authority);
  const workerTwo = structuredClone(authority);
  const first = claimProjectAuthorityLease(workerOne, {
    nodeId: WORKER, authorityNodeId: AUTHORITY, authorityReachable: false, now: T1,
  }).lease;
  const second = claimProjectAuthorityLease(workerTwo, {
    nodeId: OTHER, authorityNodeId: AUTHORITY, authorityReachable: false, now: T1,
  }).lease;

  const result = reconcileProjectAuthorityLeases(authority, {
    provisionalLeases: [first, second],
    now: T2,
  });
  assert.equal(result.status, 'conflict');
  assert.deepEqual(new Set(result.notification.nodeIds), new Set([AUTHORITY, WORKER, OTHER]));
  assert.equal(authority.projectLease.holderNodeId, AUTHORITY);
});

test('an expired lease is replaced atomically so the project always retains an owner record', () => {
  const record = authorityRecord();
  confirmedAuthority(record, { ttlMs: 60_000 });
  assert.equal(record.projectLease.holderNodeId, AUTHORITY);

  const replacement = claimProjectAuthorityLease(record, {
    nodeId: WORKER,
    authorityNodeId: AUTHORITY,
    authorityReachable: true,
    now: T2,
  });
  assert.equal(replacement.allowed, true);
  assert.equal(replacement.status, 'confirmed');
  assert.equal(record.projectLease.holderNodeId, WORKER);
  assert.equal(record.projectLease.state, 'confirmed');
});

test('the authority node records its own writes through the same lease path as a remote node', () => {
  const record = authorityRecord();
  const local = recordProjectAuthorityWrite(record, {
    nodeId: AUTHORITY,
    authorityNodeId: AUTHORITY,
    authorityReachable: true,
    now: T0,
    evidence: { head: 'local-head', writeId: 'local-write' },
  });
  const remote = recordProjectAuthorityWrite(record, {
    nodeId: WORKER,
    authorityNodeId: AUTHORITY,
    authorityReachable: true,
    now: T1,
    evidence: { head: 'remote-head', writeId: 'remote-write' },
  });

  assert.equal(local.allowed, true);
  assert.equal(local.lease.state, 'confirmed');
  assert.equal(local.lease.evidence[0].writeId, 'local-write');
  assert.equal(remote.allowed, false);
  assert.equal(remote.code, 'project_lease_held');
  assert.equal(record.projectLease.evidence.some(entry => entry.writeId === 'remote-write'), false);
});
