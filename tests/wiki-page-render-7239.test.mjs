import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escJsAttr(s) {
  return String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function loadWikiRenderFns() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const win = dom.window;
  win.esc = esc;
  win.escJsAttr = escJsAttr;
  win.fmtDate = (d) => String(d || '');
  win._wikiState = new Map();
  const start = dashboard.indexOf('function _wikiGoNoGoRowHtml(');
  const end = dashboard.indexOf('function _wikiRetireFinding(');
  win.eval(dashboard.slice(start, end));
  return win;
}

test('Findings section groups by status in confirmed/lead/stale/retired order with a correct count per header', () => {
  const win = loadWikiRenderFns();
  const findings = [
    { id: 'f1', status: 'lead', assertion: 'A lead finding', kind: 'behavior', scope: 'project', brief_count: 1, cite_count: 0, evidence: [] },
    { id: 'f2', status: 'confirmed', assertion: 'A confirmed finding', kind: 'behavior', scope: 'project', brief_count: 2, cite_count: 3, evidence: [] },
    { id: 'f3', status: 'confirmed', assertion: 'Another confirmed finding', kind: 'issue', scope: 'project', brief_count: 0, cite_count: 0, evidence: [] },
    { id: 'f4', status: 'retired', assertion: 'A retired finding', kind: 'issue', scope: 'project', brief_count: 0, cite_count: 0, evidence: [], status_reason: 'no longer true' },
  ];
  const st = { findings, collapsedGroups: new Set(), expandedFindingIds: new Set(), searchQuery: '' };
  const html = win._wikiFindingsSectionHtml('ck', 'orbit', st);

  const confirmedIdx = html.indexOf('confirmed <span>(2)');
  const leadIdx = html.indexOf('lead <span>(1)');
  const staleIdx = html.indexOf('stale <span>(0)');
  const retiredIdx = html.indexOf('retired <span>(1)');
  assert.ok(confirmedIdx > -1 && leadIdx > confirmedIdx && staleIdx > leadIdx && retiredIdx > staleIdx, 'groups must render in confirmed, lead, stale, retired order');
  assert.match(html, /wiki-finding-card/);
  assert.match(html, /wiki-status-confirmed/);
  assert.match(html, /wiki-status-lead/);
  assert.match(html, /wiki-status-retired/);
  assert.match(html, /A confirmed finding/);
  assert.match(html, /No stale findings\./);
});

test('a Findings row exposes a Retire control unless the finding is already retired', () => {
  const win = loadWikiRenderFns();
  const st = { expandedFindingIds: new Set(['f2']) };
  const activeRow = win._wikiFindingRowHtml('ck', 'orbit', st, { id: 'f2', status: 'lead', assertion: 'x', evidence: [], detail: 'some detail' });
  assert.match(activeRow, /_wikiRetireFinding/);
  const retiredRow = win._wikiFindingRowHtml('ck', 'orbit', st, { id: 'f2', status: 'retired', assertion: 'x', evidence: [] });
  assert.doesNotMatch(retiredRow, /_wikiRetireFinding/);
});

test('board-style finding cards show every status and escape assertion and evidence text', () => {
  const win = loadWikiRenderFns();
  const st = { expandedFindingIds: new Set(['f']), collapsedGroups: new Set() };
  for (const status of ['confirmed', 'lead', 'stale', 'retired']) {
    const html = win._wikiFindingRowHtml('ck', 'orbit', st, { id: 'f', status, assertion: '<script>alert(1)</script>', kind: 'behavior', scope: 'project', evidence: [{ path: '<img src=x>' }] });
    assert.match(html, new RegExp(`wiki-status-${status}`));
    assert.match(html, /wiki-finding-card/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /&lt;img src=x&gt;/);
    assert.doesNotMatch(html, /<script>|<img src=x>/);
  }
});

test('search box uses existing findings route with a query and renders returned findings', async () => {
  const win = loadWikiRenderFns();
  const st = { cKey: 'ck', slug: 'orbit', findings: [], expandedFindingIds: new Set(), collapsedGroups: new Set(), el: win.document.createElement('div') };
  win._wikiState.set('ck', st);
  const html = win._wikiFindingsSectionHtml('ck', 'orbit', st);
  assert.match(html, /role="search"/);
  assert.match(html, /_wikiSearch/);
  const urls = [];
  win.safeFetch = async url => { urls.push(url); return { findings: [{ id: 'f', status: 'lead', assertion: 'Result', evidence: [] }] }; };
  win._wikiRender = () => {};
  await win._wikiSearch('ck', 'orbit', 'src/example.js');
  assert.deepEqual(urls, ['/api/findings/orbit?status=all&query=src%2Fexample.js']);
  assert.equal(st.findings[0].assertion, 'Result');
});

