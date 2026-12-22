import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OFFLINE_AUTHORITY_WARNING,
  OfflineAuthoritySession,
  reconcileOfflineAuthorityWindow,
} from '../src/node-authority-offline.js';
import { claimProjectAuthorityLease, recordProjectAuthorityWrite } from '../src/project-authority.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const WORKER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const START = '2026-08-08T12:01:00.000Z';

function authorityRecord() {
  const record = {
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    authorityNodeId: AUTHORITY,
  };
  claimProjectAuthorityLease(record, {
    nodeId: AUTHORITY, authorityNodeId: AUTHORITY, authorityReachable: true, now: '2026-08-08T12:00:00.000Z',
  });
  return record;
}

test('offline authority warns once, continues, and stamps every artifact in the window', () => {
  const warnings = [];
  const session = new OfflineAuthoritySession({ nodeId: WORKER, now: () => START });
  const first = session.requestContinuation((message) => {
    warnings.push(message);
    return true;
  });
  const second = session.requestContinuation(() => {
    throw new Error('the warning must not repeat');
  });

  assert.equal(first.allowed, true);
  assert.equal(first.warning, OFFLINE_AUTHORITY_WARNING);
  assert.equal(second.allowed, true);
  assert.equal(second.warningShown, false);
  assert.deepEqual(warnings, [OFFLINE_AUTHORITY_WARNING]);
  assert.equal(
    session.markArtifact({ type: 'queue-row', id: 7 }).provenance,
    `offline-${WORKER}-${START}`,
  );
  assert.equal(
    session.markArtifact({ type: 'completion-entry', number: 6148 }).provenance,
    first.provenance,
  );
});

test('reconnect runs automatic safe reconciliation and produces a readable report', () => {
  const authority = authorityRecord();
  const worker = structuredClone(authority);
  const provisional = recordProjectAuthorityWrite(worker, {
    nodeId: WORKER,
    authorityNodeId: AUTHORITY,
    authorityReachable: false,
    now: START,
    evidence: { writeId: 'offline-write', provenance: `offline-${WORKER}-${START}` },
  }).lease;
  const session = new OfflineAuthoritySession({ nodeId: WORKER, now: () => START });
  session.requestContinuation(() => true);
  const { report } = session.authorityReachable({
    numberBlocks: [{ project: 'orbit', start: 6200, end: 6299 }],
    authorityCompletionEntries: [
      { number: '6146', sourceNode: AUTHORITY, date: '2026-08-08T12:00:00.000Z' },
    ],
    offlineCompletionEntries: [
      { number: '6147', sourceNode: WORKER, date: START },
      { number: '6147', sourceNode: WORKER, date: START },
    ],
    projects: [{ record: authority, provisionalLeases: [provisional] }],
    registryWrites: [{
      registry: 'settings', key: 'theme', authorityValue: 'light', offlineValue: 'dark',
      authorityUpdatedAt: '2026-08-08T12:00:00.000Z', offlineUpdatedAt: START,
    }],
    now: '2026-08-08T12:02:00.000Z',
  });

  assert.equal(report.automatic.numberBlocks.action, 'none');
  assert.equal(report.automatic.completionLog.merged, 1);
  assert.equal(report.automatic.completionLog.deduped, 1);
  assert.equal(report.automatic.projectLeases.confirmed.length, 1);
  assert.equal(report.automatic.registryWrites.merged[0].value, 'dark');
  assert.match(report.readable, /Merged automatically:/);
  assert.match(report.readable, /Needs a decision:/);
  assert.match(report.readable, /Evidence parked:/);
  assert.equal(authority.projectLease.state, 'confirmed');
  assert.equal(authority.projectLease.evidence[0].provenance, `offline-${WORKER}-${START}`);
});

test('unsafe reconciliation parks evidence and never merges contested cases', () => {
  const authority = authorityRecord();
  const workerCopy = structuredClone(authority);
  const otherCopy = structuredClone(authority);
  const workerLease = recordProjectAuthorityWrite(workerCopy, {
    nodeId: WORKER, authorityNodeId: AUTHORITY, authorityReachable: false, now: START,
    evidence: { writeId: 'worker' },
  }).lease;
  const otherLease = recordProjectAuthorityWrite(otherCopy, {
    nodeId: OTHER, authorityNodeId: AUTHORITY, authorityReachable: false, now: START,
    evidence: { writeId: 'other' },
  }).lease;
  const parked = [];
  const beforeLease = structuredClone(authority.projectLease);
  const report = reconcileOfflineAuthorityWindow({
    sessionId: `offline-${WORKER}-${START}`,
    authorityCompletionEntries: [
      { number: '6201', sourceNode: AUTHORITY, date: '2026-08-08T12:00:00.000Z', commit: 'authority' },
    ],
    offlineCompletionEntries: [
      { number: '6201', sourceNode: WORKER, date: START, commit: 'worker' },
    ],
    projects: [{ record: authority, provisionalLeases: [workerLease, otherLease] }],
    registryWrites: [{
      registry: 'project-registry', key: 'orbit.path', authorityValue: '/new', offlineValue: '/old',
      authorityUpdatedAt: '2026-08-08T12:03:00.000Z', offlineUpdatedAt: START,
    }],
    now: '2026-08-08T12:04:00.000Z',
    parkEvidence: (item) => {
      parked.push(item);
      return { refName: item.refName };
    },
  });

  assert.equal(report.needsDecision.duplicatePromptNumbers.length, 1);
  assert.equal(report.needsDecision.duplicatePromptNumbers[0].automaticMerge, false);
  assert.equal(report.automatic.completionLog.entries.length, 1, 'authority collision remains; offline copy is not merged');
  assert.equal(report.needsDecision.projectLeases.length, 1);
  assert.equal(report.needsDecision.newerAuthorityValues.length, 1);
  assert.equal(report.automatic.registryWrites.merged.length, 0);
  assert.deepEqual(authority.projectLease, beforeLease);
  assert.equal(parked.length, 3);
  assert.equal(report.evidenceParked.length, 3);
  assert.ok(report.evidenceParked.every(item => item.evidenceRef.startsWith('refs/orbit/')));
  assert.match(report.readable, /duplicate prompt-number alarm/);
});
