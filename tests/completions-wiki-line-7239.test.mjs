import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function loadFetchFn(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const win = dom.window;
  win.safeFetch = fetchImpl;
  win._compEntryCache = new Map();
  win._updateCompFocusRail = () => { win.__railUpdates = (win.__railUpdates || 0) + 1; };
  const start = dashboard.indexOf('var _compWikiDetails = new Map()');
  const end = dashboard.indexOf('function _updateCompFocusRail(winId) {');
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  win.eval(dashboard.slice(start, end));
  return win;
}

test('the Completions detail rail fetches instrumentation exactly once per (slug, run) when a prompt is clicked', async () => {
  const calls = [];
  const win = loadFetchFn(async (url) => {
    calls.push(url);
    return { briefing_mode: 'on', shown_finding_ids: ['a'], cited_finding_ids: [], recorded_finding_ids: [] };
  });
  win._compEntryCache.set('card-1', { entry: { queueRowId: 55 }, slug: 'orbit' });

  win._fetchCompRailWikiSummary('win-1', 'card-1');
  win._fetchCompRailWikiSummary('win-1', 'card-1'); // still loading — no second request
  await Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());
  win._fetchCompRailWikiSummary('win-1', 'card-1'); // resolved and cached — no re-fetch

  assert.deepEqual(calls, ['/api/findings/orbit/runs/55/instrumentation']);
  assert.equal(win._compWikiDetails.get('orbit:55').shown_finding_ids.length, 1);
});

test('a run with no cached slug/queueRowId is a no-op (never fetches for coordinator-less/unlinked entries)', () => {
  const calls = [];
  const win = loadFetchFn(async (url) => { calls.push(url); return null; });
  win._compEntryCache.set('card-2', { entry: {}, slug: 'orbit' }); // no queueRowId
  win._fetchCompRailWikiSummary('win-1', 'card-2');
  assert.deepEqual(calls, []);
});

test('the Completions detail rail renders the Wiki line as a clickable deep link into the Wiki page, reusing the pipeline card\'s four-state text', () => {
  const railSource = dashboard.slice(dashboard.indexOf('function _renderCompFocusRail('), dashboard.indexOf('function toggleCompRailPrompt('));
  assert.match(railSource, /_compWikiDetails\.get\(wikiKey\)/);
  assert.match(railSource, /_rpWikiLineText\(wikiState\)/);
  assert.match(railSource, /onclick="wikiFocusRun\('\$\{escJsAttr\(slug\)\}', \$\{Number\(entry\.queueRowId\)\}\)"/);
  assert.match(railSource, /\$\{wikiLineHtml\}/);
});

test('the Completions click handler wires focus selection to the one-shot Wiki fetch', () => {
  assert.match(dashboard, /_compSelectFocus\('\$\{winIdEsc\}', '\$\{cardId\}'\);toggleCompletionExpand/);
  const focusFnSource = dashboard.slice(dashboard.indexOf('function _compSelectFocus('), dashboard.indexOf('function _updateCompFocusRail('));
  assert.match(focusFnSource, /_fetchCompRailWikiSummary\(winId, cardId\)/);
});
