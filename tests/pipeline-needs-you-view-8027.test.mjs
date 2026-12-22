import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function renderPipelineActions(item) {
  const start = pipeline.indexOf('function _rpNeedsAttentionActionsHtml(');
  const end = pipeline.indexOf('\nfunction _rpNeedsAttentionPanelHtml(', start);
  assert.ok(start >= 0 && end > start, 'Pipeline Needs Attention action renderer must remain discoverable');
  const context = vm.createContext({
    escJsAttr: value => String(value).replaceAll("'", '&#39;'),
    _rpActionPolicy: () => ({ allowed: true }),
  });
  vm.runInContext(`${pipeline.slice(start, end)}; this.renderActions = _rpNeedsAttentionActionsHtml;`, context, {
    filename: 'pipeline-needs-you-view-8027.js',
  });
  return context.renderActions(item);
}

function navigationSource() {
  const start = dashboard.indexOf('async function openNeedsYouForPipelineItem(');
  const end = dashboard.indexOf('\nfunction needsYouInspect(', start);
  assert.ok(start >= 0 && end > start, 'Pipeline-to-Needs-You navigation helper must remain discoverable');
  return dashboard.slice(start, end);
}

function createNavigationContext({ inventory, nodes, openNeedsYou = async () => {} }) {
  const toasts = [];
  const context = vm.createContext({
    _needsYouRenderedItems: inventory,
    _needsYouPipelineFocusRequest: 0,
    openNeedsYou,
    document: {
      querySelectorAll: () => nodes,
    },
    showToast: (...args) => toasts.push(args),
    window: {},
  });
  vm.runInContext(`${navigationSource()}; this.navigate = openNeedsYouForPipelineItem;`, context, {
    filename: 'dashboard-needs-you-view-8027.js',
  });
  return { context, toasts };
}

function node(project, queueRowId) {
  return {
    scrolled: false,
    attributes: {
      'data-needs-you-project': project,
      'data-needs-you-queue-row-id': String(queueRowId),
    },
    getAttribute(name) { return this.attributes[name] ?? null; },
    scrollIntoView() { this.scrolled = true; },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

test('ended Grok trust and general ended needs-input cards open Needs You with project identity', () => {
  for (const item of [
    {
      project: 'orbit', queueRowId: 8027, status: 'failed', needsAttentionKind: 'grok-folder-trust',
      needsAttentionActions: [{ type: 'trust-grok-folder' }],
    },
    {
      project: 'blc', queueRowId: 8028, status: 'failed', needsAttentionKind: 'needs-input',
      needsAttentionReason: 'The session ended before the answer was delivered.', needsAttentionActions: [],
    },
  ]) {
    const html = renderPipelineActions(item);
    assert.match(html, new RegExp(`openNeedsYouForPipelineItem\\('${item.project}',${item.queueRowId}\\)`));
    assert.doesNotMatch(html, /rpPipelineFocusQueueRow/);
  }
});

test('live awaiting-input cards and disabled actions use the same recovery destination without hiding panel reasons', () => {
  const html = renderPipelineActions({
    project: 'orbit', queueRowId: 8029, status: 'awaiting_input',
    needsAttentionActions: [{ type: 'answer-input', disabled: true, disabledReason: 'The live session is unavailable.' }],
  });
  assert.match(html, /openNeedsYouForPipelineItem\('orbit',8029\)/);
  assert.doesNotMatch(html, /answer-input|needsYouRunAction|rpPipelineRetryFailedPrompt/);
  assert.match(dashboard, /disabled[^>]*aria-disabled="true"[\s\S]*?action\.disabledReason/);
  assert.match(dashboard, /data-needs-you-item="true" data-needs-you-project=/);
});

test('navigation selects the exact project and queue row when display numbers collide', async () => {
  const orbitNode = node('orbit', 77);
  const qubicNode = node('qubic', 77);
  const { context, toasts } = createNavigationContext({
    inventory: [
      { project: 'orbit', queueRowId: 77, reason: 'orbit reason' },
      { project: 'qubic', queueRowId: 77, reason: 'qubic reason' },
    ],
    nodes: [orbitNode, qubicNode],
  });
  await context.navigate('qubic', 77);
  assert.equal(orbitNode.scrolled, false);
  assert.equal(qubicNode.scrolled, true);
  assert.equal(qubicNode.attributes['data-needs-you-focus'], 'true');
  assert.deepEqual(toasts, []);
});

test('a resolved or missing item leaves unrelated Needs You cards untouched and does not mutate queue state', async () => {
  const unrelatedNode = node('orbit', 91);
  let opened = 0;
  const { context, toasts } = createNavigationContext({
    inventory: [{ project: 'orbit', queueRowId: 91, reason: 'unrelated' }],
    nodes: [unrelatedNode],
    openNeedsYou: async () => { opened += 1; },
  });
  await context.navigate('orbit', 90);
  assert.equal(opened, 1);
  assert.equal(unrelatedNode.scrolled, false);
  assert.deepEqual(toasts, [['q90 is no longer in Needs You; the panel was refreshed.', 'info', 'orbit']]);
  assert.doesNotMatch(navigationSource(), /fetch\(|method:\s*['"]POST|approve|retry|cancel/);
});

test('repeated clicks and state changes honor the newest target only', async () => {
  const orbitNode = node('orbit', 77);
  const qubicNode = node('qubic', 77);
  const resolvers = [];
  const { context } = createNavigationContext({
    inventory: [{ project: 'qubic', queueRowId: 77, reason: 'current' }],
    nodes: [orbitNode, qubicNode],
    openNeedsYou: () => new Promise(resolve => resolvers.push(resolve)),
  });
  const first = context.navigate('orbit', 77);
  const second = context.navigate('qubic', 77);
  resolvers[0]();
  await Promise.resolve();
  resolvers[1]();
  await Promise.all([first, second]);
  assert.equal(orbitNode.scrolled, false);
  assert.equal(qubicNode.scrolled, true);
});
