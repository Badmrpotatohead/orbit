// Lane F guard (performance recovery): the request handlers the stall detector
// named after the spawn fix must stay bounded. Measured basis (2026-08-25
// live): POST /mcp-v2 blocked 7.9s inside orbit_get_completions' budget-fit
// loop (a full pretty-print re-serialization of the whole entry array per
// candidate level AND per dropped tail entry); /api/integrity-flags served an
// unbounded table scan (300-620ms flush blocks); /queue/:project accepted an
// uncapped caller-controlled limit.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mcpSource = readFileSync(path.join(root, 'src', 'mcp-server.js'), 'utf8');
const queueSource = readFileSync(path.join(root, 'src', 'queue.js'), 'utf8');
const routesQueueSource = readFileSync(path.join(root, 'src', 'routes', 'queue.js'), 'utf8');

function extractConst(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${marker} must exist`);
  const open = source.indexOf('{', start);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(start, cursor + 1); // include trailing ';' terminator region
}

function budgetHarness({ budget, entries }) {
  const context = {
    number: null,
    total: entries.length,
    nextNumber: entries.length + 1,
    _RESULT_BUDGET: budget,
    JSON,
    Infinity,
    measureCalls: 0,
  };
  vm.createContext(context);
  const script = [
    // Instrumented exact measure: counts full-array serializations.
    'const _measure = (list) => { measureCalls += 1; return JSON.stringify({ showing: list.length, total, nextNumber, entries: list }, null, 2).length; };',
    extractConst(mcpSource, 'const _trimEntryNotes'),
    extractConst(mcpSource, 'const _fitToBudget'),
    'this._fit = _fitToBudget;',
  ].join('\n');
  vm.runInContext(script, context);
  return { context, fit: list => context._fit(list) };
}

function richEntries(count, noteChars) {
  return Array.from({ length: count }, (_, i) => ({
    number: String(1000 + i),
    description: `entry ${i}`,
    notes: 'n'.repeat(noteChars),
    displaySummary: 's'.repeat(Math.floor(noteChars / 2)),
    fieldNotes: { text: 't'.repeat(Math.floor(noteChars / 2)), authorType: 'agent' },
  }));
}

test('budget-fit stays under budget and correct across trim and drop paths', () => {
  const entries = richEntries(50, 8000);
  // Roomy budget: untouched.
  const roomy = budgetHarness({ budget: 50_000_000, entries });
  const fullResult = roomy.fit(entries);
  assert.equal(fullResult.entries.length, 50);
  assert.equal(fullResult.notesLimit, Infinity);
  // Tight budget forcing note trim.
  const trimmy = budgetHarness({ budget: 400_000, entries });
  const trimmed = trimmy.fit(entries);
  assert.ok(Number.isFinite(trimmed.notesLimit), 'tight budget must trim notes');
  assert.equal(trimmed.dropped, 0);
  // Brutal budget forcing entry drops (50 fully-stripped entries need ~8KB).
  const brutal = budgetHarness({ budget: 3_000, entries });
  const droppedResult = brutal.fit(entries);
  assert.ok(droppedResult.dropped > 0, 'brutal budget must drop entries');
  assert.ok(droppedResult.entries.length >= 1);
  const finalSize = JSON.stringify({ showing: droppedResult.entries.length, total: 50, nextNumber: 51, entries: droppedResult.entries }, null, 2).length;
  assert.ok(finalSize <= 3_000, `final payload ${finalSize} must fit the budget`);
});

test('budget-fit performs O(1) full-array serializations, not one per level or per dropped entry', () => {
  const entries = richEntries(60, 8000);
  const brutal = budgetHarness({ budget: 3_000, entries });
  const result = brutal.fit(entries);
  assert.ok(result.dropped > 30, `expected a deep drop path, got ${result.dropped}`);
  // Pre-fix this path performed 5 level measures + ~one measure per dropped
  // entry (≈40+ full-array serializations). Estimate-first sizing needs the
  // initial measure, at most one verify per level, and a couple of backstops.
  assert.ok(brutal.context.measureCalls <= 8,
    `full-array measures must stay O(1); observed ${brutal.context.measureCalls}`);
});

test('open integrity flags read is bounded with an honest total', () => {
  assert.match(queueSource, /OPEN_INTEGRITY_FLAGS_MAX_ROWS = 500/);
  const fn = queueSource.slice(
    queueSource.indexOf('export function getOpenIntegrityFlags'),
    queueSource.indexOf('Open + resolved integrity flags for a single queue row'),
  );
  assert.match(fn, /LIMIT \$\{OPEN_INTEGRITY_FLAGS_MAX_ROWS\}/);
  assert.match(fn, /SELECT COUNT\(\*\) AS n FROM integrity_flags WHERE resolved_at IS NULL/);
  assert.match(fn, /truncated = \{ shown: rows\.length/);
});

test('tools/list memoizes the profile-filtered catalog (#6658)', () => {
  const handler = mcpSource.slice(
    mcpSource.indexOf('server.setRequestHandler(ListToolsRequestSchema'),
    mcpSource.indexOf('server.setRequestHandler(CallToolRequestSchema'),
  );
  assert.match(handler, /_toolProfileListCache\.get\(_toolProfileKey\)/);
  // The key covers every input that changes the filter output.
  for (const flag of ['g1', 'c1', 'r1', 'a1', 'n\\$\\{registeredTools\\.length\\}']) {
    assert.match(handler, new RegExp(flag));
  }
  // Cache identity check guards against a rebuilt tool array.
  assert.match(handler, /_cachedProfile\.source === registeredTools/);
  // The store happens AFTER the agent-profile filter so a1 keys cache the
  // reduced list, not the full catalog.
  const storeIndex = handler.indexOf('_toolProfileListCache.set');
  const agentFilterIndex = handler.indexOf('filterToolsForAgent(');
  assert.ok(agentFilterIndex >= 0 && storeIndex > agentFilterIndex, 'cache store must follow the agent filter');
});

test('shipping-health reads a bounded recent window per project and yields (#6668)', () => {
  const handler = routesQueueSource.slice(
    routesQueueSource.indexOf('SHIPPING_HEALTH_HISTORY_LIMIT'),
    routesQueueSource.indexOf('recantMetrics: getVerdictRecantMetrics'),
  );
  assert.ok(handler.length > 0);
  // Measured 60.8s event-loop block: unbounded full-history reads (live +
  // archive UNION) for every project, synchronously.
  assert.match(routesQueueSource, /SHIPPING_HEALTH_HISTORY_LIMIT = 200/);
  assert.match(handler, /getQueueHistory\(slug, \{ limit: SHIPPING_HEALTH_HISTORY_LIMIT \}\)/);
  assert.doesNotMatch(handler, /getQueueHistory\(slug\)/);
  const yields = handler.match(/setImmediate\(resolve\)/g) || [];
  assert.ok(yields.length >= 2, 'both per-project loops must yield');
});

test('/queue/:project caps the caller-controlled limit', () => {
  const handler = routesQueueSource.slice(
    routesQueueSource.indexOf("app.get('/queue/:project'"),
    routesQueueSource.indexOf('getQueueHistory(slug, { limit })'),
  );
  assert.match(handler, /QUEUE_PROJECT_MAX_LIMIT = 500/);
  assert.match(handler, /Math\.min\(requestedLimit, QUEUE_PROJECT_MAX_LIMIT\)/);
});
