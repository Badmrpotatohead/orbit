import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const slotCapacitySource = readFileSync(join(ROOT, 'src/modules/slot-capacity.js'), 'utf8');
const dashboardSource = readFileSync(join(ROOT, 'src/dashboard.html'), 'utf8');
const pipelineSource = readFileSync(join(ROOT, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist in production source`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

function setupWindow() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  dom.window.setInterval = () => 1;
  dom.window.clearInterval = () => {};
  dom.window.setTimeout = () => 1;
  dom.window.fetch = async () => ({ ok: true, json: async () => ({}) });
  dom.window.eval(slotCapacitySource);
  return dom;
}

test('known queue wait states use operator-language primary labels and unknown reasons fall back safely', () => {
  const dom = setupWindow();
  const present = dom.window.OrbitSlotCapacity.waitPresentation;
  const fixtures = [
    {
      name: 'cleanup before relaunch',
      item: { id: 41, status: 'retrying', launchStageReason: 'cleanup-pending after q40' },
      slot: { displayState: 'cleanup-pending', blockingReason: 'stale ownership on slot-3' },
      label: 'Waiting to relaunch — cleaning up the previous attempt',
    },
    {
      name: 'capacity wait',
      item: { status: 'retrying', launchStage: 'capacity_wait', launchStageReason: 'capacity_wait:slot-2' },
      label: 'Waiting for a free slot',
    },
    {
      name: 'git lane',
      item: { status: 'retrying', launchStage: 'row_preflight_deferred', launchStageReason: 'git-lane-aged:24509ms' },
      label: "Waiting for the project's git lane",
    },
    {
      name: 'active project sync',
      item: { status: 'waiting', launchStage: 'prelaunch_hold', metadata: { preLaunchHold: { reason: 'active_pre_pull', message: 'Waiting for another prompt to finish checking the project.' } } },
      label: "Waiting for the project's git lane",
    },
    {
      name: 'event loop pressure',
      item: { status: 'retrying', launchStage: 'row_preflight_deferred', launchStageReason: 'event-loop-pressure:782ms' },
      label: 'Deferred under load — retries automatically',
    },
    {
      name: 'deferred I/O pressure',
      item: { status: 'retrying', launchStage: 'row_preflight_deferred', launchStageReason: 'deferred-io-aged:11000ms' },
      label: 'Deferred under load — retries automatically',
    },
    {
      name: 'agent harness',
      item: { status: 'retrying', launchStage: 'row_preflight_deferred', metadata: { launchDeferral: { gate: 'agent-harness', reason: 'runner unavailable' } } },
      label: 'Waiting for the coding agent — retries automatically',
    },
    {
      name: 'overlapping work',
      item: { status: 'retrying', launchStage: 'row_preflight_deferred', metadata: { launchDeferral: { gate: 'blast-radius', reason: 'active_overlap' } } },
      label: 'Waiting for overlapping work to finish',
    },
    {
      name: 'repository cleanup',
      item: { status: 'retrying', launchStage: 'row_preflight_deferred', metadata: { launchDeferral: { gate: 'repository-quarantine', reason: 'worktree quarantined' } } },
      label: 'Waiting for repository cleanup — retries automatically',
    },
    {
      name: 'repository cleanup needing operator action',
      item: { status: 'waiting', launchStage: 'prelaunch_hold', metadata: { preLaunchHold: { reason: 'pre_pull_failed', message: 'Unfinished file conflicts need review.' } } },
      label: 'Waiting for repository cleanup — review files, then re-scan',
    },
    {
      name: 'broker reconciliation',
      item: { status: 'retrying', launchStage: 'broker_reconciliation', launchStageReason: 'broker-reconciliation:lease-19' },
      label: 'Waiting for launch recovery — retries automatically',
    },
  ];

  for (const fixture of fixtures) {
    const result = present(fixture.item, fixture.slot || null);
    assert.equal(result.statusLabel, fixture.label, fixture.name);
    assert.match(result.detail, /Technical reason:/, fixture.name);
    assert.equal(result.tooltip, result.detail, fixture.name);
    assert.doesNotMatch(result.statusLabel, /(?:slot-?\d|\d+ms|capacity_wait|git-lane-aged|event-loop-pressure|row_preflight_deferred)/i, fixture.name);
  }

  const unknown = present({
    status: 'retrying',
    launchStage: 'row_preflight_deferred',
    launchStageReason: 'index-janitor:backlog-7',
  }, null);
  assert.equal(unknown.statusLabel, 'Waiting — index-janitor:backlog-7');
  assert.equal(unknown.detail, 'Technical reason: index-janitor:backlog-7');
  dom.window.close();
});

test('#7380 retrying rows expose the previous failure and the next attempt deadline', () => {
  const dom = setupWindow();
  const result = dom.window.OrbitSlotCapacity.waitPresentation({
    status: 'retrying',
    launch_state: 'retry_scheduled',
    launch_stage: 'spawn_retry_backoff',
    launch_stage_reason: 'Project orbit launch exceeded its deadline',
    next_recheck_at: '2030-01-01T12:00:02.000Z',
  });
  assert.equal(result.statusLabel, 'Retrying launch — next attempt at 2030-01-01T12:00:02.000Z');
  assert.match(result.detail, /Previous launch failed: Project orbit launch exceeded its deadline/);
  assert.match(result.detail, /Next attempt due: 2030-01-01T12:00:02\.000Z/);
  assert.equal(result.tooltip, result.detail);
  dom.window.close();
});

test('cleanup and capacity waits render plain Queue-tab badges with raw diagnostics in secondary DOM', () => {
  const dom = setupWindow();
  dom.window.esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
  dom.window._pdQueueMigrationReleaseGate = () => null;
  dom.window._pdQueueIsIntegrationBlocked = () => false;
  dom.window._pdQueueFinalizingExpired = () => false;
  dom.window.orbitDependencyBlockInfo = () => null;
  dom.window.eval([
    extractFunction(dashboardSource, '_pdQueueWaitPresentation'),
    extractFunction(dashboardSource, '_pdQueueStateBadgeHtml'),
    extractFunction(dashboardSource, '_pdQueueWaitDetailHtml'),
    extractFunction(dashboardSource, '_pdQueueStatusMeta'),
  ].join('\n'));

  const rows = [
    {
      id: 42,
      status: 'retrying',
      launch_stage: 'capacity_wait',
      launch_stage_reason: 'capacity_wait:slot-2',
      expected: 'Waiting for a free slot',
    },
    {
      id: 43,
      status: 'retrying',
      launch_stage: 'row_preflight_deferred',
      launch_stage_reason: 'stale ownership cleanup pending for slot-3',
      expected: 'Waiting to relaunch — cleaning up the previous attempt',
    },
  ];

  for (const row of rows) {
    const meta = dom.window._pdQueueStatusMeta(row.status, row);
    dom.window.document.body.innerHTML = dom.window._pdQueueStateBadgeHtml(meta)
      + dom.window._pdQueueWaitDetailHtml(meta);
    const badge = dom.window.document.querySelector('[data-pd-queue-wait-label]');
    const detail = dom.window.document.querySelector('[data-pd-queue-wait-detail]');
    assert.equal(badge?.textContent.replace('hourglass_top', ''), row.expected);
    assert.doesNotMatch(badge?.textContent || '', /capacity_wait|slot-\d|row_preflight_deferred/i);
    assert.match(detail?.textContent || '', new RegExp(row.launch_stage_reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(badge?.title || '', /Technical reason:/);
  }

  assert.match(dashboardSource, /_pdQueueStateBadgeHtml\(meta\)/);
  assert.match(dashboardSource, /_pdQueueWaitDetailHtml\(waitPresentation\)/);
  assert.match(pipelineSource, /data-rp-queue-wait-label/);
  dom.window.close();
});
