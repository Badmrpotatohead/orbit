import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { buildApiUsageNodePage, _summarizeApiUsage } from '../src/api-usage-summary.js';
import { DEFAULT_API_PRICING } from '../src/config.js';
import { validateWorkspaceOperation, createWorkspaceMcpDispatcher } from '../src/routes/workspace-node-operations.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
const moduleSource = readFileSync(new URL('../src/modules/api-usage-nodes.js', import.meta.url), 'utf8');
const runtime = vm.createContext({});
vm.runInContext(moduleSource, runtime);
const nodes = runtime.OrbitApiUsageNodes;
const until = 1800000000000, since = until - 86400000, prevSince = since - 86400000;
const bounds = { until, since, prevSince, days: 1, provider: 'all' };
const base = { ts: since + 1000, provider: 'openai', model: 'gpt-6.1-sol', call_type: 'same-label',
  prompt_tokens: 1000, completion_tokens: 200, billing_source: 'byok', cost_usd: null };
function ledger(rows) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE api_usage (id INTEGER PRIMARY KEY, ts INTEGER, provider TEXT, model TEXT,
    call_type TEXT, agent TEXT, session_id TEXT, task_id TEXT, billing_source TEXT,
    prompt_tokens INTEGER, completion_tokens INTEGER, cache_read_input_tokens INTEGER,
    cost_usd REAL, imputed_usd REAL, usage_source TEXT)`);
  const fields = ['id','ts','provider','model','call_type','agent','session_id','task_id','billing_source',
    'prompt_tokens','completion_tokens','cache_read_input_tokens','cost_usd','imputed_usd','usage_source'];
  const insert = db.prepare(`INSERT INTO api_usage (${fields}) VALUES (${fields.map(() => '?')})`);
  rows.forEach((row, index) => insert.run(...fields.map(key => key === 'id' ? row.id || index + 1 : row[key] ?? null)));
  return db;
}
function page(rows, options = {}) {
  const db = ledger(rows);
  try { return buildApiUsageNodePage(db, { ...bounds, pricing: DEFAULT_API_PRICING, ...options }); }
  finally { db.close(); }
}
const contribution = (nodeId, pages, extra = {}) => ({ nodeId, nodeLabel: 'same node label', pages, ...extra });

test('native mirrored observations deduplicate; same-label distinct calls on same and different nodes survive', () => {
  const first = page([{ ...base, id: 1, cost_usd: 0 }, { ...base, id: 2, cost_usd: 2 }]);
  const second = page([{ ...base, id: 1, cost_usd: null }, { ...base, id: 2, billing_source: 'subscription', cost_usd: 0, imputed_usd: 3 }]);
  const result = nodes.aggregate([contribution('a', [first, first]), contribution('b', [second])], bounds);
  assert.equal(result.totals.calls, 4);
  assert.equal(result.totals.prompt_tokens, 4000);
  assert.equal(result.totals.actual_cost_usd, 2);
  assert.equal(result.totals.actual_cost_calls, 3); // a real zero differs from null evidence
  assert.equal(result.by_call_type.find(row => row.billing_source === 'subscription').estimated_cost_usd, 3);
  assert.equal(result.by_call_type.find(row => row.billing_source === 'subscription').actual_cost_usd, 0);
  for (const key of ['calls', 'prompt_tokens', 'completion_tokens', 'estimated_cost_usd', 'actual_cost_usd', 'actual_cost_calls']) {
    for (const group of ['daily', 'byProvider', 'by_call_type']) {
      assert.ok(Math.abs(result[group].reduce((sum, row) => sum + row[key], 0) - result.totals[key]) < 1e-10, `${group} agrees for ${key}`);
    }
  }
});

test('session/task observations without per-event provenance are disclosed and never guessed or combined', () => {
  const data = page([{ ...base, session_id: 'moved-session' }, { ...base, task_id: 'same-task' }, { ...base }]);
  assert.equal(data.excluded, 2);
  assert.equal(data.records.length, 1);
  assert.ok(!JSON.stringify(data).includes('moved-session'));
  const result = nodes.aggregate([contribution('a', [data])], bounds);
  assert.equal(result.totals.calls, 1);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.nodes[0].excluded, 2);
});

test('provider, current and comparison dates use one snapshot; historical costs equal the accounting owner', () => {
  const rows = [{ ...base }, { ...base, provider: 'anthropic' }, { ...base, ts: until },
    { ...base, ts: prevSince - 1 }, { ...base, ts: since - 1 },
    { ...base, ts: since + 2000, model: 'deepseek-v4-pro', provider: 'deepseek' }];
  const data = page(rows);
  const result = nodes.aggregate([contribution('a', [data])], bounds);
  const expected = _summarizeApiUsage(rows.filter(row => row.ts >= since && row.ts < until), DEFAULT_API_PRICING, 1,
    since, until, rows.filter(row => row.ts >= prevSince && row.ts < since));
  assert.equal(result.totals.calls, 3);
  assert.equal(result.totals.estimated_cost_usd, expected.totals.estimated_cost_usd);
  assert.equal(result.delta.previous_estimated_cost_usd, expected.delta.previous_estimated_cost_usd);
  const filtered = page(rows, { provider: 'openai' });
  assert.ok(filtered.records.every(row => row.provider === 'openai'));
  const selected = nodes.aggregate([contribution('a', [filtered])], { ...bounds, provider: 'openai' });
  assert.equal(selected.totals.calls, 1);
  assert.equal(selected.byProvider.length, 1);
  assert.equal(selected.by_call_type.reduce((sum, row) => sum + row.calls, 0), 1);
});

test('paging is bounded, includes previous history, excludes token-unknown counts, and stays below gateway cap', () => {
  const rows = Array.from({ length: 501 }, (_, i) => ({ ...base, id: i + 1,
    call_type: 'long-call-type-'.repeat(20), model: 'long-model-'.repeat(20),
    usage_source: i === 0 ? 'unsupported_estimation' : 'reported' }));
  const first = page(rows);
  assert.equal(first.records.length, 500);
  assert.equal(first.more, true);
  assert.equal(first.next, 500);
  assert.equal(first.records[0].metrics.prompt_tokens, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 1024 * 1024);
  assert.equal(page(rows, { after: first.next }).records.length, 1);
});

test('fake transports expose offline, stale, denied, partial and bounded contributions without cached history', async () => {
  const data = page([{ ...base }]);
  const fixture = [{ nodeId: 'a', online: true }, { nodeId: 'b', online: false },
    { nodeId: 'c', syncState: { stale: true } }, { nodeId: 'd', online: true }, { nodeId: 'e', online: true }];
  let requests = 0;
  const result = await nodes.load({ days: 1, range: '1d', provider: 'all', until,
    fetchRoster: async () => ({ ok: true, nodes: fixture }),
    requestPage: async node => {
      requests += 1;
      if (node.nodeId === 'd') throw new Error('controller denied');
      if (node.nodeId === 'e') return { ...data, more: true, next: requests + 100 };
      return data;
    } });
  assert.equal(result.totals.calls, 2);
  assert.deepEqual(Array.from(result.coverage.nodes, row => row.status), ['available', 'offline', 'stale', 'unavailable', 'limited']);
  assert.equal(result.coverage.complete, false);
  assert.equal(requests, 10);
  const unknown = await nodes.load({ days: 1, range: '1d', provider: 'all', until,
    fetchRoster: async () => ({ ok: true, nodes: [{ nodeId: 'x' }] }),
    requestPage: async () => { throw new Error('not available'); } });
  assert.equal(unknown.totals.actual_cost_calls, 0);
  assert.equal(unknown.coverage.nodes[0].status, 'unavailable');
  await assert.rejects(nodes.load({ days: 1, range: '1d', provider: 'all', until,
    fetchRoster: async () => ({ ok: false, nodes: [] }), requestPage: async () => data }), /inventory/);
});

test('old filter/window responses and revoked scope cannot publish', async () => {
  const data = page([{ ...base }]);
  const mismatch = await nodes.load({ days: 1, range: '1d', provider: 'openai', until,
    fetchRoster: async () => ({ ok: true, nodes: [{ nodeId: 'a' }] }), requestPage: async () => data });
  assert.equal(mismatch.totals.calls, 0);
  assert.equal(mismatch.coverage.nodes[0].status, 'unavailable');
  let current = true;
  await assert.rejects(nodes.load({ days: 1, range: '1d', provider: 'all', until,
    fetchRoster: async () => ({ ok: true, nodes: [{ nodeId: 'a' }] }), isCurrent: () => current,
    requestPage: async () => { current = false; return data; } }), /scope changed/);
});

test('only the finite read route is permitted, and invalid account delegation cannot reach its ledger', async () => {
  assert.ok(validateWorkspaceOperation({ method: 'GET', path: '/api/devtools/api-usage/node-page' }));
  assert.equal(validateWorkspaceOperation({ method: 'POST', path: '/api/devtools/api-usage/node-page' }), null);
  assert.equal(validateWorkspaceOperation({ method: 'GET', path: '/api/devtools/api-usage' }), null);
  let dispatched = false;
  const dispatcher = createWorkspaceMcpDispatcher({ verifyDelegation: () => false,
    dispatchLocal: async () => { dispatched = true; } });
  const result = await dispatcher('orbit_workspace_operation', { method: 'GET', path: '/api/devtools/api-usage/node-page' }, {}, { origin: 'relay' });
  assert.equal(result.isError, true);
  assert.equal(dispatched, false);
});

const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const apiSource = html.slice(html.indexOf('var _dtApiCostsExpanded ='), html.indexOf('// ── Sivants Model Switcher'));
function ui() {
  const context = vm.createContext({ document: { getElementById: () => null }, window: { OrbitApiUsageNodes: nodes },
    esc: text => String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    URLSearchParams, userSafeErrorMessage: error => error.message });
  vm.runInContext(apiSource, context);
  return context;
}

test('compact top-line values preserve exact accessible totals and carry unit-boundary rounding', () => {
  const context = ui();
  for (const [count, expected] of [[1578071588, '1.58B'], [81145592, '81.15M'], [999999, '1M'],
    [999999999, '1B'], [1000, '1K'], [1250, '1.25K'], [123, '123'], [0, '0']]) {
    assert.equal(context.dtApiCostsCompactTokens(count), expected);
  }
  const fragment = new JSDOM(context.dtApiCostsTokenSummary(1578071588)).window.document;
  assert.equal(fragment.querySelector('span').textContent, '1.58B');
  assert.equal(fragment.querySelector('span').title, '1,578,071,588');
  assert.equal(fragment.querySelector('span').getAttribute('aria-label'), '1,578,071,588 tokens');
});

test('static narrow/wide and theme fixtures preserve complete monetary and table values with responsive reflow', () => {
  const context = ui();
  const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
  const data = { totals: { calls: 2, prompt_tokens: 1578071588, completion_tokens: 81145592,
    actual_cost_calls: 1, actual_cost_usd: 123456.78, estimated_cost_usd: 234567.89 },
    by_call_type: [{ call_type: 'long-model-call-type-'.repeat(12), calls: 1, prompt_tokens: 1578071588,
      completion_tokens: 81145592, actual_cost_calls: 1, actual_cost_usd: 123456.78, estimated_cost_usd: 234567.89 },
    { call_type: 'projected-only', calls: 1, estimated_cost_usd: 1.25, actual_cost_calls: 0 }], byProvider: [], daily: [] };
  for (const width of [280, 320, 450, 900]) for (const theme of ['light', 'dark']) {
    const document = new JSDOM(`<div class="dt-api-usage" data-theme="${theme}" style="width:${width}px">${context.dtApiCostsRenderData(data)}</div>`).window.document;
    assert.equal(document.querySelector('.dt-api-summary').textContent.includes('1.58B'), true);
    assert.equal(document.querySelectorAll('.dt-api-row-cost').length, 2);
    assert.match(document.querySelector('.dt-api-row-cost').textContent, /123,456\.78 actual/);
    assert.match(document.querySelector('.dt-api-row-cost').textContent, /234,567\.89 projected/);
    assert.equal(document.querySelector('[data-label="Tokens In"]').textContent, '1,578,071,588');
    assert.match(document.querySelectorAll('.dt-api-row-cost')[1].textContent, /1\.25 projected/);
  }
  // Static fallback: these are layout constraints, not measured browser geometry.
  assert.match(css, /@container dt-api-usage \(max-width: 520px\)/);
  assert.match(css, /\.dt-api-table-scroll \.dt-api-row-cost \{ grid-row: 2; \}/);
  assert.match(css, /minmax\(min\(100%, 135px\), 1fr\)/);
  assert.match(css, /#dt-api-costs-body, \.dt-api-cost-card, \.dt-api-table-scroll \{ min-width: 0; max-width: 100%;/);
});

test('rapid Local / All nodes switches and late failures preserve the newest UI state', async () => {
  const context = ui();
  const deferred = [];
  context.fetch = () => new Promise((resolve, reject) => deferred.push({ resolve, reject }));
  const old = context.dtApiCostsRefresh();
  context._dtApiCostsState.scope = 'all';
  context.window.OrbitApiUsageNodes = { load: async () => ({ scope: 'all', totals: { calls: 3 } }) };
  await context.dtApiCostsRefresh();
  deferred[0].resolve({ ok: true, json: async () => ({ scope: 'local', totals: { calls: 1 } }) });
  await old;
  assert.equal(context._dtApiCostsState.scope, 'all');
  assert.equal(context._dtApiCostsState.data.totals.calls, 3);
  context._dtApiCostsState.scope = 'local';
  const olderFailure = context.dtApiCostsRefresh();
  const newer = context.dtApiCostsRefresh();
  deferred[2].resolve({ ok: true, json: async () => ({ totals: { calls: 8 } }) });
  await newer;
  deferred[1].reject(new Error('old failure'));
  await olderFailure;
  assert.equal(context._dtApiCostsState.data.totals.calls, 8);
  assert.equal(context._dtApiCostsState.error, null);
});
