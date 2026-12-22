import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

import {
  buildNeedsYouInventory,
  evaluateNeedsYouAdmission,
} from '../src/needs-you.js';
import { createPartialMasterHistoryCache } from '../src/partial-master-history-cache.js';

const AUDITED_COMPLETE = ['6190', '6191', '6126', '6143'];
const AUDITED_UNINTEGRATED = '6169';

function partialRow(id, promptNumber) {
  return {
    id,
    project: 'orbit',
    prompt_number: promptNumber,
    status: 'partial',
    content: `[Orbit] Prompt #${promptNumber} — audited partial fixture`,
    created_at: '2026-08-16T12:00:00.000Z',
  };
}

test('#6435 audited partial rows use canonical Git history: four are reference and #6169 remains blocking', async () => {
  const rows = [...AUDITED_COMPLETE, AUDITED_UNINTEGRATED].map((number, index) => partialRow(index + 1, number));
  const cache = createPartialMasterHistoryCache({
    getProject: () => ({ path: fileURLToPath(new URL('..', import.meta.url)) }),
    ttlMs: 60_000,
  });
  const partialMasterStatesByQueueRowId = await cache.refreshRows(rows);
  assert.deepEqual(AUDITED_COMPLETE.map((number, index) => [
    number,
    partialMasterStatesByQueueRowId.get(index + 1)?.state,
  ]), AUDITED_COMPLETE.map(number => [number, 'integrated']));
  assert.equal(partialMasterStatesByQueueRowId.get(rows.length)?.state, 'unintegrated');
  for (const rowId of AUDITED_COMPLETE.map((_, index) => index + 1)) {
    assert.match(partialMasterStatesByQueueRowId.get(rowId)?.canonicalTip || '', /^[a-f0-9]{40}$/);
  }
  const inventory = buildNeedsYouInventory({ rows, partialMasterStatesByQueueRowId });
  assert.deepEqual(inventory.needsYou.map(item => item.promptNumber), [AUDITED_UNINTEGRATED]);
  assert.deepEqual(inventory.reference.map(item => item.promptNumber).sort(), [...AUDITED_COMPLETE].sort());
  assert.deepEqual(
    Object.fromEntries(inventory.needsYou.map(item => [item.promptNumber, item.admission])),
    {
      [AUDITED_UNINTEGRATED]: {
        admitted: true,
        actionable: true,
        blocking: true,
        notSelfResolving: true,
        classification: 'needs_user_decision',
        reason: 'Canonical Git history has no implementation commit for this Partial row, so the operator must decide whether to retry or supersede it.',
      },
    },
  );
});

test('#6435 a warming or stale projection keeps Partial in reference while Orbit owns reconciliation', () => {
  const row = partialRow(1, '6435');
  const states = new Map([[1, { state: 'checking', availability: 'warming' }]]);
  const inventory = buildNeedsYouInventory({ rows: [row], partialMasterStatesByQueueRowId: states });
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference.length, 1);
  assert.match(inventory.reference[0].referenceReason, /Orbit is still projecting/);
});

test('#6435 an integrated Partial stays reference even when its stale report recorded a failure', () => {
  const row = {
    ...partialRow(1, '6190'),
    started_at: '2026-08-16T12:00:00.000Z',
    report_seen_at: '2026-08-16T12:05:00.000Z',
    report_status: 'Partial',
    content: '[Orbit] Prompt #6190 — fixture\n\n## Verification\n- commit is an ancestor of origin/master',
    terminal_reason: {
      state: 'VERIFICATION_FAILED',
      evidence: {
        verificationState: 'verification_failed',
        verificationContractVersion: 1,
        verificationChecklist: [{
          item: 'commit is an ancestor of origin/master', status: 'fail', answered: true,
        }],
      },
    },
  };
  const inventory = buildNeedsYouInventory({
    rows: [row],
    partialMasterStatesByQueueRowId: new Map([[1, { state: 'integrated', availability: 'loaded' }]]),
  });
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference[0]?.kind, 'reported_partial');
  assert.equal(inventory.reference[0]?.admission?.surface, 'pipeline');
});

test('#6435 integration-settlement verification failures remain reference-only', () => {
  const admission = evaluateNeedsYouAdmission({
    policyKey: 'queue:verification_failed',
    reportIntegrity: {
      verificationContract: {
        failed: [{ item: 'Confirm your commit is an ancestor of origin/master before reporting Shipped.' }],
      },
    },
  });
  assert.equal(admission.admitted, false);
  assert.equal(admission.blocking, true);
  assert.equal(admission.notSelfResolving, false);
  assert.match(admission.reason, /Orbit owns integration settlement/);
  assert.equal(evaluateNeedsYouAdmission({ policyKey: 'queue:verification_failed' }).admitted, false, 'actionless diagnostics cannot enter the decision inbox');
  assert.equal(evaluateNeedsYouAdmission({
    policyKey: 'queue:completion_report_warning',
    reportIntegrity: { verificationContract: { state: 'verification_unreported' } },
  }).admitted, false);
});

