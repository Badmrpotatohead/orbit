import { readFileSync, existsSync } from 'node:fs';

function readBytesIfPresent(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  return readFileSync(filePath);
}

function sameBytes(a, b) {
  if (a === null || b === null) return a === b;
  return Buffer.compare(a, b) === 0;
}

export function snapshotNonContaminationState({
  getQueueRowCount,
  completionLogPath,
  completionArchivePath,
  orchestratorPath = null,
} = {}) {
  if (typeof getQueueRowCount !== 'function') {
    throw new Error('getQueueRowCount is required');
  }
  // COMPLETION_LOG_FAMILY_READ_EXEMPTION: the benchmark deliberately compares
  // the exact legacy main/archive bytes before and after a spawn. Merging sibling
  // node files would make the non-contamination assertion unable to identify
  // which protected fixture changed.
  return {
    queueRows: Number(getQueueRowCount()),
    completionLog: readBytesIfPresent(completionLogPath),
    completionArchive: readBytesIfPresent(completionArchivePath),
    orchestrator: readBytesIfPresent(orchestratorPath),
  };
}

export function assertNonContamination({
  before,
  after,
  allowedQueueRowDelta = 0,
  childOutput = '',
  childEnv = {},
  expectedCwd,
  actualCwd,
  denylist = [],
} = {}) {
  if (!before || !after) throw new Error('before and after snapshots are required');
  const rowDelta = Number(after.queueRows) - Number(before.queueRows);
  if (rowDelta !== allowedQueueRowDelta) {
    throw new Error(`Queue row count changed by ${rowDelta}; expected ${allowedQueueRowDelta}`);
  }
  if (!sameBytes(before.completionLog, after.completionLog)) {
    throw new Error('COMPLETION_LOG.md changed during benchmark spawn harness run');
  }
  if (!sameBytes(before.completionArchive, after.completionArchive)) {
    throw new Error('COMPLETION_LOG.archive.md changed during benchmark spawn harness run');
  }
  if (!sameBytes(before.orchestrator, after.orchestrator)) {
    throw new Error('ORCHESTRATOR.md changed during benchmark spawn harness run');
  }
  if (/\b(?:promptNumber|queueRowId)\b/i.test(String(childOutput || ''))) {
    throw new Error('Child output leaked promptNumber/queueRowId metadata');
  }
  for (const key of denylist) {
    if (Object.prototype.hasOwnProperty.call(childEnv || {}, key)) {
      throw new Error(`Child env leaked denylisted key: ${key}`);
    }
  }
  if (expectedCwd && actualCwd !== expectedCwd) {
    throw new Error(`Child cwd mismatch: expected ${expectedCwd}, got ${actualCwd}`);
  }
  return true;
}
