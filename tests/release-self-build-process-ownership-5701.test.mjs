import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createProcessIdentity,
  enumerateDarwinProcessSnapshot,
  enumerateWindowsProcessSnapshot,
  inspectOwnedProcessTree,
} from '../src/modules/release-self-build.js';

const hostIdentity = 'test-host:win32';
const rootStartedAt = '2026-07-22T12:00:00.000Z';

function buildRow(fields = {}) {
  const pid = fields.process_pid ?? 4100;
  const startedAt = fields.process_started_at ?? rootStartedAt;
  const host = fields.host_identity ?? hostIdentity;
  return {
    process_pid: pid,
    process_started_at: startedAt,
    process_identity: fields.process_identity ?? createProcessIdentity(pid, startedAt, host),
    process_group_or_job_id: fields.process_group_or_job_id ?? `shell-root:${pid}`,
    host_platform: fields.host_platform ?? 'win32',
    host_identity: host,
  };
}

function processRow(pid, parentPid, startedAt, pgid = null) {
  return { pid, parentPid, startedAt, pgid };
}

test('a fully enumerated test-owned process tree is owned with every live member identified', async () => {
  const row = buildRow();
  const snapshot = [
    processRow(4100, 900, rootStartedAt),
    processRow(4101, 4100, '2026-07-22T12:00:01.000Z'),
    processRow(4102, 4101, '2026-07-22T12:00:02.000Z'),
    processRow(9000, 1, '2026-07-22T11:00:00.000Z'),
  ];

  const inspection = await inspectOwnedProcessTree(row, {
    platform: 'win32',
    enumerateProcesses: async () => snapshot,
  });

  assert.equal(inspection.verdict, 'owned');
  assert.equal(inspection.reason, 'enumerated_tree_members_owned');
  assert.equal(inspection.groupId, 'shell-root:4100');
  assert.deepEqual(inspection.members.map(member => member.pid), [4100, 4101, 4102]);
  assert.deepEqual(inspection.root, inspection.members[0]);
  for (const member of inspection.members) {
    assert.equal(member.identity, createProcessIdentity(member.pid, member.startedAt, hostIdentity));
  }
});

test('a reused recorded root PID with a different live start identity is a mismatch', async () => {
  const inspection = await inspectOwnedProcessTree(buildRow(), {
    platform: 'win32',
    enumerateProcesses: async () => [
      processRow(4100, 1, '2026-07-22T14:00:00.000Z'),
    ],
  });

  assert.equal(inspection.verdict, 'mismatch');
  assert.equal(inspection.reason, 'recorded_root_identity_mismatch');
  assert.notEqual(inspection.root.identity, buildRow().process_identity);
});

test('an unrelated unregistered member attached to a recorded POSIX group is a mismatch', async () => {
  const macHost = 'test-mac:darwin';
  const row = buildRow({
    host_platform: 'darwin',
    host_identity: macHost,
    process_group_or_job_id: 'pgid:4100',
  });
  const snapshot = [
    processRow(1, 0, '2026-07-22T08:00:00.000Z', 1),
    processRow(4100, 900, rootStartedAt, 4100),
    processRow(4101, 4100, '2026-07-22T12:00:01.000Z', 4100),
    processRow(4999, 1, '2026-07-22T12:00:02.000Z', 4100),
  ];

  const inspection = await inspectOwnedProcessTree(row, {
    platform: 'darwin',
    enumerateProcesses: async () => snapshot,
  });

  assert.equal(inspection.verdict, 'mismatch');
  assert.equal(inspection.reason, 'member_not_in_recorded_ancestry:4999');
  assert.deepEqual(inspection.members.map(member => member.pid), [4100, 4101, 4999]);
});

test('a recorded identity with no live root is unknown rather than owned or an error', async () => {
  const inspection = await inspectOwnedProcessTree(buildRow(), {
    platform: 'win32',
    enumerateProcesses: async () => [
      processRow(9000, 1, '2026-07-22T11:00:00.000Z'),
    ],
  });

  assert.equal(inspection.verdict, 'unknown');
  assert.equal(inspection.reason, 'recorded_root_not_running');
  assert.deepEqual(inspection.members, []);
});

test('a live tree member without an inspectable identity prevents an owned verdict', async () => {
  const inspection = await inspectOwnedProcessTree(buildRow(), {
    platform: 'win32',
    enumerateProcesses: async () => [
      processRow(4100, 1, rootStartedAt),
      processRow(4101, 4100, null),
    ],
  });

  assert.equal(inspection.verdict, 'unknown');
  assert.equal(inspection.reason, 'member_identity_unavailable:4101');
});

test('enumeration failure and unsupported group descriptors fail closed as unknown', async () => {
  const failed = await inspectOwnedProcessTree(buildRow(), {
    platform: 'win32',
    enumerateProcesses: async () => { throw new Error('CIM unavailable'); },
  });
  assert.equal(failed.verdict, 'unknown');
  assert.match(failed.reason, /^process_enumeration_failed:/);

  let enumerated = false;
  const unsupported = await inspectOwnedProcessTree(buildRow({
    process_group_or_job_id: 'windows-job:unavailable',
  }), {
    platform: 'win32',
    enumerateProcesses: async () => { enumerated = true; return []; },
  });
  assert.equal(unsupported.verdict, 'unknown');
  assert.equal(unsupported.reason, 'recorded_group_or_tree_not_enumerable');
  assert.equal(enumerated, false);
});

test('Windows adapter uses the typed inspector for root and descendant identities', async () => {
  const invocations = [];
  const rows = await enumerateWindowsProcessSnapshot({
    rootPid: 4100,
    inspectImpl: async (pid, options) => {
      invocations.push({ operation: 'identity', pid, options });
      return { pid: 4100, parentPid: 900, startedAt: rootStartedAt };
    },
    descendantsImpl: async (pid, name, options) => {
      invocations.push({ operation: 'descendants', pid, name, options });
      return [{ pid: 4101, parentPid: 4100, startedAt: '2026-07-22T12:00:01.000Z' }];
    },
  });

  assert.deepEqual(invocations.map(item => item.operation), ['identity', 'descendants']);
  assert.equal(invocations[1].options.maxResults, 256);
  assert.deepEqual(rows, [
    processRow(4100, 900, rootStartedAt),
    processRow(4101, 4100, '2026-07-22T12:00:01.000Z'),
  ]);
});

test('macOS adapter uses ps PID, parent, group, and lstart fields', async () => {
  let invocation = null;
  const rows = await enumerateDarwinProcessSnapshot({
    execFileFn(file, args, options, callback) {
      invocation = { file, args, options };
      callback(null, [
        ' 4100   900  4100 Wed Jul 22 08:00:00 2026',
        ' 4101  4100  4100 Wed Jul 22 08:00:01 2026',
        '',
      ].join('\n'), '');
    },
  });

  assert.deepEqual(invocation.args, ['-axo', 'pid=,ppid=,pgid=,lstart=']);
  assert.deepEqual(rows, [
    processRow(4100, 900, 'Wed Jul 22 08:00:00 2026', 4100),
    processRow(4101, 4100, 'Wed Jul 22 08:00:01 2026', 4100),
  ]);
});
