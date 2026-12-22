// Prompt #5502 — default-off pipeline viewport audit instrumentation contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const auditSource = readFileSync(path.join(root, 'src/modules/pipeline-viewport-audit.js'), 'utf8');
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

function auditDom() {
  const dom = new JSDOM(`<!doctype html>
    <div id="rp-pipeline-list"><div id="rp-pipeline-content"><article class="rp-pipeline-card"></article></div></div>`, {
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const list = window.document.getElementById('rp-pipeline-list');
  const content = window.document.getElementById('rp-pipeline-content');
  Object.defineProperties(list, {
    clientWidth: { configurable: true, value: 420 },
    scrollWidth: { configurable: true, value: 420 },
    clientHeight: { configurable: true, value: 500 },
    scrollHeight: { configurable: true, value: 900 },
  });
  list.getBoundingClientRect = () => ({ x: 10, y: 20, width: 420, height: 500 });
  content.getBoundingClientRect = () => ({ x: 10, y: 20, width: 420, height: 900 });
  content.firstElementChild.getBoundingClientRect = () => ({ x: 10, y: 20, width: 420, height: 80 });
  window.rpPipelineRender = options => options?.marker || 'rendered';
  window.rpPipelinePatchSingleCard = () => true;
  window._rpPatchPipelineContent = () => ({ changed: false, firstRects: null });
  window._rpFlushLayoutNow = () => undefined;
  window._rpFreezeRefreshDataOnly = async () => undefined;
  window.rpPipelineRefresh = async () => undefined;
  window.rpPipelineForceRefresh = async () => undefined;
  window._rpRestorePipelineViewport = () => 0;
  window.console.info = () => {};
  window.eval(auditSource);
  return { dom, window, list, content };
}

test('audit wrappers are behavior-transparent and silent while the flag is off', () => {
  const { dom, window } = auditDom();
  assert.equal(window.__rpViewportAudit, undefined);
  assert.equal(window.rpPipelineRender({ marker: 'same-result' }), 'same-result');
  assert.equal(window.__rpViewportAuditLog.length, 0);
  dom.window.close();
});

test('explicit start records render boundaries, mutations, geometry, and list innerHTML writes', async () => {
  const { dom, window, list, content } = auditDom();
  window.rpViewportAuditStart();
  list.scrollTop = 140;
  window.rpPipelineRender({ force: true, flushReason: 'test' });
  content.innerHTML = '<article class="rp-pipeline-card" data-item-id="next"></article>';
  await new Promise(resolve => window.setTimeout(resolve, 0));

  const records = window.__rpViewportAuditLog;
  const render = records.find(record => record.type === 'entry' && record.caller === 'rpPipelineRender');
  const innerHtml = records.find(record => record.type === 'entry' && record.kind === 'list-innerHTML');
  assert.ok(render);
  assert.equal(render.detail.flushReason, 'test');
  assert.equal(render.before.clientWidth, 420);
  assert.equal(render.before.verticalScrollbar, true);
  assert.ok(innerHtml);
  assert.equal(innerHtml.detail.target, '#rp-pipeline-content');
  assert.equal(window.rpViewportAuditExport().includes('rpPipelineRender'), true);

  window.rpViewportAuditStop();
  assert.equal(window.__rpViewportAudit, false);
  dom.window.close();
});

test('dashboard loads the probe after pipeline code and wraps SSE dispatch in the same span', () => {
  const pipelineAt = dashboardSource.indexOf('<script src="modules/pipeline.js"></script>');
  const auditAt = dashboardSource.indexOf('<script src="modules/pipeline-viewport-audit.js"></script>');
  assert.ok(pipelineAt >= 0);
  assert.ok(auditAt > pipelineAt);
  assert.match(dashboardSource, /rpViewportAuditSpan\(`sse:\$\{eventType\}`/);
  assert.match(dashboardSource, /'sse-handler'/);
});
