import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { runBootIoOperation, runWithBootIoContext } from '../src/boot-io-context.js';
import {
  buildNeedsYouInventory,
  NEEDS_YOU_CLASSIFICATIONS,
  queueCausalState,
} from '../src/needs-you.js';
import { classifyRetryIdentityAsync, RETRY_CLASSIFICATIONS } from '../src/retry-identity.js';
import { resolveIsolationClaimContext } from '../src/spawn/spawn-claude-code.js';

const ROOT = resolve('.');

function noWorkProbes() {
  return Object.fromEntries([
    'chainMembership', 'unsettledAttempt', 'launchSucceeded', 'processRegistration',
    'liveSession', 'commitOwnership', 'worktree', 'recoveryArtifacts',
    'openIntegration', 'chainBoundary',
  ].map(name => [name, async () => false]));
}

test('#6530 stale boot I/O leases cannot abort launch-critical work after their boot task settles', async () => {
  let admissions = 0;
  let resolveLate;
  const late = new Promise(resolvePromise => { resolveLate = resolvePromise; });
  await runWithBootIoContext(async (_name, operation) => {
    admissions += 1;
    return operation();
  }, async () => {
    setTimeout(() => {
      void runBootIoOperation('launch-index-janitor', async () => 'launched').then(resolveLate);
    }, 5);
  });
  assert.equal(await late, 'launched');
  assert.equal(admissions, 0);
});

test('#6530 ABORT_ERR before claim is attributed to the same row for bounded recovery', async () => {
  const error = Object.assign(new Error('git-worker:launch-index-janitor aborted before boot I/O admission'), {
    code: 'ABORT_ERR',
  });
  const result = await resolveIsolationClaimContext({
    candidateRow: { id: 758, project: 'store' },
    preClaimRow: { id: 758, project: 'store' },
    projectConfig: {}, projectRoot: ROOT, slug: 'store', log: () => {},
    reconcileProjectScaffold: async value => value.projectConfig,
    runIndexJanitor: async () => { throw error; },
    completeHeldCommitsBeforeClaim: async () => ({ safeToClaim: true }),
    captureStrandedWorkBeforeClaim: async () => {},
    prepareRunClaimContext: async () => ({ enabled: true }),
  });
  assert.equal(result.transient, true);
  assert.equal(result.rowDeferral.queueRowId, 758);
  assert.equal(result.rowDeferral.evidence.code, 'ABORT_ERR');
});

