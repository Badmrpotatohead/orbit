import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyQueuePositionContract } from '../src/queue-position-contract.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf8');
const queueRoutesSrc = readFileSync(path.join(projectRoot, 'src/routes/queue.js'), 'utf8');
const queueSrc = readFileSync(path.join(projectRoot, 'src/queue.js'), 'utf8');
const queueBuilderSrc = readFileSync(path.join(projectRoot, 'src/queue-all-builder.js'), 'utf8');
const mobileApiSrc = readFileSync(path.join(projectRoot, 'orbit-mobile/src/services/api.ts'), 'utf8');
const mobileEntryMapperSrc = readFileSync(path.join(projectRoot, 'orbit-mobile/src/services/queueEntryMapper.js'), 'utf8');
const mobilePipelineSrc = readFileSync(path.join(projectRoot, 'orbit-mobile/src/components/Pipeline.tsx'), 'utf8');

// assert.match against a megabyte of source builds an error whose `actual` is the
// whole file. On Linux CI that failure never finished printing: it carried the
// 40-file batch past its 300s bound, the runner killed the batch, and the failure
// baseline refused to forgive a batch that never reported — one stale regex became
// a red suite with no named cause. Assert on the boolean and name what broke, so a
// drift here costs one readable line instead of the whole job.
function srcMatches(source, label, pattern, message) {
  assert.ok(pattern.test(source), `${label}: ${message}`);
}

function srcLacks(source, label, pattern, message) {
  assert.ok(!pattern.test(source), `${label}: ${message}`);
}

function row(id, project, status, createdAt, extra = {}) {
  return { id, queueRowId: id, project, status, createdAt, dispatchEligibility: { eligible: true }, ...extra };
}

test('three active rows do not consume the three eligible waiting positions', () => {
  const items = [
    row(1, 'orbit', 'running', '2026-08-25T10:00:00Z'),
    row(2, 'orbit', 'launching', '2026-08-25T10:01:00Z'),
    row(3, 'orbit', 'pending', '2026-08-25T10:02:00Z', { launchState: 'claimed' }),
    row(4, 'orbit', 'pending', '2026-08-25T10:03:00Z'),
    row(5, 'orbit', 'pending', '2026-08-25T10:04:00Z'),
    row(6, 'orbit', 'pending', '2026-08-25T10:05:00Z'),
  ];
  applyQueuePositionContract(items);
  assert.deepEqual(items.slice(0, 3).map(item => item.queueDisplay.position), [null, null, null]);
  assert.deepEqual(items.slice(3).map(item => item.queueDisplay.position), [1, 2, 3]);
});

test('moving the third waiting row ahead of the persisted head makes every surface consume position 1', () => {
  const items = [
    row(10, 'orbit', 'pending', '2026-08-25T10:00:00Z'),
    row(11, 'orbit', 'pending', '2026-08-25T10:01:00Z'),
    row(12, 'orbit', 'pending', '2026-08-25T09:59:59Z'),
  ];
  applyQueuePositionContract(items);
  assert.equal(items[2].queueDisplay.position, 1);
  srcMatches(queueBuilderSrc, 'src/queue-all-builder.js', /applyQueuePositionContract\(items, \{ nowMs \}\)/,
    'the builder must run the shared position contract');
  srcMatches(pipelineSrc, 'src/modules/pipeline.js', /item\?\.queueDisplay\?\.position/,
    'the desktop card must read the server-derived position');
  // The queue-entry projection moved out of api.ts into queueEntryMapper.js; the
  // client still carries queueDisplay through, just from the module that now owns
  // the field mapping.
  srcMatches(mobileEntryMapperSrc, 'orbit-mobile/src/services/queueEntryMapper.js', /queueDisplay: item\.queueDisplay \?\? item\.queue_display \?\? null,/,
    'the mobile client must carry queueDisplay through');
  srcMatches(mobilePipelineSrc, 'orbit-mobile/src/components/Pipeline.tsx', /data-ob-queue-display=\{entry\.queueDisplay\.state\}/,
    'the mobile card must render the queueDisplay state');
});

test('launch transitions remove a row and renumber eligible waiting rows without gaps', () => {
  const items = [
    row(20, 'orbit', 'pending', '2026-08-25T10:00:00Z'),
    row(21, 'orbit', 'pending', '2026-08-25T10:01:00Z'),
    row(22, 'orbit', 'pending', '2026-08-25T10:02:00Z'),
  ];
  applyQueuePositionContract(items);
  items[0].launchState = 'claimed';
  applyQueuePositionContract(items);
  assert.equal(items[0].queueDisplay.state, 'active');
  assert.deepEqual(items.slice(1).map(item => item.queueDisplay.position), [1, 2]);
});