test('go/no-go rows render current value versus threshold with a manual row for repeated investigation', () => {
  const win = loadWikiRenderFns();
  const pilot = {
    startDate: '2026-01-01T00:00:00.000Z',
    modeCounts: { on: 3, off: 1, none: 0 },
    findingsRecorded: 4,
    findingsByStatus: { confirmed: 2, lead: 1, stale: 0, retired: 1 },
    briefingsWithAtLeastOneFinding: 2,
    citations: { real: 2, self: 1 },
    recentUsage: {
      windowDays: 7, runsShownContent: 3, runsSearched: 2, searchesWithZeroResults: 1,
      runsWithEmptySearchAndAcceptedAdd: 1,
      addsAccepted: 1, addsRefusedByReason: { duplicate_of: 1, wrong_project: 2, invalid: 0, error: 0 },
      topRejectionReasons: [{ reason: 'evidence must belong to the authenticated project.', count: 2 }], citations: 4,
    },
    byRunner: [{ runner: 'codex', runs: 3, recordedRuns: 2, findings: 4, briefedRuns: 2, realCitations: 2, citeRatePercent: 50 }],
    goNoGo: {
      citedRate: { current: 50, threshold: 40, unit: 'percent', pass: true },
      realCitation: { current: 2, threshold: 1, pass: true },
      harmEvents: { current: 0, threshold: 0, pass: true },
      growth: { current: 0.5, threshold: 0.333, unit: 'findings per run', pass: true },
      medianTokens: { current: 900, threshold: 1200, pass: true },
      repeatedInvestigation: { manual: true },
    },
  };
  const html = win._wikiPilotSectionHtml({ pilot });
  assert.match(html, /wiki-stat-grid/);
  assert.match(html, /wiki-table/);
  assert.match(html, /<td>50%<\/td><td>40%<\/td>/);
  assert.match(html, /PASS/);
  assert.match(html, /Repeated investigation/);
  assert.match(html, /MANUAL/);
  assert.match(html, /<th scope="row">codex<\/th><td>3<\/td><td>2<\/td><td>4<\/td><td>2<\/td><td>2<\/td><td>50%<\/td>/);
  assert.match(html, /Last 7 days/);
  assert.match(html, /Runs shown content/);
  assert.match(html, /Searches with 0 results/);
  assert.match(html, /Runs with an empty search that added a finding/);
  assert.match(html, /wrong project 2/);
  assert.match(html, /Top add rejection reasons/);
  assert.match(html, /evidence must belong to the authenticated project\. \(2\)/);
});

test('a go/no-go row that fails its threshold is labeled NOT MET, never rendered by color alone', () => {
  const win = loadWikiRenderFns();
  const html = win._wikiGoNoGoRowHtml('Cited rate', { current: 10, threshold: 40, unit: 'percent', pass: false });
  assert.match(html, /NOT MET/);
  assert.match(html, /<td>10%<\/td><td>40%<\/td>/);
});

test('pilot runner table sorts numeric columns while keeping legacy last and shows grouped unavailable reasons', () => {
  const win = loadWikiRenderFns();
  const html = win._wikiPilotSectionHtml({ cKey: 'ck', slug: 'orbit', runnerSort: { key: 'runs', direction: -1 }, pilot: {
    findingsRecorded: 0, findingsByStatus: {}, totalRuns: 4,
    modeCounts: { on: 0, off: 0, unavailable: 4 },
    unavailableByReason: [{ reason: 'missing metadata', count: 3 }, { reason: 'unrecorded', count: 1 }],
    citations: {}, goNoGo: {},
    byRunner: [
      { runner: 'legacy (before runner tagging)', runs: 99 },
      { runner: 'claude', runs: 1 }, { runner: 'codex', runs: 4 },
    ],
  } });
  assert.match(html, /unavailable: missing metadata \(3\)/);
  assert.match(html, /unavailable: unrecorded \(1\)/);
  assert.ok(html.indexOf('<th scope="row">codex') < html.indexOf('<th scope="row">claude'));
  assert.ok(html.indexOf('<th scope="row">claude') < html.indexOf('<th scope="row">legacy'));
  assert.match(html, /aria-sort="descending"/);
});

test('an Activity row shows its shown and cited finding ids from the seeded row', () => {
  const win = loadWikiRenderFns();
  const st = { findings: [{ id: 'f1', assertion: 'Some finding' }], expandedActivityRuns: new Set([77]) };
  const row = { run_id: 77, mode: 'on', shown_finding_ids: ['f1'], cited_finding_ids: ['f1'], recorded_count: 1, token_count: 250, degraded: false, search_terms: ['kept.js'] };
  const html = win._wikiActivityRowHtml('ck', 'orbit', st, row, new Map([['f1', 'Some finding']]), 'wiki-activity-row-ck');
  assert.match(html, /data-wiki-activity-run="77"/);
  assert.match(html, /Some finding/);
  assert.match(html, /Cited IDs:<\/strong> f1/);
  assert.match(html, />1</);
  assert.match(html, /kept\.js/);
});