test('#6530 pending pre-registration recovery has same-row no-work identity but ordinary pending does not', async () => {
  const recovery = await classifyRetryIdentityAsync({
    row: {
      id: 758, status: 'pending', launch_stage: 'row_preflight_deferred',
      metadata: JSON.stringify({ launchPreparation: { registered: false } }),
    },
    probes: noWorkProbes(),
  });
  assert.equal(recovery.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  const ordinary = await classifyRetryIdentityAsync({ row: { id: 759, status: 'pending' }, probes: noWorkProbes() });
  assert.equal(ordinary.classification, RETRY_CLASSIFICATIONS.NOT_RETRYABLE);
  const possibleWork = await classifyRetryIdentityAsync({
    row: {
      id: 760, status: 'pending', launch_stage: 'row_preflight_deferred',
      metadata: JSON.stringify({ launchPreparation: { registered: false } }),
    },
    probes: { ...noWorkProbes(), commitOwnership: async () => ({ found: true, commit: 'abc1234' }) },
  });
  assert.notEqual(possibleWork.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
});

test('#6530 chain copy names waiting, ready, automatic retry, and the upstream decision', () => {
  const rows = [
    { id: 159, project: 'store', prompt_number: '159', status: 'completed' },
    { id: 160, project: 'store', prompt_number: '160', status: 'launch_failed', depends_on: '159' },
    { id: 161, project: 'store', prompt_number: '161', status: 'waiting', depends_on: '160' },
  ];
  assert.equal(queueCausalState({ ...rows[1], status: 'pending' }, rows), 'Ready; starting');
  assert.equal(queueCausalState(rows[2], rows), '#160 needs your decision; #161 is waiting behind it');
  assert.equal(queueCausalState({ ...rows[2], depends_on: '159' }, rows), 'Waiting for #159');
  assert.equal(queueCausalState({
    ...rows[1], status: 'retrying', next_recheck_at: '2026-08-21T00:00:00Z',
    metadata: { launchRetry: { state: 'scheduled', attempt: 1, maxAttempts: 3 } },
  }, rows), 'Couldn’t start; retrying automatically (1 of 3)');
});

test('#6530 one root decision groups a three-row chain and reports blocked impact', () => {
  const rows = [
    { id: 1, project: 'store', prompt_number: '159', status: 'pending_approval', content: 'Store #159' },
    { id: 2, project: 'store', prompt_number: '160', status: 'waiting', depends_on: '159', content: 'Store #160' },
    { id: 3, project: 'store', prompt_number: '161', status: 'waiting', depends_on: '160', content: 'Store #161' },
  ];
  const inventory = buildNeedsYouInventory({ rows });
  assert.equal(inventory.needsYou.length, 1);
  assert.equal(inventory.needsYou[0].metadata.blockedDependentCount, 2);
  assert.equal(inventory.needsYou[0].blockedSummary, 'Blocks 2 queued tasks');
  assert.equal(inventory.reference.filter(item => item.admission.classification === NEEDS_YOU_CLASSIFICATIONS.DUPLICATE_DOWNSTREAM).length, 1);
});

test('#6530 twenty mixed candidates admit only independent decisions and share bounded metrics', () => {
  const rows = [
    { id: 1, project: 'a', prompt_number: '1', status: 'pending_approval', content: 'Approve A' },
    { id: 2, project: 'b', prompt_number: '2', status: 'needs_input', needs_input_question: 'Choose auth account', content: 'Auth choice' },
    ...Array.from({ length: 8 }, (_, index) => ({
      id: 10 + index, project: 'noise', prompt_number: String(10 + index), status: 'retrying',
      next_recheck_at: '2026-08-21T00:00:00Z', content: `Retry ${index}`,
      metadata: { launchRetry: { state: 'scheduled', attempt: 1, maxAttempts: 3 } },
    })),
    ...Array.from({ length: 10 }, (_, index) => ({
      id: 30 + index, project: 'done', prompt_number: String(30 + index), status: 'completed', content: `Done ${index}`,
    })),
    { id: 50, project: 'a', prompt_number: '50', status: 'waiting', depends_on: '1', content: 'Wait behind A' },
    { id: 51, project: 'a', prompt_number: '51', status: 'waiting', depends_on: '50', content: 'Wait behind 50' },
  ];
  const inventory = buildNeedsYouInventory({
    rows,
    resolvedIncidents: [{
      id: 80, project: 'noise', condition_id: 'queue-idle-with-capacity',
      instance_key: 'recovered-80', entity: 'Recovered queue delay', diagnosis: 'Queue resumed.',
      alarmed_at: '2026-08-21T00:00:00Z', cleared_at: '2026-08-21T00:01:00Z', suppressed_at: null,
    }],
    operatorWarnings: [
      { key: 'ask-only-a', policyKey: 'security-warning', kind: 'security_warning', title: 'Advisory', reason: 'No direct fix', actions: [{ type: 'ask-apollo' }] },
      { key: 'ask-only-b', policyKey: 'security-warning', kind: 'security_warning', title: 'Advisory', reason: 'Repeated observation', actions: [{ type: 'ask-apollo' }] },
    ],
  });
  assert.deepEqual(inventory.needsYou.map(item => item.queueRowId), [1, 2]);
  assert.equal(inventory.metrics.primaryActionableCount, 2);
  assert.equal(inventory.metrics.suppressedTransientInformationalCount, 11);
  assert.equal(inventory.metrics.duplicateDownstreamCollapses, 1);
  assert.equal(inventory.metrics.selfResolvedWithoutUserAction, 1);
  assert.equal(inventory.reference.some(item => item.admission.classification === NEEDS_YOU_CLASSIFICATIONS.RESOLVED_STALE), true);
  assert.ok(inventory.reference.every(item => item.admission.classification !== NEEDS_YOU_CLASSIFICATIONS.NEEDS_USER_DECISION));
});

test('#6530 genuine ownership, merge, authentication, and explicit-question decisions remain actionable', () => {
  const inventory = buildNeedsYouInventory({
    rows: [
      {
        id: 60, project: 'orbit', prompt_number: '60', status: 'finalizing_blocked', content: 'Resolve merge',
        terminal_reason: JSON.stringify({ headline: 'Merge conflict', evidence: { conflictingPaths: ['src/a.js'], runCommit: 'abcdef1' } }),
      },
      { id: 61, project: 'orbit', prompt_number: '61', status: 'awaiting_input', needs_input_question: 'Which authentication account should Orbit use?', content: 'Choose authentication' },
      { id: 62, project: 'orbit', prompt_number: '62', status: 'needs_input', needs_input_question: 'Should this task publish the draft?', content: 'Explicit question' },
    ],
    slotOwnershipEscalations: [{
      project: 'orbit', queueRowId: 63, slotId: 2,
      divergenceClass: 'full-pool-zero-live-owners', namedOwner: 'q63',
      action: 'release the unowned slot', detail: 'No live process owns this worktree.',
    }],
  });
  assert.deepEqual(new Set(inventory.needsYou.map(item => item.kind)), new Set([
    'finalizing_blocked', 'awaiting_input', 'needs_input', 'slot_ownership_invariant',
  ]));
  assert.ok(inventory.needsYou.every(item => item.primaryAction));
});

test('#6530 badge, list, project card, and notification gate consume the canonical admission result', () => {
  const inventory = buildNeedsYouInventory({
    rows: [{ id: 70, project: 'orbit', prompt_number: '70', status: 'pending_approval', content: 'Approve one' }],
  });
  assert.equal(inventory.needsYou.length, inventory.metrics.primaryActionableCount);
  const coverage = readFileSync(join(ROOT, 'src', 'needs-you-coverage.js'), 'utf8');
  const agent = readFileSync(join(ROOT, 'src', 'routes', 'agent.js'), 'utf8');
  const server = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(coverage, /const items = asList\(inventory\?\.needsYou\);[\s\S]{0,160}count: items\.length/);
  assert.match(agent, /buildNeedsYouEntries\(\{ rows: \[row\] \}\)\.length > 0/);
  assert.match(agent, /const rowAdmissionInventory = buildNeedsYouInventory\(/);
  assert.match(server, /const inventory = await buildNeedsYouInventoryAsync\(\{/);
});

test('#6530 desktop static fallback keeps primary action, technical details, diagnostics, and narrow copy adjacent', () => {
  const dashboard = readFileSync(join(ROOT, 'src', 'dashboard.html'), 'utf8');
  const pipeline = readFileSync(join(ROOT, 'src', 'modules', 'pipeline.js'), 'utf8');
  assert.match(dashboard, /Retry now/);
  assert.match(dashboard, /data-needs-you-primary-action/);
  assert.match(dashboard, /Technical details/);
  assert.match(dashboard, /System activity \/ Diagnostics/);
  assert.match(dashboard, /Filter Needs You by project/);
  assert.match(dashboard, /Filter Needs You by decision type/);
  assert.match(dashboard, /padding:clamp\(8px,3vw,24px\)/);
  assert.match(pipeline, /data-rp-causal-state/);
});

test('#6530 dependency release requests an immediate dispatch pass', () => {
  const server = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(server, /queueReleaseFromWaiting\(entry\.id\);[\s\S]{0,300}app\._kickQueueRunner\?\.\(`dependency release q\$\{entry\.id\}`\)/);
});
