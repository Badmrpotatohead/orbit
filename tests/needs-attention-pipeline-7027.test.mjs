import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { buildNeedsYouInventory } from '../src/needs-you.js';
await import('../src/modules/pipeline-item-contract.js');
await import('../src/modules/pipeline-store.js');
const pipelineStore = globalThis.OrbitPipelineStore;

const NOW = new Date().toISOString();
const OLD_CLEANUP = new Date(Date.now() - (16 * 60 * 1000)).toISOString();

function row(id, extra = {}) {
  return {
    id,
    project: 'orbit',
    prompt_number: String(7000 + id),
    content: `[Orbit] Prompt #${7000 + id} — attention fixture`,
    status: 'completed',
    created_at: NOW,
    ...extra,
  };
}

test('#7027 collects every non-clean row condition with an ANSI-free one-line reason', () => {
  const rows = [
    row(1, { report_status: 'Partial — agent stopped', terminal_reason: '\u001b[31mignored\u001b[0m' }),
    row(2, { integration_push_state: 'integrated-awaiting-push', push_confirmed_at: NOW, push_error: '\u001b[2Kpermission denied' }),
    row(3, { status: 'cleanup-pending', lifecycle_state_last_transition_at: OLD_CLEANUP }),
    row(4, { report_status: 'Shipped', commit_verified_hash: 'a'.repeat(40) }),
    row(5, { integration_push_state: 'integrated-awaiting-push', push_confirmed_at: NOW }),
  ];
  const states = new Map([[4, { state: 'unintegrated', availability: 'loaded' }]]);
  const inventory = buildNeedsYouInventory({ rows, partialMasterStatesByQueueRowId: states });
  const byRow = new Map(inventory.needsYou.map(item => [item.queueRowId, item]));
  assert.deepEqual([...byRow.keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(byRow.get(1).kind, 'reported_partial');
  assert.equal(byRow.get(2).kind, 'push_pending');
  assert.equal(byRow.get(3).kind, 'cleanup_pending');
  assert.equal(byRow.get(4).kind, 'terminal_commit_not_canonical');
  assert.equal(byRow.get(5).kind, 'push_pending');
  assert.equal(byRow.get(2).reason.includes('\u001b'), false);
  assert.equal(byRow.get(2).reason, 'permission denied');
  assert.equal(byRow.get(3).reason, 'Cleanup is still pending');
  assert.equal(byRow.get(4).reason, 'Commit is not on the canonical branch');
});

test('#7027 preserves terminal containment failures in the pinned index', () => {
  const presentation = pipelineStore.derivePresentation({
    status: 'completed', section: 'history',
    needsYouAdmission: { admitted: true },
  });
  assert.equal(presentation.section, 'history');
  assert.equal(Object.hasOwn(presentation, 'needsYouAdmission'), false);
});

test('#7027 pins the compact surface and keeps full cards ahead of History', () => {
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(source, /function _rpNeedsAttentionPanelHtml/);
  assert.match(source, /data-rp-needs-attention-panel/);
  assert.match(source, /data-rp-needs-attention-actions/);
  assert.match(source, /pdQueueRetryIntegration/);
  assert.match(source, /const reducerSectionOrder=\['needs-attention','approval'/);
  assert.match(source, /_rpUpdateNeedsAttentionHeaderBadge\(_livePipelineItems\)/);
  assert.match(dashboard, /id="rp-needs-attention-badge"/);
});

test('server-sectioned Needs attention rows render the pinned action buttons while staying out of header counts', () => {
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const extract = (name, nextName) => {
    const start = source.indexOf(`function ${name}(`);
    const end = source.indexOf(`\nfunction ${nextName}(`, start);
    assert.ok(start >= 0 && end > start, `${name} must remain discoverable`);
    return source.slice(start, end);
  };
  const context = vm.createContext({
    console,
    esc: (value) => String(value),
    escJsAttr: (value) => String(value).replaceAll("'", '&#39;'),
    rpPipelineRelativeTime: () => '1m',
    _rpPipelineDisplayDescription: (item) => item.promptNumber,
    _rpPipelineSectionForItem: (item) => item.section,
    _rpActionPolicy: () => ({ allowed: true }),
  });
  context.globalThis = context;
  vm.runInContext([
    extract('_rpNeedsAttentionReason', '_rpNeedsAttentionActionsHtml'),
    extract('_rpNeedsAttentionActionsHtml', '_rpNeedsAttentionPanelHtml'),
    extract('_rpNeedsAttentionPanelHtml', '_rpUpdateNeedsAttentionHeaderBadge'),
    'this.renderNeedsAttention = _rpNeedsAttentionPanelHtml;',
  ].join('\n'), context, { filename: 'needs-attention-panel.js' });

  const row = {
    id: 'orbit-live-attention',
    queueRowId: 7160,
    promptNumber: '7160',
    project: 'orbit',
    status: 'needs_input',
    section: 'needs-attention',
    needsAttentionReason: 'Needs your decision',
    needsAttentionActions: [
      { type: 'view-conflict' },
      { type: 'retry-integration' },
      { type: 'abandon-integration' },
      { type: 'integrate' },
      { type: 'dismiss-item' },
    ],
  };
  const html = context.renderNeedsAttention([row]);
  assert.match(html, /data-rp-needs-attention-panel/);
  assert.match(html, /data-rp-needs-attention-actions/);
  for (const label of ['View conflict', 'Retry', 'Abandon', 'Add to main project', 'Dismiss']) {
    assert.match(html, new RegExp(label));
  }
  assert.match(html, /pdQueueViewIntegrationConflict\('orbit',7160\)/);
  assert.match(html, /pdQueueRetryIntegration\('orbit',7160,'needs-attention'\)/);
  assert.match(html, /pdQueueAbandonIntegration\('orbit',7160,'needs-attention'\)/);
  assert.match(html, /rpPipelineIntegratePendingWork\(7160,'orbit'\)/);
  assert.match(html, /rpPipelineDismissFailed\(7160\)/);
});
