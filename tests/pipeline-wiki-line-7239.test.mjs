import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escJsAttr(s) {
  return String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function loadWikiLineFns(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const win = dom.window;
  win.esc = esc;
  win.escJsAttr = escJsAttr;
  win.safeFetch = fetchImpl;
  const cacheKeyStart = pipelineSource.indexOf('function _rpPromptContentCacheKey(');
  const cacheKeyEnd = pipelineSource.indexOf('\n}\n', cacheKeyStart) + 3;
  const wikiStart = pipelineSource.indexOf('var _rpWikiSummaryCache = new Map()');
  const wikiEnd = pipelineSource.indexOf('window.rpPipelineToggleFullPrompt');
  assert.notEqual(cacheKeyStart, -1);
  assert.notEqual(wikiStart, -1);
  assert.notEqual(wikiEnd, -1);
  win.eval(pipelineSource.slice(cacheKeyStart, cacheKeyEnd));
  win.eval(pipelineSource.slice(wikiStart, wikiEnd));
  return win;
}

const item = (id, project = 'orbit') => ({ id: `orbit-${id}`, queueRowId: id, project });

test('four Wiki line states render from seeded instrumentation metadata', () => {
  const win = loadWikiLineFns(async () => null);
  assert.equal(win._rpWikiLineText({ briefing_mode: 'off' }), 'Wiki: off (pilot)');
  assert.equal(win._rpWikiLineText({ briefing_mode: 'unavailable' }), 'Wiki: unavailable');
  assert.equal(win._rpWikiLineText({ degraded: true, briefing_mode: 'on' }), 'Wiki: unavailable');
  assert.equal(win._rpWikiLineText(null), 'Wiki: unavailable');
  assert.equal(win._rpWikiLineText({ briefing_mode: 'on', shown_finding_ids: [] }), 'Wiki: nothing matched');
  assert.equal(
    win._rpWikiLineText({ briefing_mode: 'on', shown_finding_ids: ['a', 'b'], cited_finding_ids: ['a'], recorded_finding_ids: [] }),
    'Wiki: shown 2 · cited 1 · recorded 0',
  );
});

test('expanding a card triggers exactly one instrumentation request for that run, even across repeated expands', async () => {
  const calls = [];
  const win = loadWikiLineFns(async (url) => {
    calls.push(url);
    return { briefing_mode: 'on', shown_finding_ids: ['f1'], cited_finding_ids: [], recorded_finding_ids: [] };
  });
  const doc = win.document;
  const it = item(42);
  const container = doc.createElement('div');
  container.id = `rp-pl-wiki-${it.id}`;
  doc.body.appendChild(container);

  win._rpFetchWikiSummary(it);
  win._rpFetchWikiSummary(it); // still in flight — must not issue a second request
  await Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());
  win._rpFetchWikiSummary(it); // already cached — must not re-fetch

  assert.deepEqual(calls, ['/api/findings/orbit/runs/42/instrumentation']);
  assert.match(container.innerHTML, /Wiki: shown 1/);
});

test('a fetch failure renders the unavailable state instead of leaving the line blank forever', async () => {
  const win = loadWikiLineFns(async () => { throw new Error('network down'); });
  const doc = win.document;
  const it = item(43);
  const container = doc.createElement('div');
  container.id = `rp-pl-wiki-${it.id}`;
  doc.body.appendChild(container);

  win._rpFetchWikiSummary(it);
  await Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());

  assert.match(container.innerHTML, /Wiki: unavailable/);
});

test('building a card\'s Wiki container costs zero requests — collapsed render never fetches', () => {
  const win = loadWikiLineFns(async () => { throw new Error('collapsed render must never fetch'); });
  const it = item(44);
  const html = win._rpWikiLineHtml(it); // building the (initially-hidden) container, as every render does
  assert.match(html, /id="rp-pl-wiki-orbit-44"/);
  assert.equal(html.includes('Wiki:'), false, 'no line is shown until the card is expanded and fetched');
});

test('the coordinator card variant is skipped and the collapsed-card path never renders a Wiki container', () => {
  const win = loadWikiLineFns(async () => ({}));
  assert.equal(win._rpWikiLineHtml({ id: 'x', _isCoordinator: true }), '');
  assert.equal(win._rpWikiLineHtml(null), '');
});

test('the pipeline poll/refresh function never fetches findings/wiki data', () => {
  const start = pipelineSource.indexOf('function rpPipelineRefresh(');
  assert.notEqual(start, -1, 'rpPipelineRefresh must exist');
  const end = pipelineSource.indexOf('\nfunction ', start + 10);
  const body = pipelineSource.slice(start, end === -1 ? undefined : end);
  assert.doesNotMatch(body, /\/api\/findings/);
  assert.doesNotMatch(body, /_rpFetchWikiSummary/);
});

test('the Wiki line is only wired into the expanded-only sections of the run card, never the collapsed header', () => {
  const cardStart = pipelineSource.indexOf('function _rpCardHtml(');
  const cardEnd = pipelineSource.indexOf('\nfunction ', cardStart + 10);
  const cardBody = pipelineSource.slice(cardStart, cardEnd === -1 ? undefined : cardEnd);
  const wikiCalls = cardBody.match(/\$\{_rpWikiLineHtml\(item\)\}/g) || [];
  assert.ok(wikiCalls.length >= 1, 'expected at least one _rpWikiLineHtml(item) call inside the card render');
  let searchFrom = 0;
  for (const marker of wikiCalls) {
    const idx = cardBody.indexOf(marker, searchFrom);
    const lastExpandMarker = cardBody.lastIndexOf('rp-pipeline-expand', idx);
    assert.notEqual(lastExpandMarker, -1, 'each _rpWikiLineHtml call must sit inside the expand-only block');
    searchFrom = idx + marker.length;
  }
});
