import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import {
  buildNeedsYouSummary,
  createNeedsYouSummaryCache,
} from '../src/needs-you-summary-cache.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function needsYouClientSource() {
  const start = dashboard.indexOf('function _needsYouIsSummaryOwner()');
  const end = dashboard.indexOf('function openNeedsYou()', start);
  assert.notEqual(start, -1, 'Needs You summary ownership helper must exist');
  assert.notEqual(end, -1, 'Needs You refresh source boundary must exist');
  return dashboard.slice(start, end);
}

function createDocument({ ownsSummary }) {
  const requests = [];
  const context = vm.createContext({
    _needsYouCoverage: {},
    _needsYouDismissedItems: [],
    _needsYouItems: [],
    _needsYouReferenceItems: [],
    _needsYouSelected: new Set(),
    _needsYouSetBadge() {},
    _needsYouRender() {},
    _rpPipelineSurfaceIsActive: () => ownsSummary,
    document: { getElementById: () => null },
    esc: value => String(value),
    fetch: async endpoint => {
      requests.push(endpoint);
      return {
        ok: true,
        statusText: 'OK',
        json: async () => ({ ok: true, count: 4, countIsComplete: false }),
      };
    },
    showToast() {},
  });
  vm.runInContext(needsYouClientSource(), context);
  return { context, requests };
}

test('#6623 main and Apollo documents have one closed summary owner and zero full inventory requests', async () => {
  const main = createDocument({ ownsSummary: true });
  const apollo = createDocument({ ownsSummary: false });

  await Promise.all([
    main.context.needsYouRefresh(),
    apollo.context.needsYouRefresh(),
  ]);

  const requests = [...main.requests, ...apollo.requests];
  assert.deepEqual(requests, ['/api/needs-you/summary']);
  assert.equal(requests.filter(path => path === '/api/needs-you').length, 0);
});

test('#6623 an explicitly opened Needs You panel still receives the full inventory', async () => {
  const main = createDocument({ ownsSummary: true });
  await main.context.needsYouRefresh({ full: true, showErrors: true });
  assert.deepEqual(main.requests, ['/api/needs-you']);
});

test('#6623 summary cache is shared, bounded, force-refreshable, and preserves partial coverage', () => {
  let now = 1_000;
  const cache = createNeedsYouSummaryCache({ ttlMs: 30_000, now: () => now });
  const summary = cache.write({
    ok: true,
    count: 48,
    countIsComplete: false,
    items: Array.from({ length: 10_000 }, (_, index) => ({ index, payload: 'x'.repeat(100) })),
    inspectionErrors: [{ project: 'one' }],
    inspectionPendingProjects: [{ project: 'two' }],
    skippedProjects: [{ project: 'three' }],
    generatedAt: 'stable-generation',
  });

  assert.deepEqual(summary, {
    ok: true,
    count: 48,
    countIsComplete: false,
    coverageIssueCount: 2,
    skippedProjectCount: 1,
    generatedAt: 'stable-generation',
    cached: false,
  });
  assert.equal('items' in summary, false);
  assert.equal(cache.read().cached, true);
  assert.equal(cache.read({ force: true }), null);
  now += 30_000;
  assert.equal(cache.read(), null);
});

test('#6623 server and poll lifecycle use the summary route while closed', () => {
  assert.match(server, /app\.get\('\/api\/needs-you\/summary'[\s\S]*?_needsYouSummaryCache\.read/);
  assert.match(server, /summaryOnly[\s\S]*?_needsYouSummaryCache\.write\(response\.body\)/);
  assert.match(dashboard, /if \(_needsYouIsSummaryOwner\(\)\) needsYouRefresh\(\)/);
  assert.match(dashboard, /_needsYouIsSummaryOwner\(\) \|\| _needsYouPanelIsOpen\(\)/);
  assert.match(dashboard, /_refreshOperatorErrorFeed[\s\S]*?_rpPipelineSurfaceIsActive\(\)/);
  assert.equal('items' in buildNeedsYouSummary({ count: 1, items: [{ huge: true }] }), false);
});
