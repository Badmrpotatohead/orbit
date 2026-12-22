import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const routes = readFileSync(path.join(root, 'src/routes/queue.js'), 'utf8');
const pipeline = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboard = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

test('approved dependency holds retain approval through every approval route', () => {
  assert.match(routes, /_gateApprovalOnDependencies\(refreshed, \{ preApproved: true \}\)/);
  assert.match(routes, /_gateApprovalOnDependencies\(entry, \{ preApproved: true, deferEmit: true \}\)/);
  assert.match(routes, /preApproved: options\.preApproved === true \|\| Number\(entry\.pre_approved\) === 1/);
  assert.match(routes, /reason: 'depends_on'/);
  assert.match(routes, /reason: 'no_execution_slot'/);
});

test('approved holds display a reason and never reuse the Launchpad approval affordance', () => {
  assert.match(pipeline, /Held \(approved\) —/);
  assert.match(pipeline, /No execution slot available/);
  assert.match(pipeline, /approvalReceiptRepair: hasQueueRow && awaitingApproval && _rpHeldForApprovalReceipt\(item\)/);
  assert.match(pipeline, /const _basicActionHtml = _cardActionBtns/);
  assert.doesNotMatch(pipeline, /const _basicWaitingPreApprovalHtml =/);
  assert.doesNotMatch(pipeline, /_basicApproveHtml = \([^\n]*item\.status === 'waiting'/);
  assert.match(dashboard, /info\.preApproved \? info\.heldLabel : info\.blockingLabel/);
});
