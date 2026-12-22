import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  buildNeedsYouEntries,
  buildNeedsYouInventory,
  evaluateNeedsYouAdmission,
} from '../src/needs-you.js';

function row(id, status = 'pending_approval') {
  return {
    id,
    project: 'orbit',
    status,
    prompt_number: String(617600 + id),
    content: `[Orbit] Prompt #${617600 + id} — admission fixture`,
    created_at: '2026-08-09T12:00:00.000Z',
  };
}

function incident(id, conditionId, { metadata = {}, alarmedAt = '2026-08-09T12:00:00.000Z' } = {}) {
  return {
    id,
    condition_id: conditionId,
    instance_key: `${conditionId}:${id}`,
    project: 'orbit',
    entity: `${conditionId} fixture ${id}`,
    diagnosis: `${conditionId} remained after observation.`,
    metadata_json: JSON.stringify(metadata),
    alarmed_at: alarmedAt,
    cleared_at: null,
    suppressed_at: null,
  };
}

test('#7127 noisy inventory routes verification omissions to Pipeline and every admitted item satisfies all criteria', () => {
  const rows = Array.from({ length: 7 }, (_, index) => row(index + 1));
  const incidents = [
    incident(1, 'default-branch-ahead', { metadata: { ahead: 1, behind: 1 } }),
    ...Array.from({ length: 20 }, (_, index) => incident(100 + index, 'verification-unreported', { metadata: { queueRowId: 100 + index } })),
    ...Array.from({ length: 31 }, (_, index) => incident(200 + index, 'queue-idle-with-capacity', { metadata: { queueRowId: 200 + index } })),
    incident(999, 'future-unreviewed-condition'),
  ];
  const salvageRefsByProject = {
    orbit: Array.from({ length: 18 }, (_, index) => ({ ref: `refs/salvage/q${index + 1}`, fileCount: 1 })),
  };

  const inventory = buildNeedsYouInventory({ rows, incidents, salvageRefsByProject });
  assert.equal(rows.length + incidents.length + salvageRefsByProject.orbit.length, 78);
  assert.equal(inventory.needsYou.length, 8);
  assert.equal(inventory.reference.length, 70);
  for (const entry of inventory.needsYou) {
    assert.deepEqual(
      [entry.admission.actionable, entry.admission.blocking, entry.admission.notSelfResolving],
      [true, true, true],
      entry.key,
    );
  }
});

test('#6176 salvage refs remain browsable with #6168 actions and contribute zero to the count', () => {
  const inventory = buildNeedsYouInventory({
    salvageRefsByProject: { orbit: [{ ref: 'refs/salvage/q6176-evidence', fileCount: 3, paths: ['src/a.js'] }] },
  });
  assert.deepEqual(inventory.needsYou, []);
  assert.equal(inventory.reference.length, 1);
  assert.equal(inventory.reference[0].kind, 'salvage_ref');
  assert.deepEqual(inventory.reference[0].actions.map(action => action.type), ['land-salvage', 'discard-salvage']);

  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /System activity \/ Diagnostics/);
  assert.match(dashboard, /These items contribute zero to the Needs You count/);
  assert.match(dashboard, /data-needs-you-reference-key/);
  assert.match(dashboard, /_needsYouBulkToolbar\('salvage_ref'/);
});

test('#6442 a launcher displacement is Needs You while an ordinary salvage ref remains passive evidence', () => {
  const inventory = buildNeedsYouInventory({
    salvageRefsByProject: {
      orbit: [
        { ref: 'refs/salvage/launcher-2026-08-16T01-43-47Z', commitCount: 2, fileCount: 2 },
        { ref: 'refs/salvage/q6442-evidence', commitCount: 1, fileCount: 1 },
      ],
    },
  });
  assert.equal(inventory.needsYou.length, 1);
  assert.equal(inventory.reference.length, 1);
  assert.equal(inventory.needsYou[0].admissionPolicyKey, 'salvage-ref');
  assert.match(inventory.needsYou[0].reason, /moved 2 unpushed commits/);
  assert.match(inventory.needsYou[0].reason, /refs\/salvage\/launcher-2026-08-16T01-43-47Z/);
  assert.equal(inventory.reference[0].admissionPolicyKey, 'salvage-evidence-ref');
});

