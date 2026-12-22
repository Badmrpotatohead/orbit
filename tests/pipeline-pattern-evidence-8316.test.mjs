import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { buildQueueAllCanonicalPayload, resolveQueueAllRunProvenance } from '../src/queue-all-builder.js';

const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const start = source.indexOf('function _rpItemTimestampMs(');
const endMarker = 'window._rpPatternsLaneHtml = _rpPatternsLaneHtml;';
const patternSource = source.slice(start, source.indexOf(endMarker, start) + endMarker.length);
const now = 1_800_000_000_000;

function createWindow(items) {
  const dom = new JSDOM('<main id="rp-pipeline-content"></main>', { runScripts: 'dangerously' });
  const win = dom.window;
  Object.assign(win, {
    _rpPipelineData: items,
    _rpPatterns: [], _rpRenderedPatterns: [], _rpExpandedPatternId: null,
    _rpDensityMode: 'advanced', _rpPatternsVisible: true,
    _rpPatternsUpdatedAt: now, _RP_PATTERN_RECENCY_DAYS: 14,
    _rpOrbitDeltaEntryCount: 0, _rpVerdictIntegrityCount: 0,
    _rpPatternDismissed: () => false,
    _rpPatternDomId: value => String(value).replace(/[^a-zA-Z0-9_-]/g, '-'),
    _rpDismissPattern: () => {},
    getActiveProject: () => 'orbit',
    esc: value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char])),
    escJsAttr: value => win.esc(String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")),
    OrbitPipelineStore: { resolveTerminalCompletionTimestamp: item => ({ ms: Number(item.time || item.startedAt) || 0 }) },
    rpSetFeedFilter: () => { throw new Error('Pattern evidence must not change the feed filter'); },
    opened: [],
    _rpPipelineOpenCardModal: item => win.opened.push(item),
  });
  win.Date.now = () => now;
  win.eval(patternSource);
  win.render = () => { win.document.querySelector('main').innerHTML = win._rpPatternsLaneHtml(); };
  win.render();
  return win;
}

function item(id, status, extras = {}) {
  return { id: 'entry-' + id, project: 'triage', projectName: 'Triage', promptNumber: String(id), status,
    time: now - id * 120_000, description: 'Task ' + id, commit: 'abc123-' + id, ...extras };
}

