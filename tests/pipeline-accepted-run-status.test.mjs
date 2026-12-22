import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const failure = 'Queued spawn payload too large: 31863 bytes exceeds 30000 byte ceiling.';

function setup() {
  const dom = new JSDOM('<main id="rp-pipeline-content"></main>', {
    runScripts: 'outside-only', url: 'http://localhost',
  });
  const win = dom.window;
  win.setInterval = win.setTimeout = win.requestAnimationFrame = () => 0;
  win.fetch = async () => ({ ok: true, json: async () => ({}) });
  win.state = { statuses: [] };
  win._pendingApprovals = new Set();
  win._untrackedWarnings = new Map();
  win.esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  win.escJsAttr = win.esc;
  win._helpIcon = () => '';
  win._persistedMsgHtml = () => '';
  for (const file of ['pipeline-item-contract.js', 'pipeline-action-policy.cjs', 'pipeline-store.js', 'slot-capacity.js', 'pipeline.js']) {
    win.eval(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'));
  }
  win._rpDensityMode = 'advanced';
  return dom;
}

function fixture(status = 'running') {
  return {
    id: 'cadenze-292c', queueRowId: 11649, project: 'cadenze', promptNumber: '292c',
    description: 'Prove the Wave 2 AI backing-track generation gate', status,
    launch_state: 'accepted', launch_stage: 'registered_running',
    launch_stage_reason: null, liveSession: true,
    metadata: { launchRetry: { state: 'scheduled', failureStage: 'prompt_preparation', failureReason: failure } },
  };
}

test('accepted run card ignores old retries without depending on the slot cache', () => {
  const dom = setup();
  try {
    const win = dom.window;
    for (const displayState of [null, 'cleanup-pending', 'provisioning', 'stale', 'running']) {
      win.OrbitSlotCapacity.cache.clear();
      if (displayState) win.OrbitSlotCapacity.cache.set('cadenze', { slots: [{
        slotId: 1, displayState, currentForOwner: true,
        currentOwner: { queueRowId: 11649 }, agentProcess: { alive: displayState === 'running' },
      }] });
      win.document.body.innerHTML = win._rpCardHtml(fixture());
      const card = win.document.querySelector('.rp-pipeline-card');
      assert.ok(card, 'exercise the complete production card');
      assert.equal(card.dataset.status, 'running');
      assert.equal(card.querySelector('[data-rp-queue-wait-label]'), null, String(displayState));
      assert.doesNotMatch(card.textContent, /Waiting|Technical reason:|31863|Process not alive|agent is not running/i, String(displayState));
      assert.match(card.textContent, /IN FLIGHT|Running/i);
    }
  } finally { dom.window.close(); }
});

test('retry history cannot override execution or terminal states across stale-field combinations', () => {
  const dom = setup();
  try {
    const api = dom.window.OrbitSlotCapacity;
    const statuses = ['running', 'finalizing', 'verifying', 'awaiting_input', 'evidence_incomplete',
      'completed', 'partial', 'failed', 'cancelled', 'superseded'];
    for (const status of statuses) {
      for (let mask = 0; mask < 16; mask += 1) {
        const row = fixture(status);
        row.metadata = {
          ...(mask & 1 ? { launchRetry: { state: 'scheduled', failureReason: failure } } : {}),
          ...(mask & 2 ? { launchDeferral: { count: 1, reason: failure, gate: 'capacity_wait' } } : {}),
          ...(mask & 4 ? { preLaunchHold: { reason: 'hard_lock', message: failure } } : {}),
        };
        if (mask & 8) { row.error = failure; row.launchStageReason = failure; }
        for (const slot of [null, { displayState: 'cleanup-pending', blockingReason: failure }]) {
          assert.equal(api.waitPresentation(row, slot), null, `${status}/${mask}`);
          assert.equal(api.truthfulStatusOverride, undefined, 'slot cache has no prompt-state writer');
        }
      }
    }
  } finally { dom.window.close(); }
});

test('retry to running transition removes the wait from the actual card while retaining history', () => {
  const dom = setup();
  try {
    const win = dom.window;
    const retry = fixture('retrying');
    retry.launch_state = 'retrying';
    retry.launch_stage = 'prompt_preparation';
    const store = win.OrbitPipelineStore;
    let state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [retry] });
    const render = () => {
      const row = state.itemsByKey['queue:11649'];
      win.document.body.innerHTML = win._rpCardHtml(row);
      return row;
    };
    render();
    assert.equal(win.document.querySelector('[data-rp-status-badge]').textContent.trim(), store.derivePresentation(state.itemsByKey['queue:11649']).badge.label);
    state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: fixture() });
    const running = render();
    assert.equal(running.metadata.launchRetry.failureReason, failure, 'retain attempt evidence');
    assert.equal(win.document.querySelector('[data-rp-queue-wait-label]'), null);
    assert.doesNotMatch(win.document.body.textContent, /31863|Waiting|Technical reason:/);
  } finally { dom.window.close(); }
});

test('a harness-preflight failure surfaces its recorded preparation reason instead of a bare Failed error', () => {
  const dom = setup();
  try {
    const win = dom.window;
    win._rpPipelineData = [];
    const reason = 'Setup Required: OpenCode has no stored authentication for openai.';
    const row = fixture('failed');
    row.section = 'history';
    row.error = 'Failed';
    row.metadata = { launchPreparation: { stage: 'agent-harness', reason, registered: false } };

    const html = win._rpCardHtml(row);
    assert.match(html, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(html, /Something went wrong — expand to see the error/);
  } finally { dom.window.close(); }
});