test('#6442 the structured displacement notification is rendered into the desktop UI, not only logged or stored', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const route = readFileSync(new URL('../src/routes/git.js', import.meta.url), 'utf8');
  assert.match(route, /operatorNotice:\s*buildSalvageOperatorNotice\(notice\)/);
  assert.match(dashboard, /operatorNotice\.recoveryCommands/);
  assert.match(dashboard, /map\(item => `\$\{item\.label\}:\\n\$\{item\.command\}`\)/);
  assert.match(dashboard, /Uncommitted-work patch: none created/);
  assert.match(dashboard, /RESTART MOVED YOUR WORK/);
  assert.match(dashboard, /recordExternalEvent/);
  assert.match(dashboard, /showToast/);
  assert.match(dashboard, /notification-copy-btn/);
  assert.match(dashboard, /operatorNotice\.title[\s\S]*?'error'/);
});

test('#7127 verification-unreported remains actionable on its Pipeline card', () => {
  const alarm = incident(1, 'verification-unreported', { metadata: { queueRowId: 6176 } });
  const inventory = buildNeedsYouInventory({ incidents: [alarm] });
  assert.equal(buildNeedsYouEntries({ incidents: [alarm] }).length, 0);
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference.length, 1);
  assert.equal(inventory.reference[0].admission.surface, 'pipeline');
  assert.ok(inventory.reference[0].actions.length > 0);
});

test('#6176 a new producer or condition type cannot bypass admission', () => {
  assert.equal(evaluateNeedsYouAdmission({ policyKey: 'future-producer' }).admitted, false);
  const inventory = buildNeedsYouInventory({ incidents: [incident(1, 'brand-new-condition-type')] });
  assert.deepEqual(inventory.needsYou, []);
  assert.equal(inventory.reference.length, 1);
  assert.match(inventory.reference[0].referenceReason, /no reviewed Needs You admission classification/);
});

test('#6176 scheduled-healer alarms are admitted only after a post-alarm sweep failed to clear them', () => {
  const alarm = incident(1, 'terminal-row-owns-pool-slot', {
    alarmedAt: '2026-08-09T12:00:00.000Z',
    metadata: { queueRowId: 6176, slotId: 3 },
  });
  const before = buildNeedsYouInventory({ incidents: [alarm], lastSelfHealSweepAt: '2026-08-09T11:59:59.000Z' });
  assert.deepEqual([before.needsYou.length, before.reference.length], [0, 1]);
  const after = buildNeedsYouInventory({ incidents: [alarm], lastSelfHealSweepAt: '2026-08-09T12:00:01.000Z' });
  assert.deepEqual([after.needsYou.length, after.reference.length], [1, 0]);
});

test('#6176 admission policy is stated exactly once and the API has no producer bypass', () => {
  const policy = readFileSync(new URL('../src/needs-you.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const marker = ['NEEDS YOU ADMISSION POLICY', 'SINGLE SOURCE OF TRUTH'].join(' — ');
  assert.equal(policy.split(marker).length - 1, 1);
  assert.match(server, /await buildNeedsYouInventoryAsync\(\{/);
  assert.match(server, /operatorWarnings:\s*\[\s*_logCredentialExposureWarning,\s*readMemtraceOwnerEscalationWarning\(\),\s*\.\.\.getNodeThreadNeedsYouWarnings\(\),\s*\.\.\._queueSpawnWatchdog\.getOperatorWarnings\(\),\s*\.\.\._referenceCurationDriftWarnings\(\)[\s\S]*?,\s*\]\.filter\(Boolean\)/);
  assert.doesNotMatch(server, /items\.unshift\(_logCredentialExposureWarning\)/);
});