test('approval, review, dependency, pause, and input gates are labelled and never numbered', () => {
  const items = [
    row(30, 'orbit', 'pending_approval', '2026-08-25T10:00:00Z'),
    row(31, 'orbit', 'pending_review', '2026-08-25T10:01:00Z'),
    row(32, 'orbit', 'waiting', '2026-08-25T10:02:00Z', { dependsOn: '#6684' }),
    row(33, 'orbit', 'paused', '2026-08-25T10:03:00Z'),
    row(34, 'orbit', 'awaiting_input', '2026-08-25T10:04:00Z'),
  ];
  applyQueuePositionContract(items);
  assert.deepEqual(items.map(item => item.queueDisplay.gate.code), ['approval', 'review', 'dependency', 'pause', 'input']);
  assert.ok(items.every(item => item.queueDisplay.position === null));
  assert.match(items[0].queueDisplay.label, /approve/i);
  assert.match(items[1].queueDisplay.label, /review/i);
  assert.match(items[2].queueDisplay.label, /6684/);
  assert.match(items[3].queueDisplay.label, /resume/i);
  assert.match(items[4].queueDisplay.label, /reply/i);
});

test('approval queue signals are omitted from cards while other gate and position signals remain', () => {
  const items = [
    row(35, 'orbit', 'pending_approval', '2026-08-25T10:00:00Z'),
    row(36, 'orbit', 'waiting', '2026-08-25T10:01:00Z', { dependsOn: '#6684' }),
    row(37, 'orbit', 'paused', '2026-08-25T10:02:00Z'),
    row(38, 'orbit', 'pending', '2026-08-25T10:03:00Z'),
  ];
  applyQueuePositionContract(items);

  assert.equal(items[0].queueDisplay.gate.code, 'approval');
  assert.match(items[0].queueDisplay.label, /^Approval needed/i);
  assert.equal(items[1].queueDisplay.gate.code, 'dependency');
  assert.equal(items[2].queueDisplay.gate.code, 'pause');
  assert.equal(items[3].queueDisplay.position, 1);

  srcMatches(pipelineSrc, 'src/modules/pipeline.js', /const _queueSignalIsApprovalGate = _queueDisplay\?\.gate\?\.code === 'approval'/,
    'the desktop card must identify approval gates by their contract code');
  srcMatches(pipelineSrc, 'src/modules/pipeline.js', /const _queueSignalPillHtml = _queueDisplay\?\.label && !_queueSignalIsApprovalGate/,
    'the desktop card must omit only approval queue signals');
  srcMatches(mobilePipelineSrc, 'orbit-mobile/src/components/Pipeline.tsx', /const queueSignalIsApprovalGate = entry\.queueDisplay\?\.gate\?\.code === 'approval'/,
    'the mobile card must identify approval gates by their contract code');
  srcMatches(mobilePipelineSrc, 'orbit-mobile/src/components/Pipeline.tsx', /entry\.queueDisplay\?\.label && !queueSignalIsApprovalGate && \(entry\.queueDisplay\.state !== 'active' \|\| entry\.queueDisplay\.gate\)/,
    'the mobile card must retain non-approval queue signals');
});

test('full execution lanes rely on queue position instead of an occupant banner on both pipelines', () => {
  srcLacks(pipelineSrc, 'src/modules/pipeline.js', /_rpLaneOccupantBannerHtml|data-rp-lane-refusal|No execution lane for/,
    'the desktop pipeline must not render the normal full-lane diagnostic banner');
  srcMatches(pipelineSrc, 'src/modules/pipeline.js', /data-rp-queue-display=/,
    'the desktop pipeline must retain its queue-position/gate signal');
  srcLacks(mobilePipelineSrc, 'orbit-mobile/src/components/Pipeline.tsx', /data-rp-lane-refusal|No execution lane for/,
    'the mobile pipeline must not render the full-lane diagnostic banner');
  srcMatches(mobilePipelineSrc, 'orbit-mobile/src/components/Pipeline.tsx', /data-ob-queue-display=\{entry\.queueDisplay\.state\}/,
    'the mobile pipeline must retain its queue-position/gate signal');
  srcMatches(pipelineSrc, 'src/modules/pipeline.js', /_gateHoldAttentionHtml/,
    'real operator-cleared gate messaging must remain available');
});

