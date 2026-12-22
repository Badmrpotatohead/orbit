import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import servicesModule from '../defaults/plugins/orbit-apollo-live/meeting-services.js';

const { MeetingServices } = servicesModule;
const meet = 'https://meet.google.com/abc-defg-hij';
const teams = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7B%7D';
const fixture = ({ uid = 'event-1', link = meet, start = '20261101T120000Z',
  end = '20261101T123000Z', extra = '' } = {}) =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:Apollo meeting\r\nDTSTART:${start}\r\nDTEND:${end}\r\nDESCRIPTION:Join ${link}\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`;

async function harness(t, options = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'apollo-services-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let now = Date.parse('2026-10-31T12:00:00Z');
  const joins = [];
  const timers = new Map();
  let nextTimer = 0;
  const config = { dataDir, clock: () => now,
    schedule: (fn, delay) => { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
    unschedule: id => timers.delete(id),
    join: async args => { joins.push(args); if (options.join) return options.join(args); return { session: { status: 'joining' } }; },
    canJoin: () => options.canJoin ? options.canJoin() : true };
  const service = new MeetingServices(config);
  await service.load();
  return { service, config, joins, timers, setNow: value => { now = value; } };
}

test('calendar import is bounded, UTC-only, unfolded, and rejects recurrence ambiguity', async t => {
  const h = await harness(t);
  const imported = await h.service.importCalendar({ ics: fixture({ link: teams }) });
  assert.equal(imported.calendar.length, 1);
  assert.equal(imported.calendar[0].meetingUrl, teams);
  assert.equal(imported.calendar[0].status, 'pending');
  await assert.rejects(h.service.importCalendar({ ics: fixture({ extra: 'RRULE:FREQ=WEEKLY\r\n' }) }), /Recurring/);
  await assert.rejects(h.service.importCalendar({ ics: fixture({ start: '20261101T120000' }) }), /UTC/);
  await assert.rejects(h.service.importCalendar({ ics: fixture({ start: '20261101T126000Z' }) }), /UTC/);
  await assert.rejects(h.service.importCalendar({ ics: 'x'.repeat(500_001) }), /oversized/);
  h.service.dispose();
});

test('approved calendar join is persisted before callback and is never retried on restart', async t => {
  let releaseJoin;
  const blocked = new Promise(resolve => { releaseJoin = resolve; });
  const h = await harness(t, { join: () => blocked });
  const imported = await h.service.importCalendar({ ics: fixture() });
  const id = imported.calendar[0].id;
  await assert.rejects(h.service.approveCalendar({ id, consentConfirmed: false, hostSpeakerId: 'Host' }), /consent/);
  await h.service.approveCalendar({ id, consentConfirmed: true, modelConsentConfirmed: true, hostSpeakerId: 'Host' });
  const triggering = h.service.trigger(id);
  for (let attempt = 0; attempt < 20 && h.joins.length === 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(h.joins.length, 1);
  assert.equal(h.service.status().calendar[0].status, 'joining');
  assert.deepEqual(h.joins[0], { meetingUrl: meet, hostSpeakerId: 'Host',
    consentConfirmed: true, modelConsentConfirmed: true });
  const restored = new MeetingServices(h.config);
  await restored.load();
  assert.equal(restored.status().calendar[0].status, 'join_unknown');
  assert.equal(h.joins.length, 1);
  restored.dispose();
  releaseJoin();
  await triggering;
  assert.equal(h.service.status().calendar[0].status, 'join_requested');
  h.service.dispose();
});

test('calendar refuses overlapping approval, past event, and retained session; cancelled event never joins', async t => {
  let allowed = false;
  const h = await harness(t, { canJoin: () => allowed });
  const one = fixture().replace('END:VCALENDAR\r\n', '');
  const two = fixture({ uid: 'event-2', start: '20261101T121000Z', end: '20261101T130000Z' })
    .replace('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n', '');
  const imported = await h.service.importCalendar({ ics: one + two });
  const [first, second] = imported.calendar;
  await h.service.approveCalendar({ id: first.id, consentConfirmed: true, hostSpeakerId: 'Host' });
  await assert.rejects(h.service.approveCalendar({ id: second.id, consentConfirmed: true, hostSpeakerId: 'Host' }), /overlap/);
  await h.service.trigger(first.id);
  assert.equal(h.service.status().calendar[0].status, 'failed');
  assert.equal(h.joins.length, 0);
  allowed = true;
  await h.service.cancelCalendar({ id: second.id });
  await h.service.trigger(second.id);
  assert.equal(h.joins.length, 0);
  h.setNow(Date.parse('2026-11-01T12:30:00Z'));
  const importedAgain = await h.service.importCalendar({ ics: fixture({ uid: 'event-3' }) });
  await assert.rejects(h.service.approveCalendar({ id: importedAgain.calendar[0].id,
    consentConfirmed: true, hostSpeakerId: 'Host' }), /past/);
  h.service.dispose();
});

test('calendar metadata expires after 30 days without a new import, and meeting clear removes matches', async t => {
  const h = await harness(t);
  const first = await h.service.importCalendar({ ics: fixture() });
  assert.equal(first.calendar.length, 1);
  const expiryTimer = h.timers.get(h.service.timers.get('retention'));
  assert.ok(expiryTimer);
  h.setNow(Date.parse('2026-12-02T12:30:01Z'));
  expiryTimer.fn();
  await h.service.mutation;
  assert.equal(h.service.status().calendar.length, 0);
  const restored = new MeetingServices(h.config);
  await restored.load();
  assert.equal(restored.status().calendar.length, 0);
  restored.dispose();
  h.setNow(Date.parse('2026-10-31T12:00:00Z'));
  await h.service.importCalendar({ ics: fixture() });
  await h.service.removeMeetingData(meet);
  assert.equal(h.service.status().calendar.length, 1, 'future meetings sharing a URL are retained');
  h.setNow(Date.parse('2026-11-01T12:15:00Z'));
  await h.service.removeMeetingData(meet);
  assert.equal(h.service.status().calendar.length, 0);
  h.service.dispose();
});

test('evidence and model token costs persist; uncertain failure holds budget reservation', async t => {
  const h = await harness(t);
  await h.service.setEvidence({ sessions: [{ id: 's1', source: 'live', mode: 'shadow',
    startedAtMs: 1, endedAtMs: 2, transcript: 'private spoken text',
    provenance: { provider: 'recall', captureId: 'c1', secret: 'hidden' } }],
  observations: [{ source: 'live', sessionId: 's1', type: 'wake', expected: true,
    detected: true, body: 'private command' }] });
  assert.equal(h.service.status().evidence.sessions[0].transcript, undefined);
  assert.equal(h.service.status().evidence.observations[0].body, undefined);
  await assert.rejects(h.service.setEvidence('x'.repeat(1_000_001)), /too large/);
  const wrapped = h.service.wrapEngine({ decide: async () => ({ decision: { intent: 'ignore' },
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }) },
  { monthlyBudgetUsd: 0.14, inputPricePerMillion: 1, outputPricePerMillion: 2 });
  await wrapped.decide({ command: 'test' });
  assert.equal(h.service.status().usage.inputTokens, 100);
  assert.equal(h.service.status().usage.totalTokens, 120);
  assert.equal(h.service.status().usage.costUsd, 0.00014);
  const failed = h.service.wrapEngine({ decide: async () => { throw new Error('provider failed'); } },
    { monthlyBudgetUsd: 0.14, inputPricePerMillion: 1, outputPricePerMillion: 2 });
  await assert.rejects(failed.decide({ command: 'test' }), /provider failed/);
  assert.equal(h.service.status().usage.failed, 1);
  assert.ok(h.service.status().usage.unknownCostUsd > 0);
  await assert.rejects(wrapped.decide({ command: 'test' }), /budget exhausted/);
  const restored = new MeetingServices(h.config);
  await restored.load();
  assert.equal(restored.status().usage.totalTokens, 120);
  assert.equal(restored.status().evidence.sessions[0].id, 's1');
  restored.dispose();
  h.service.dispose();
});

test('budget cannot be set without prices and unpriced usage never fabricates cost', async t => {
  const h = await harness(t);
  assert.throws(() => h.service.wrapEngine({ decide() {} }, { monthlyBudgetUsd: 1 }), /budget requires/);
  const wrapped = h.service.wrapEngine({ decide: async () => ({ usage: {
    inputTokens: 4, outputTokens: 2, totalTokens: 6 } }) });
  await wrapped.decide({});
  assert.equal(h.service.status().usage.costUsd, null);
  assert.equal(h.service.status().usage.totalTokens, 6);
  h.service.dispose();
});

test('Jev budget reserves for its classification and optional OpenAI writer', async t => {
  const h = await harness(t);
  const engine = { decide: async () => ({ usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } }) };
  const priced = { monthlyBudgetUsd: 0.20, inputPricePerMillion: 1, outputPricePerMillion: 2 };
  await assert.rejects(h.service.wrapEngine(engine, { ...priced, decisionEngine: 'jev' }).decide({}), /budget exhausted/);
  assert.equal(h.service.status().usage.attempted, 0);
  await h.service.wrapEngine(engine, { ...priced, decisionEngine: 'openai' }).decide({});
  assert.equal(h.service.status().usage.attempted, 1);
  h.service.dispose();
});

test('unpriced speech is durable and cannot bypass a configured budget', async t => {
  const h = await harness(t);
  await h.service.recordUnpriced('openai_tts');
  assert.equal(h.service.status().usage.speechAttempts, 1);
  assert.equal(h.service.status().usage.unpricedAttempts, 1);
  const restored = new MeetingServices(h.config);
  await restored.load();
  assert.equal(restored.status().usage.speechAttempts, 1);
  await assert.rejects(restored.recordUnpriced('openai_tts', { monthlyBudgetUsd: 1 }), /unavailable/);
  restored.dispose();
  h.service.dispose();
});

test('Jev success without writer receipt retains unknown possible spend', async t => {
  const h = await harness(t);
  const prices = { monthlyBudgetUsd: 1, inputPricePerMillion: 1, outputPricePerMillion: 2,
    decisionEngine: 'jev' };
  await h.service.wrapEngine({ decide: async () => ({ model: 'jev-latest',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } }) }, prices).decide({});
  assert.equal(h.service.status().usage.completed, 1);
  assert.ok(h.service.status().usage.unknownCostUsd > 0);
  assert.equal(h.service.status().usage.reservedUsd, h.service.status().usage.unknownCostUsd);
  h.service.dispose();
});

test('month rollover waits for pending model requests to settle', async t => {
  const h = await harness(t);
  let finish;
  const delayed = h.service.wrapEngine({ decide: () => new Promise(resolve => { finish = resolve; }) });
  const pending = delayed.decide({});
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  h.setNow(Date.parse('2026-11-01T00:00:00Z'));
  await assert.rejects(delayed.decide({}), /Prior-month/);
  finish({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  await pending;
  assert.equal(h.service.usage.month, '2026-10');
  await h.service.wrapEngine({ decide: async () => ({ usage: {
    inputTokens: 1, outputTokens: 1, totalTokens: 2 } }) }).decide({});
  assert.equal(h.service.status().usage.month, '2026-11');
  h.service.dispose();
});

test('corrupt durable service data leaves controls readable but disables joins and spending', async t => {
  const h = await harness(t);
  await writeFile(path.join(h.config.dataDir, 'meeting-services.json'), '{broken');
  const restored = new MeetingServices(h.config);
  const state = await restored.load();
  assert.match(state.error, /needs repair/);
  assert.equal(state.usage.unknown, true);
  assert.equal(state.usage.totalTokens, null);
  assert.equal(restored.timers.size, 0);
  await assert.rejects(restored.importCalendar({ ics: fixture() }), /needs repair/);
  await assert.rejects(restored.wrapEngine({ decide: async () => { throw new Error('network'); } }).decide({}), /needs repair/);
  restored.dispose();
  h.service.dispose();
});
