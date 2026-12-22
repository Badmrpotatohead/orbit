import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseDecisionsPayload, parseCortexStatusPayload, rankDecisionsByQuery } from '../src/memtrace-cortex.js';

const capturedStatus = JSON.parse(readFileSync(new URL('./fixtures/memtrace-cortex-1.1.x-status.json', import.meta.url), 'utf8'));
const capturedDecisions = JSON.parse(readFileSync(new URL('./fixtures/memtrace-cortex-1.1.x-decisions-excerpt.json', import.meta.url), 'utf8'));

test('parseDecisionsPayload flags pending / unsupported / empty', () => {
  assert.equal(parseDecisionsPayload({ __pending: true }).state, 'pending');
  assert.equal(parseDecisionsPayload(null).state, 'unsupported');
  assert.equal(parseDecisionsPayload({ unavailable: true }).state, 'unsupported');
  assert.equal(parseDecisionsPayload({ nolist: true }).state, 'unsupported');
});

test('captured Memtrace 1.1.x status distinguishes loading from unavailable and fresh', () => {
  assert.deepEqual(parseCortexStatusPayload(capturedStatus), {
    state: 'warming',
    daemonRunning: true,
    snapshotState: 'loading',
  });
  assert.equal(parseCortexStatusPayload({ ...capturedStatus, snapshotState: 'fresh' }).state, 'fresh');
  assert.equal(parseCortexStatusPayload({ ...capturedStatus, daemonRunning: false }).state, 'unavailable');
});

test('captured Memtrace 1.1.x decisions preserve decision ids and live fields', () => {
  const parsed = parseDecisionsPayload(capturedDecisions);
  assert.equal(parsed.state, 'ok');
  assert.equal(parsed.decisions.length, 2);
  assert.equal(parsed.decisions[0].decision_id, '15535129900419482268');
  assert.equal(parsed.decisions[0].title, capturedDecisions.decisions[0].title);
  assert.equal(parsed.decisions[0].factStatus, 'observed');
  assert.equal(parsed.decisions[0].decidedBy, 'claude-fable-5');
  assert.equal(parsed.decisions[0].touchedFiles, 0);
  assert.equal(parsed.decisions[0].superseded, false);
});

test('parseDecisionsPayload normalizes decisions across shape variants', () => {
  const r = parseDecisionsPayload({
    decisions: [
      { id: 7, statement: 'Queue runs single-threaded by design', kind: 'decision', file_path: 'src/queue.js', created_at: '2026-01-01' },
      { title: 'No DROP/TRUNCATE on user tables', type: 'ban' },
      'Memtrace stays opt-in',
    ],
  });
  assert.equal(r.state, 'ok');
  assert.equal(r.decisions.length, 3);
  assert.equal(r.decisions[0].decision_id, '7');
  assert.equal(r.decisions[0].id, '7');
  assert.equal(r.decisions[0].title, 'Queue runs single-threaded by design');
  assert.equal(r.decisions[0].text, 'Queue runs single-threaded by design');
  assert.equal(r.decisions[0].kind, 'decision');
  assert.equal(r.decisions[0].file, 'src/queue.js');
  assert.equal(r.decisions[0].at, '2026-01-01');
  assert.equal(r.decisions[1].text, 'No DROP/TRUNCATE on user tables');
  assert.equal(r.decisions[1].kind, 'ban');
  assert.equal(r.decisions[2].text, 'Memtrace stays opt-in');
});

test('parseDecisionsPayload accepts results/items arrays and bare array', () => {
  assert.equal(parseDecisionsPayload({ results: [{ text: 'a' }] }).state, 'ok');
  assert.equal(parseDecisionsPayload({ items: [{ text: 'b' }] }).state, 'ok');
  assert.equal(parseDecisionsPayload([{ text: 'c' }]).decisions.length, 1);
});

test('rankDecisionsByQuery ranks by keyword overlap, filters non-matches', () => {
  const decisions = [
    { text: 'Queue runs single-threaded by design', file: 'src/queue.js' },
    { text: 'Palette is pink for the pet-sitting app', file: 'src/theme.js' },
    { text: 'Never DROP tables in a queue migration', file: 'src/migrate.js' },
  ];
  const ranked = rankDecisionsByQuery(decisions, 'why is the queue single-threaded', 10);
  assert.equal(ranked[0].text, 'Queue runs single-threaded by design', 'best match first');
  assert.equal(ranked.some(d => d.text.includes('pink')), false, 'unrelated decision filtered out');
});

test('rankDecisionsByQuery with a blank query preserves order and caps to limit', () => {
  const decisions = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
  const ranked = rankDecisionsByQuery(decisions, '', 2);
  assert.deepEqual(ranked.map(d => d.text), ['a', 'b']);
});