test('projects receive independent eligible waiting position sequences', () => {
  const items = [
    row(40, 'orbit', 'pending', '2026-08-25T10:00:00Z'),
    row(41, 'other', 'pending', '2026-08-25T10:00:00Z'),
    row(42, 'orbit', 'pending', '2026-08-25T10:01:00Z'),
    row(43, 'other', 'pending', '2026-08-25T10:01:00Z'),
  ];
  applyQueuePositionContract(items);
  assert.deepEqual(items.map(item => item.queueDisplay.position), [1, 1, 2, 2]);
});

test('desktop queue position is server-derived and prioritize response fences stale refreshes', () => {
  const pipeline = 'src/modules/pipeline.js';
  srcLacks(pipelineSrc, pipeline, /function _rpQueuePositionPeers\(/,
    'card order must not produce queue positions');
  srcMatches(pipelineSrc, pipeline, /function _rpApplyConfirmedQueuePositions\(payload\)/,
    'confirmed server positions must be applied through the dedicated handler');
  srcMatches(pipelineSrc, pipeline, /_rpPipelineLastAppliedDataVersion\.set\(dataKey/,
    'the applied data version must be recorded per data key');
  srcMatches(pipelineSrc, pipeline, /Number\(dataVersion\) < Number\(lastAppliedVersion\)/,
    'a stale refresh must be fenced by data version');
  srcMatches(pipelineSrc, pipeline, /Moved to queue position 1\./,
    'the prioritize toast copy must remain');
});

test('id-only prioritize route invalidates queue/all and returns confirmed server positions', () => {
  const routeMatch = queueRoutesSrc.match(/app\.post\('\/queue\/:id\/prioritize'[\s\S]*?res\.json\(\{ success: true, \.\.\._prioritizeConfirmation\(row\.project, id\) \}\);/);
  assert.ok(routeMatch, 'id-only prioritize route must exist');
  const route = routeMatch[0];
  assert.match(route, /queuePrioritize\(id\);/, 'id-only prioritize must use the queue helper so mutation listeners invalidate /queue/all');
  assert.doesNotMatch(route, /SELECT MIN\(created_at\)/, 'id-only prioritize must not bypass queue mutation helpers with a direct SQL reorder');
  srcMatches(queueRoutesSrc, 'src/routes/queue.js', /queuePositions,[\s\S]*dataVersion: getQueueDataVersion\(\)/,
    'prioritize confirmation must carry server positions and the mutation generation');
});

test('queue prioritize uses current queue head instead of fixed ancient timestamp', () => {
  srcMatches(queueSrc, 'src/queue.js', /export function prioritize\(id\) \{/,
    'queue prioritize helper must exist');
  srcMatches(queueSrc, 'src/queue.js', /SELECT MIN\(created_at\) AS oldest FROM prompts WHERE project = \? AND status = \? AND id != \?/,
    'prioritize should move before the current first row in the same project/status queue');
  srcMatches(queueSrc, 'src/queue.js', /datetime\(\?, '-1 second'\)/,
    'prioritize should set created_at relative to the current first row');
  srcLacks(queueSrc, 'src/queue.js', /999 days/,
    'prioritize must not use a fixed ancient timestamp that can collide across rapid moves');
});

test('Prompt #6684 queue-card structural action behavior remains intact', () => {
  const pipeline = 'src/modules/pipeline.js';
  srcMatches(
    pipelineSrc,
    pipeline,
    /const _decisionActions = `\$\{_approveBtn\}\$\{_rpQueueBypassButton\(item\)\}\$\{_moveToTopBtn\}\$\{_editBtn\}\$\{_cancelBtn\}`;[\s\S]*actionBtns = `\$\{_unqueueBtn\}\$\{\s*_decisionActions\s*\?/,
    'the queued-row action composition must stay unqueue, approve, bypass, move-to-top, edit, cancel (clear-dependency is Waiting-only)',
  );
  srcMatches(
    pipelineSrc,
    pipeline,
    /unqueue: hasQueueRow && \['pending', 'queued', 'waiting', 'retrying'\]\.includes\(status\)/,
    'unqueue must stay gated on a queue row in pending, queued, waiting, or retrying status',
  );
});