test('mixed partial, failed and cancelled records retain their actual outcomes and exact members', () => {
  const entries = [item(1, 'partial'), item(2, 'failed'), item(3, 'cancelled')];
  const win = createWindow(entries);
  const pattern = win._rpRenderedPatterns.find(p => p.id === 'fail-streak:triage');
  assert.equal(pattern.text, 'Triage: 3 consecutive history entries — 1 partial, 1 failed, 1 cancelled.');
  assert.deepEqual(Array.from(pattern.patternItems), entries);
  const action = win.document.querySelector('[data-rp-pattern-action]');
  assert.match(action.textContent, /See entries/);
  assert.match(win.document.querySelector('main').textContent, /3 history records with launch unconfirmed/);
  action.click();
  const panel = win.document.querySelector('[data-rp-pattern-evidence]');
  assert.equal(panel.hidden, false);
  assert.equal(panel.querySelectorAll('li').length, 3);
  assert.match(panel.textContent, /Triage #1partial/);
  panel.querySelectorAll('button')[1].click();
  assert.equal(win.opened[0], entries[1]);
  action.click();
  assert.equal(panel.hidden, true);
  win.close();
});

test('dirty preflight reports the observation alongside successful outcomes, paths and Orbit provenance', () => {
  const entries = [1, 2, 3].map(id => item(id, 'completed', {
    queueRowId: id, runProvenance: { kind: 'orbit-run', label: 'Orbit run' },
    gitPreflightDirty: { dirty: true, fileCount: 1844, paths: ['.worktrees/session/audit.md'] },
  }));
  const win = createWindow(entries);
  const pattern = win._rpRenderedPatterns.find(p => p.id === 'dirty-streak:triage');
  assert.match(pattern.text, /uncommitted files at preflight/);
  assert.doesNotMatch(pattern.text, /isn't committing|failed|broken/);
  const action = win.document.querySelector('[data-rp-pattern-action]');
  assert.match(action.textContent, /See runs/);
  action.click();
  const panel = win.document.querySelector('[data-rp-pattern-evidence]');
  assert.match(panel.textContent, /does not show that an agent failed to commit/);
  assert.match(panel.textContent, /1844/);
  assert.match(panel.textContent, /\.worktrees\/session\/audit.md/);
  assert.equal(panel.querySelectorAll('li').length, 3);
  assert.match(panel.textContent, /completed/);
  win.close();
});

test('false dirty objects and serialized false flags never produce dirty alerts', () => {
  const win = createWindow([1, 2, 3].map(id => item(id, 'completed', { gitPreflightDirty: { dirty: false } })));
  for (const value of [false, 'false', '{"dirty":false}', { dirty: false, fileCount: 10 }, '{}']) {
    assert.equal(win._rpHasDirtyPreflight({ gitPreflightDirty: value }), false);
  }
  assert.equal(win._rpHasDirtyPreflight({ gitPreflightDirty: '{"dirty":true,"fileCount":1844}' }), true);
  assert.equal(win._rpRenderedPatterns.length, 0);
  win.close();
});

test('clicks use the rendered members even if the next poll changes the input data', () => {
  const entries = [item(1, 'partial'), item(2, 'partial'), item(3, 'partial')];
  const win = createWindow(entries);
  win._rpPipelineData = [item(99, 'failed')];
  win.document.querySelector('[data-rp-pattern-action]').click();
  const panel = win.document.querySelector('[data-rp-pattern-evidence]');
  assert.equal(panel.querySelectorAll('li').length, 3);
  assert.doesNotMatch(panel.textContent, /Task 99/);
  panel.querySelectorAll('button')[2].click();
  assert.equal(win.opened[0], entries[2]);
  win.close();
});

test('different sources are counted separately and a queue id never proves an Orbit run', () => {
  const entries = [
    item(1, 'partial', { queueRowId: 1, runProvenance: { kind: 'orbit-run', label: 'Orbit run' } }),
    item(2, 'partial', { flags: ['external-completion'] }),
    item(3, 'partial', { queueRowId: 3 }),
  ];
  const win = createWindow(entries);
  const text = win.document.querySelector('main').textContent;
  assert.match(text, /1 Orbit run · 1 external record · 1 queue record with launch unconfirmed/);
  win.document.querySelector('[data-rp-pattern-action]').click();
  const panel = win.document.querySelector('[data-rp-pattern-evidence]');
  assert.match(panel.textContent, /External completion record/);
  assert.match(panel.textContent, /q3/);
  assert.match(panel.textContent, /Queue record — Orbit launch unconfirmed/);
  win.close();
});

test('an external entry opens through the real details viewer without requiring a mounted History card', () => {
  const entries = [1, 2, 3].map(id => item(id, 'partial', { notes: 'Evidence for entry ' + id }));
  const win = createWindow(entries);
  const modalStart = source.indexOf('function _rpPipelineCardModalBodyHtml(');
  const modalEnd = 'window._rpPipelineOpenCardModal = _rpPipelineOpenCardModal;';
  Object.assign(win, {
    _rpPipelineCardModalState: { open: false, item: null, root: null },
    _rpPipelineOverlayState: { entries: {} },
    _rpPipelineCardStateKey: entry => entry.id,
    _rpCardHtml: entry => '<article data-entry-id="' + entry.id + '">' + win.esc(entry.notes) + '</article>',
  });
  win.eval(source.slice(modalStart, source.indexOf(modalEnd, modalStart) + modalEnd.length));
  win.document.querySelector('[data-rp-pattern-action]').click();
  win.document.querySelectorAll('[data-rp-pattern-evidence] button')[1].click();
  const modal = win.document.getElementById('rp-pipeline-card-modal');
  assert.ok(modal);
  assert.equal(modal.querySelector('article').dataset.entryId, entries[1].id);
  assert.match(modal.textContent, /Evidence for entry 2/);
  assert.equal(win.document.querySelector('main').contains(modal), false);
  win._rpPipelineCloseCardModal();
  assert.equal(win.document.getElementById('rp-pipeline-card-modal'), null);
  win.close();
});

test('expanded evidence survives re-render; untrusted entry content remains text', () => {
  const entries = [1, 2, 3].map(id => item(id, 'partial', {
    description: '<img src=x onerror="window.injected=true">',
    notes: '<script>window.injected=true</script>',
  }));
  const win = createWindow(entries);
  win.document.querySelector('[data-rp-pattern-action]').click();
  win.render();
  const panel = win.document.querySelector('[data-rp-pattern-evidence]');
  assert.equal(panel.hidden, false);
  assert.equal(panel.querySelectorAll('img, script').length, 0);
  assert.equal(win.injected, undefined);
  assert.match(panel.textContent, /<img/);
  win.close();
});

test('retries, title groups, and same-minute outcomes all carry only their supporting entries', () => {
  const win = createWindow([]);
  const retry = item(1, 'failed', { retries: 4 });
  const counter = win._rpBuildRetryFailurePatterns([retry])[0];
  assert.match(counter.text, /4 retries recorded/);
  assert.deepEqual(Array.from(counter.patternItems), [retry]);
  const group = [1, 2, 3].map(id => item(id, 'partial', { description: 'Same title' }));
  const repeated = win._rpBuildRetryFailurePatterns(group)[0];
  assert.match(repeated.text, /3 entries share the title/);
  assert.deepEqual(Array.from(repeated.patternItems), group);
  win._rpPipelineData = group.map(entry => ({ ...entry, time: now - 60_000 }));
  const collision = win._rpBuildRulePatterns().find(p => p.id.startsWith('parallel-collision:'));
  assert.match(collision.text, /3 partial/);
  assert.doesNotMatch(collision.text, /conflict|simultaneously|failed/);
  assert.equal(collision.patternItems.length, 3);
  win.close();
});

test('provenance requires launch evidence, honors external markers and treats a queue id as insufficient', () => {
  assert.equal(resolveQueueAllRunProvenance({ started_at: 'recorded-start', log_path: 'agent.log' }).kind, 'orbit-run');
  assert.equal(resolveQueueAllRunProvenance({ id: 2, started_at: 'recorded-start' }).kind, 'unconfirmed');
  assert.equal(resolveQueueAllRunProvenance(null, { queueRowId: 3 }).kind, 'history-record');
  assert.equal(resolveQueueAllRunProvenance({ id: 3 }, { flags: ['external-completion'] }).kind, 'external-record');
  assert.equal(resolveQueueAllRunProvenance({ started_at: 'recorded-start', log_path: 'agent.log' }, { flags: ['external-completion'] }).kind, 'orbit-run');
});

test('canonical completion overlays preserve launch provenance and dirty evidence through the actual payload builder', async () => {
  const dirty = { dirty: true, fileCount: 1844, paths: ['.worktrees/session/audit.md'] };
  const row = { id: 1, project: 'triage', prompt_number: '1', status: 'partial',
    started_at: '2026-10-01 12:00:00', completed_at: '2026-10-01 12:05:00', log_path: 'agent.log',
    terminal_reason: JSON.stringify({ state: 'PARTIAL', headline: 'Required scope remains' }),
    metadata: JSON.stringify({ gitPreflightDirty: dirty }) };
  const result = await buildQueueAllCanonicalPayload({
    dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
    readSnapshots: async () => ({ completions: new Map([['triage', { entries: [
      { number: '1', status: 'partial', queueRowId: 1, commit: 'a'.repeat(40) },
      { number: '2', status: 'partial', commit: 'b'.repeat(40), flags: ['external-completion'] },
    ] }]]) }),
    params: { showAll: true, activeOnly: false },
    config: { projects: { triage: { display_name: 'Triage' } } }, nowMs: now,
  });
  const items = JSON.parse(result.body).items;
  const launched = items.find(entry => entry.queueRowId === 1);
  const external = items.find(entry => entry.promptNumber === '2');
  assert.equal(launched.runProvenance.kind, 'orbit-run');
  assert.deepEqual(launched.patternPreflight, dirty);
  assert.equal(external.runProvenance.label, 'External completion record');
});