test('#6435 2026-08-16 live snapshot suppresses actionless observations and keeps five independent decisions', () => {
  const integrated = [
    ['orbit', '6143'], ['studioanchor-store', '129'], ['imagestudio', '822'],
    ['orbit', '6191'], ['orbit', '6190'], ['orbit', '6126'], ['orbit', '6124'], ['orbit', '6074'],
  ];
  const unintegrated = [
    ['canary-c', '12'], ['studioanchor-store', '103'], ['studioanchor-store', '52'],
    ['orbit', '6169'], ['orbit', '5955'],
  ];
  const rows = [...integrated, ...unintegrated].map(([project, number], index) => ({
    ...partialRow(index + 1, number),
    project,
  }));
  const partialMasterStatesByQueueRowId = new Map(rows.map((row, index) => [
    row.id,
    { state: index < integrated.length ? 'integrated' : 'unintegrated', availability: 'loaded' },
  ]));
  const partialInventory = buildNeedsYouInventory({ rows, partialMasterStatesByQueueRowId });
  const directAlarm = evaluateNeedsYouAdmission({ policyKey: 'incident:auto-push-divergence' });
  const settlementOnly = evaluateNeedsYouAdmission({
    policyKey: 'queue:verification_failed',
    reportIntegrity: { verificationContract: { failed: [{ item: 'Confirm your commit is an ancestor of origin/master before reporting Shipped.' }] } },
  });
  assert.equal(rows.length, 13);
  // #7472: canary-c q12 is an Orbit canary fixture, so it is System activity
  // rather than an operator decision — five unintegrated rows, four decisions.
  assert.deepEqual(
    { partial: partialInventory.needsYou.length, autonomy_alarm: Number(directAlarm.admitted), verification_failed: Number(settlementOnly.admitted) * 7 },
    { partial: 4, autonomy_alarm: 0, verification_failed: 0 },
  );
  assert.equal(partialInventory.needsYou.length + Number(directAlarm.admitted), 4);
  assert.equal(partialInventory.needsYou.some(item => item.project === 'canary-c'), false);
  for (const item of partialInventory.needsYou) {
    assert.deepEqual([item.admission.actionable, item.admission.blocking, item.admission.notSelfResolving], [true, true, true]);
  }
  console.log('[needs-you live snapshot] before=13 partial; after=5 actionable partial decisions; actionless alarm and settlement verification remain reference');
});

test('#7414 the client obeys only the server-authored section', () => {
  const contractSource = readFileSync(new URL('../src/modules/pipeline-item-contract.js', import.meta.url), 'utf8');
  const storeSource = readFileSync(new URL('../src/modules/pipeline-store.js', import.meta.url), 'utf8');
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(contractSource, context);
  vm.runInContext(storeSource, context);
  const store = context.OrbitPipelineStore;

  const admitted = store.derivePresentation({
    queueRowId: 1,
    status: 'finalizing_blocked',
    section: 'needs-attention',
    needsYouAdmission: { admitted: true, actionable: true, blocking: true, notSelfResolving: true },
  });
  const serverHistory = store.derivePresentation({
    queueRowId: 2,
    status: 'partial',
    section: 'history',
    needsYouAdmission: { admitted: false, actionable: false, blocking: false, notSelfResolving: false },
  });
  assert.equal(admitted.section, 'needs-attention');
  assert.equal(serverHistory.section, 'history');
  // #7926d — an unsectioned row never throws in a render: it is placed in
  // Needs attention and tagged unresolved.
  const unsectioned = store.derivePresentation({ queueRowId: 3, status: 'future-condition' });
  assert.equal(unsectioned.section, 'needs-attention');
  assert.equal(unsectioned.sectionUnresolved, true);
});

test('#7414 placement no longer consumes the Needs You admission policy', () => {
  assert.equal(evaluateNeedsYouAdmission({ policyKey: 'queue:future-condition' }).admitted, false);
  const policySource = readFileSync(new URL('../src/needs-you.js', import.meta.url), 'utf8');
  const clientSource = readFileSync(new URL('../src/modules/pipeline-store.js', import.meta.url), 'utf8');
  const marker = ['NEEDS YOU ADMISSION POLICY', 'SINGLE SOURCE OF TRUTH'].join(' — ');
  assert.equal(policySource.split(marker).length - 1, 1);
  assert.doesNotMatch(clientSource, /attentionAdmission|referenceOnly|needsYouAdmission\?\.admitted|PROMPT_STATUS_CATEGORY_MAP|placementStatus/);
  assert.match(clientSource, /PIPELINE_SECTION_MISSING/);
});

test('#6435 API action inventory and agent producer carry the central admission result', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const coverage = readFileSync(new URL('../src/needs-you-coverage.js', import.meta.url), 'utf8');
  const agentRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
  assert.match(coverage, /referenceItems:\s*asList\(inventory\?\.reference\)/);
  assert.match(server, /respondToNeedsYouInventory/);
  assert.match(server, /'needs_input', 'awaiting_input', 'waiting', 'launch_failed'/);
  assert.match(agentRoute, /buildNeedsYouInventory\(\{ rows: queueRows, partialMasterStatesByQueueRowId \}\)/);
  assert.match(agentRoute, /needsYouAdmission:\s*needsYouDisposition\?\.admission \|\| null/);
});
