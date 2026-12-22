import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const filterStart = dashboard.indexOf('function _auditCanonicalStatus(');
const filterEnd = dashboard.indexOf('function _auditTabCounts', filterStart);
const dismissStart = dashboard.indexOf('async function auditDismissAll()');
const dismissEnd = dashboard.indexOf('function _updateAuditBadge', dismissStart);

assert.ok(filterStart >= 0 && filterEnd > filterStart, 'audit filtering helpers must be extractable');
assert.ok(dismissStart >= 0 && dismissEnd > dismissStart, 'audit dismiss handler must be extractable');

function createHarness({ rows, filter = 'open', project = 'all', search = '', severity = null } = {}) {
  const requests = [];
  const toasts = [];
  const context = vm.createContext({
    console,
    Promise,
    _auditFilter: filter,
    _auditProjectFilter: project,
    _auditSearch: search,
    _auditSeverityFilter: severity,
    _auditDeriveSeverity: (row) => row.severity || 'medium',
    _auditDisplayLabel: (row) => row.audit_number || '',
    _auditData: rows || [],
    showToast: (message) => toasts.push(message),
    _refreshAuditList: () => {},
    _refreshAuditBadge: () => {},
  });
  vm.runInContext(dashboard.slice(filterStart, filterEnd), context);
  vm.runInContext(dashboard.slice(dismissStart, dismissEnd), context);
  context._auditFilter = filter;
  context._auditProjectFilter = project;
  context._auditSearch = search;
  context._auditSeverityFilter = severity;
  context._auditData = rows || [];
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true };
  };
  return { context, requests, toasts };
}

test('dismissAll uses the rendered resolved rows and only loaded page rows', async () => {
  const h = createHarness({
    rows: [
      { id: 11, status: 'new', disposition: 'resolved', project_slug: 'orbit', title: 'Resolved one' },
      { id: 12, status: 'new', disposition: 'resolved', project_slug: 'orbit', title: 'Resolved two' },
      { id: 13, status: 'new', disposition: 'pending', project_slug: 'orbit', title: 'Loaded page row' },
    ],
  });

  await h.context.auditDismissAll();

  assert.deepEqual(h.requests.map((request) => request.url).sort(), [
    '/audits/11/dismiss',
    '/audits/12/dismiss',
    '/audits/13/dismiss',
  ]);
  assert.deepEqual(h.requests.map((request) => request.options.method), ['POST', 'POST', 'POST']);
  assert.deepEqual(h.toasts, ['Dismissed 3 visible audits']);
  assert.match(dashboard, /Dismiss visible audits \(' \+ dismissCount \+ '\)/);
});

test('canonical status is used by both list filtering and dismiss selection', async () => {
  const h = createHarness({
    rows: [
      { id: 21, status: 'fix_shipped', project_slug: 'orbit' },
      { id: 22, status: 'fix_queued', project_slug: 'orbit' },
      { id: 23, status: 'new', project_slug: 'orbit' },
    ],
  });

  assert.deepEqual(h.context._auditVisibleAudits(h.context._auditData).map((row) => row.id), [23]);
  assert.deepEqual(h.context._auditDismissableAudits(h.context._auditData).map((row) => row.id), [23]);
  await h.context.auditDismissAll();
  assert.deepEqual(h.requests.map((request) => request.url), ['/audits/23/dismiss']);
  assert.doesNotMatch(dashboard.slice(dismissStart, dismissEnd), /a\.status\s*===\s*['"]new['"]/);
});

test('project and search filters narrow dismissals exactly as they narrow the list', async () => {
  const h = createHarness({
    project: 'alpha',
    search: 'needle',
    rows: [
      { id: 31, status: 'new', project_slug: 'alpha', title: 'Needle in alpha' },
      { id: 32, status: 'new', project_slug: 'beta', title: 'Needle in beta' },
      { id: 33, status: 'new', project_slug: 'alpha', title: 'Different alpha audit' },
      { id: 34, status: 'reviewed', project_slug: 'alpha', title: 'Needle reviewed' },
    ],
  });

  assert.deepEqual(h.context._auditVisibleAudits(h.context._auditData).map((row) => row.id), [31]);
  await h.context.auditDismissAll();
  assert.deepEqual(h.requests.map((request) => request.url), ['/audits/31/dismiss']);
  assert.deepEqual(h.toasts, ['Dismissed 1 visible audit']);
});

test('empty-state toast explains why visible cards are not dismissable', async () => {
  const h = createHarness({
    filter: 'reviewed',
    rows: [{ id: 41, status: 'fix_shipped', project_slug: 'orbit', title: 'Already reviewed' }],
  });

  await h.context.auditDismissAll();

  assert.deepEqual(h.requests, []);
  assert.equal(h.toasts.length, 1);
  assert.match(h.toasts[0], /No visible open audits to dismiss/);
  assert.match(h.toasts[0], /already reviewed or dismissed/);
  assert.notEqual(h.toasts[0], 'No open audits to dismiss');
});

test('bare no-open toast is reserved for a genuinely empty visible list', async () => {
  const h = createHarness({ rows: [] });

  await h.context.auditDismissAll();

  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.toasts, ['No open audits to dismiss']);
});
