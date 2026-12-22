import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalDismissKey,
  canonicalDismissKeyForRow,
  isPipelineItemDismissed,
  parseDismissReference,
  resolveDismissRequest,
  resolveStoredDismissKey,
} from '../src/pipeline-dismissal.js';
import { buildQueueAllPayload, resolvedPipelineIdentity } from '../src/queue-all-builder.js';

test('pipeline dismissal key is stable across queued and completed projections', () => {
  const queued = canonicalDismissKey('queued-orbit-9289');
  const done = canonicalDismissKey('done-orbit-q9289');

  assert.equal(queued, done);
  assert.equal(queued, 'queue:orbit:9289');
});

test('pipeline dismissal keys remain project-scoped and preserve unrecognized render ids', () => {
  assert.notEqual(canonicalDismissKey('queued-orbit-9289'), canonicalDismissKey('queued-imagestudio-9289'));
  assert.equal(canonicalDismissKey('manual-session-id'), 'manual-session-id');
});

test('dismiss API accepts only row ids or canonical keys', () => {
  assert.deepEqual(parseDismissReference('10048'), { rowId: 10048, project: null });
  assert.deepEqual(parseDismissReference('queue:orbit:10048'), { rowId: 10048, project: 'orbit' });
  assert.equal(parseDismissReference('done-orbit-q10048'), null);
  assert.equal(parseDismissReference('10048abc'), null);

  const getRowById = id => id === 10048 ? { id, project: 'orbit' } : null;
  assert.deepEqual(resolveDismissRequest('10048', getRowById), {
    row: { id: 10048, project: 'orbit' }, dismissKey: 'queue:orbit:10048',
  });
  assert.equal(resolveDismissRequest('queue:other:10048', getRowById), null);
  assert.equal(resolveDismissRequest('not-an-id', getRowById), null);
});

test('stored bare and prompt-number-derived keys migrate only through a real row', () => {
  const rows = [
    { id: 10048, project: 'orbit', prompt_number: 5765 },
    { id: 10054, project: 'orbit', prompt_number: 5783 },
  ];
  const getRowById = id => rows.find(row => row.id === id) || null;
  const getRowByProjectNumber = (project, number) => rows.find(row => row.project === project && row.prompt_number === number) || null;

  assert.equal(resolveStoredDismissKey('10048', { getRowById, getRowByProjectNumber }), 'queue:orbit:10048');
  assert.equal(resolveStoredDismissKey('done-orbit-5765', { getRowById, getRowByProjectNumber }), 'queue:orbit:10048');
  assert.equal(resolveStoredDismissKey('queue:orbit:5783', { getRowById, getRowByProjectNumber }), 'queue:orbit:10054');
  assert.equal(resolveStoredDismissKey('queue:orbit:99999', { getRowById, getRowByProjectNumber }), null);
});

test('a canonical dismissal hides either pipeline projection format', () => {
  const dismissed = new Set([canonicalDismissKey('queued-imagestudio-9174')]);

  assert.equal(isPipelineItemDismissed('queued-imagestudio-9174', dismissed), true);
  assert.equal(isPipelineItemDismissed('done-imagestudio-q9174', dismissed), true);
});

test('legacy queued and done dismissal entries collapse during canonicalization', () => {
  const migrated = new Set([
    canonicalDismissKey('queued-imagestudio-9174'),
    canonicalDismissKey('done-imagestudio-q9174'),
  ]);

  assert.deepEqual([...migrated], ['queue:imagestudio:9174']);
});

test('queue/all hides a queued row dismissed under its done projection id', () => {
  const result = buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({
      rows: [{ id: 9174, project: 'imagestudio', prompt_number: 5248, content: 'failed fixture', status: 'failed' }],
      total: 1,
    }) },
    nowMs: Date.now(),
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { imagestudio: { display_name: 'Image Studio' } } },
    dismissedIds: [canonicalDismissKey('done-imagestudio-q9174')],
  });

  assert.deepEqual(JSON.parse(result.body).items, []);
});

test('a superseded row dismissed through the numeric API key stays hidden across fresh polls', () => {
  const apiDismissKey = canonicalDismissKeyForRow('orbit', 10048);
  assert.equal(apiDismissKey, 'queue:orbit:10048');
  assert.equal(apiDismissKey, canonicalDismissKey('done-orbit-q10048'));

  const buildPoll = () => buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({
      rows: [{
        id: 10048,
        project: 'orbit',
        prompt_number: 5765,
        content: 'completed elsewhere fixture',
        status: 'superseded',
        terminal_reason: JSON.stringify({
          state: 'SUPERSEDED_BY_EVIDENCE',
          evidence: { commit: '7c1e6a627' },
        }),
      }],
      total: 1,
    }) },
    nowMs: Date.now(),
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    dismissedIds: [apiDismissKey],
  });

  for (let poll = 0; poll < 3; poll += 1) {
    assert.deepEqual(JSON.parse(buildPoll().body).items, []);
  }
});

test('all queue-all bucket projections use the row-id dismissal key', () => {
  const row = { id: 10048, project: 'orbit', prompt_number: 5765, content: 'fixture', status: 'completed' };
  const queued = resolvedPipelineIdentity(row, null);
  const done = resolvedPipelineIdentity(row, { state: 'SHIPPED' });
  assert.equal(queued.dismissKey, 'queue:orbit:10048');
  assert.equal(queued.dismissKey, done.dismissKey);

  const payload = JSON.parse(buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
    nowMs: Date.now(),
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    overlays: {
      completions: new Map([['orbit', { entries: [{ number: 5765, queueRowId: 10048, status: 'completed', description: 'completion' }] }]]),
      projections: new Map([['orbit', { entries: [{ number: 5765, queueRowId: 10048, status: 'completed', description: 'projection' }] }]]),
    },
  }).body);
  const matching = payload.items.filter(item => item.queueRowId === 10048);
  assert.ok(matching.length >= 1);
  assert.deepEqual(new Set(matching.map(item => item.dismissKey)), new Set(['queue:orbit:10048']));
});

test('dismissal filters a projection without mutating its authoritative queue row', () => {
  const row = { id: 10048, project: 'orbit', prompt_number: 5765, content: 'retain this evidence', status: 'completed' };
  const before = structuredClone(row);
  const result = buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
    nowMs: Date.now(),
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    dismissedIds: [canonicalDismissKeyForRow('orbit', 10048)],
  });
  assert.deepEqual(JSON.parse(result.body).items, []);
  assert.deepEqual(row, before, 'view suppression must not delete or mutate the queue row');
});
