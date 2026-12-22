import assert from 'node:assert/strict';
import test from 'node:test';

import {
  inspectNeedsYouProjectSalvageRefs,
  partitionProjectsForInspection,
  projectInspectionAuthority,
} from '../src/project-inspection-authority.js';
import {
  STALL_DETECTOR_CONDITIONS,
  createAutonomyStallDetector,
} from '../src/autonomy-stall-detector.js';
import { runScan } from '../scripts/verdict-integrity-scan.mjs';
import { DatabaseSync } from './helpers/sqlite.mjs';

const LOCAL = '11111111-1111-4111-8111-111111111111';
const REMOTE = '22222222-2222-4222-8222-222222222222';

function project(path, holderNodeId = LOCAL) {
  return {
    path,
    authority: {
      projectLease: {
        schemaVersion: 1,
        leaseId: `lease-${holderNodeId}`,
        holderNodeId,
        state: 'confirmed',
      },
    },
  };
}

test('#6160 Needs You skips explicit foreign authority without weakening owned inspection failures', () => {
  const calls = [];
  const projects = {
    remote: project('/unresolvable/remote', REMOTE),
    local: project('/unresolvable/local', LOCAL),
    legacy: { path: '/unresolvable/legacy', sourceNode: 'some-old-label' },
    legacyRemote: { path: '/unresolvable/legacy-remote', sourceNodeId: REMOTE },
  };
  const result = inspectNeedsYouProjectSalvageRefs(projects, {
    nodeId: LOCAL,
    inspectProject: slug => {
      calls.push(slug);
      throw new Error(`${slug}: not a git repository`);
    },
  });

  assert.deepEqual(calls, ['local', 'legacy']);
  assert.deepEqual(result.inspectionErrors.map(item => item.project), ['local', 'legacy']);
  assert.deepEqual(result.skippedProjects.map(item => item.project), ['remote', 'legacyRemote']);
  assert.equal(result.skippedProjects[0].reason, 'project-authority-held-by-another-node');
  assert.equal(result.skippedProjects[0].holderNodeId, REMOTE);
  assert.equal(result.skippedProjects[1].ownershipSource, 'source-node-id');
  assert.equal(projectInspectionAuthority(project('/repo', LOCAL), { nodeId: LOCAL }).owned, true);
  assert.equal(projectInspectionAuthority(project('/repo', REMOTE), { nodeId: LOCAL }).owned, false);
  assert.deepEqual(Object.keys(partitionProjectsForInspection(projects, { nodeId: LOCAL }).ownedProjects), ['local', 'legacy']);
});

test('#6160 owning node inspects the same leased project normally', () => {
  const calls = [];
  const result = inspectNeedsYouProjectSalvageRefs({ remote: project('/unresolvable/owned-remote', REMOTE) }, {
    nodeId: REMOTE,
    inspectProject: slug => { calls.push(slug); return [{ ref: 'refs/salvage/q6160' }]; },
  });
  assert.deepEqual(calls, ['remote']);
  assert.deepEqual(result.skippedProjects, []);
  assert.equal(result.inspectionErrors.length, 0);
  assert.equal(result.salvageRefsByProject.remote[0].ref, 'refs/salvage/q6160');
});

test('#6160 autonomy path probes receive only locally leased projects', async () => {
  const db = new DatabaseSync(':memory:');
  const seen = [];
  try {
    const detector = createAutonomyStallDetector({
      db,
      nodeId: LOCAL,
      projects: {
        local: project('/repo/local', LOCAL),
        remote: project('/unresolvable/remote', REMOTE),
      },
      conditions: [STALL_DETECTOR_CONDITIONS.find(item => item.id === 'default-branch-ahead')],
      thresholds: { defaultBranchAheadMs: 0 },
      inspectProjects: async projects => {
        seen.push(...Object.keys(projects));
        return [];
      },
    });
    const result = await detector.cycle();
    assert.deepEqual(seen, ['local']);
    assert.deepEqual(result.skippedProjects.map(item => item.project), ['remote']);
    assert.deepEqual(result.errors, []);
  } finally {
    db.close();
  }
});

test('#6160 verdict-integrity does not touch a foreign project path and reports the skip', async () => {
  const calls = [];
  const status = await runScan({
    silent: true,
    writeOutputs: false,
    nodeId: LOCAL,
    configOverride: { projects: { remote: project('/unresolvable/remote', REMOTE) } },
    runGit: async (...args) => { calls.push(args); throw new Error('must not run'); },
  });
  assert.deepEqual(calls, []);
  assert.equal(status.projectCount, 0);
  assert.deepEqual(status.skippedProjects.map(item => item.project), ['remote']);
});
