import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { extractFunction } from './helpers/approval-handler-harness.mjs';
import { buildDispatchApprovalProjection } from '../src/dispatch-approval-authority.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const receipt = { id: 'private-receipt-id', event_type: 'approved', actor: 'operator', surface: 'native', approved_at: '2026-10-10T19:14:00Z' };

function harness(fetch, native) {
  const dom = new JSDOM('<body></body>');
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  if (native) dom.window.orbit = { approval: { requestNative: native } };
  const context = vm.createContext({ document: dom.window.document, window: dom.window, fetch, refreshPipeline: async () => {} });
  vm.runInContext(extractFunction(dashboard, 'pipelineApprovalEvidence'), context);
  return { dom, run: () => context.pipelineApprovalEvidence('fixture', 1), document: dom.window.document };
}
const response = data => ({ ok: true, json: async () => data });
const button = (h, prefix) => [...h.document.querySelectorAll('button')].find(el => el.textContent.startsWith(prefix));

test('history trigger requires receipt evidence and retains revoked history', () => {
  const context = vm.createContext({ esc: String, escJsAttr: String });
  for (const name of ['_rpApprovalProvenanceText', '_rpHistoricalApprovalProvenanceText', '_rpApprovalProvenanceHtml']) {
    vm.runInContext(extractFunction(pipeline, name), context);
  }
  const card = { project: 'fixture', queueRowId: 1 };
  assert.equal(context._rpApprovalProvenanceHtml(card), '');
  for (const evidence of [{ hasApprovalHistory: true }, { approval_receipt_id: receipt.id }, { approvalProvenance: 'Approved by you' }]) {
    assert.match(context._rpApprovalProvenanceHtml({ ...card, ...evidence }), /approval-evidence/);
  }
  const revoked = buildDispatchApprovalProjection({ authority: 'invalid', reason: 'approval_receipt_revoked_or_superseded' });
  assert.equal(revoked.hasApprovalHistory, true);
  assert.match(context._rpApprovalProvenanceHtml({ ...card, ...revoked }), /approval-evidence/);
  assert.equal(buildDispatchApprovalProjection({ authority: 'missing' }).hasApprovalHistory, false);
});

test('no receipts gives a plain empty message and hides actions', async () => {
  const h = harness(async () => response({ receipts: [], audit: [] }));
  await h.run();
  assert.match(h.document.querySelector('[role=status]').textContent, /This prompt hasn't been approved yet, so there's nothing to revoke\./);
  assert.equal(h.document.querySelector('.mt-modal-actions').hidden, true);
  h.dom.window.close();
});

test('receipts are readable; audit is collapsed; preview and desktop revocation preserve the contract', async () => {
  const requests = [], nativeCalls = [];
  const graph = { receiptIds: [receipt.id], digest: 'digest',
    unlaunched: [{ number: '42', title: 'Queued task', active: true }, { number: '43', title: 'Reapproved task', active: false }],
    running: [{ number: '44', title: 'Running task' }], terminal: [{ number: '45', title: 'Finished task' }] };
  const h = harness(async url => { requests.push(url); return response(url.includes('preview?') ? graph : {
    receipts: [receipt, { ...receipt, id: 'revoked-id', event_type: 'revoked' }], audit: [{ event: 'raw-audit' }],
  }); }, async args => { nativeCalls.push(args); throw new Error('Cancelled'); });
  await h.run();
  const cards = h.document.querySelector('.approval-evidence-receipts');
  assert.match(cards.textContent, /Approved by you · .+ · desktop/);
  assert.doesNotMatch(cards.textContent, /private-receipt-id|revoked-id|event_type/);
  assert.equal(cards.querySelectorAll('input').length, 1);
  assert.match(cards.textContent, /cannot be revoked again/);
  assert.equal(h.document.querySelector('details').open, false);
  const preview = button(h, 'Preview'), revoke = button(h, 'Revoke');
  assert.equal(preview.disabled, true); assert.equal(revoke.disabled, true);
  const checkbox = cards.querySelector('input');
  checkbox.checked = true; checkbox.onchange();
  assert.equal(preview.disabled, false);
  await preview.onclick();
  assert.match(requests[1], /^\/queue\/fixture\/approval-revocation-preview\?receiptIds=/);
  assert.deepEqual(JSON.parse(decodeURIComponent(requests[1].split('=')[1])), [receipt.id]);
  const text = h.document.querySelector('.approval-evidence-preview').textContent;
  for (const phrase of ['Not started yet — will go back to awaiting approval', 'Already running — keeps its status', 'Finished — stays finished; its result is unchanged', '#42 · Queued task', 'Approved again separately']) assert.ok(text.includes(phrase));
  assert.equal(revoke.disabled, false);
  await revoke.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(nativeCalls[0])), { action: 'revoke', project: 'fixture', receiptIds: [receipt.id], previewDigest: 'digest' });
  assert.equal(revoke.disabled, true);
  assert.match(h.document.querySelector('[role=status]').textContent, /not completed.*Cancelled/);
  h.dom.window.close();
});

test('browser-only window explains why revocation is disabled after preview', async () => {
  const h = harness(async url => response(url.includes('preview?')
    ? { receiptIds: [receipt.id], digest: 'digest', unlaunched: [], running: [], terminal: [] }
    : { receipts: [receipt], audit: [] }));
  await h.run();
  const checkbox = h.document.querySelector('input'); checkbox.checked = true; checkbox.onchange();
  await button(h, 'Preview').onclick();
  assert.equal(button(h, 'Revoke').disabled, true);
  assert.match(h.document.querySelector('#approval-evidence-revoke-reason').textContent, /Orbit desktop app/);
  h.dom.window.close();
});

test('loading, errors and a changed selection cannot enable stale revocation', async () => {
  let finish;
  const h = harness(() => new Promise(resolve => { finish = resolve; }), async () => {});
  const loading = h.run();
  assert.match(h.document.querySelector('[role=status]').textContent, /Loading approval history/);
  finish(response({ receipts: [receipt], audit: [] })); await loading;
  const checkbox = h.document.querySelector('input'); checkbox.checked = true; checkbox.onchange();
  const pending = button(h, 'Preview').onclick();
  checkbox.checked = false; checkbox.onchange();
  finish(response({ receiptIds: [receipt.id], digest: 'stale', unlaunched: [], running: [], terminal: [] }));
  await pending;
  assert.equal(button(h, 'Revoke').disabled, true);
  assert.equal(h.document.querySelector('.approval-evidence-preview').textContent, '');
  h.dom.window.close();
  const error = harness(async () => { throw new Error('Offline'); });
  await error.run();
  assert.match(error.document.querySelector('[role=status]').textContent, /Could not load approval history: Offline/);
  error.dom.window.close();
});
