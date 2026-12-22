import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const panel = join(root, 'defaults', 'plugins', 'orbit-apollo-live');
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const html = readFileSync(join(panel, 'panel.html'), 'utf8');
const script = readFileSync(join(panel, 'panel.js'), 'utf8');

function managedFixture(overrides = {}) {
  return fixture({ service:'managed', serviceAvailable:true, aiSource:'managed', account:{signedIn:true,email:'member@example.test'},
    capabilities:{managedMeeting:true, managedAi:true, creditSpending:true, tools:['apollo_live_join','apollo_live_set_spend']},
    platforms:{meet:{available:true},zoom:{available:false,message:'Zoom service is not available.'},teams:{available:false,message:'Teams service is not available.'}},
    entitlement:{subscriptionActive:true,includedMinutes:120,usedMinutes:30,creditBalance:50,minimumToStart:5,
      meetingRate:{display:'Service-provided meeting rate'},spend:{authorized:false,limit:20,spentThisPeriod:0},
      ai:{pricing:'included',priceMessage:'Included AI processing'}}, ...overrides });
}

test('public voice exposes its saved opt-in, prices and independent mute without stopping capture', async () => {
  const status = fixture({ configured: { provider: 'managed', speakInMeeting: true },
    publicVoice: { available:true, compute_credits_per_hour:112, speech_credits_per_1000_characters:168 },
    publicVoiceSession: { enabled:true }, session:{id:'session',status:'transcribing',segments:[]} });
  const view = await setup(async () => status);
  try {
    assert.equal(view.doc.getElementById('speak-in-meeting').checked,true);
    assert.match(view.doc.getElementById('public-voice-price').textContent,/112 credits\/hour/);
    assert.equal(view.doc.getElementById('join-voice-notice').hidden,false);
    view.doc.getElementById('mute-public-voice').click();
    await new Promise(resolve=>setTimeout(resolve,20));
    const call=view.calls.find(call=>call.tool==='apollo_live_configure');
    assert.deepEqual(call.args,{speakInMeeting:false});
    assert.equal(view.calls.some(call=>call.tool==='apollo_live_leave'),false);
  } finally { view.close(); }
});

test('panel limits resources to its own origin and labels the recent feed accurately', () => {
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'self'/);
  assert.match(html, /Recent transcript/);
  assert.match(html, /Tell participants before joining/);
});

function fixture(overrides = {}) {
  return {
    mode: 'shadow', configured: { baseUrl: 'https://vexa.example', hasApiKey: true },
    session: null, providerStatus: 'ready', retentionDays: 30,
    capabilities: { liveActions: false, voice: false, chat: false }, ...overrides,
  };
}
async function setup(handler) {
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  // Existing tests submit the form programmatically; supply its required meeting fields.
  dom.window.document.getElementById('meeting-url').value = 'https://meet.google.com/abc-defg-hij';
  dom.window.document.getElementById('host-speaker').value = 'Host';
  const calls = [];
  dom.window.fetch = async (url, init) => {
    const request = JSON.parse(init.body);
    calls.push({ url, init, ...request });
    const result = await handler(request.tool, request.args);
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
  dom.window.eval(script);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { dom, doc: dom.window.document, calls, close: () => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); } };
}

test('shadow panel sends same-origin tool calls, confirms consent on Join, and keeps input during status updates', async () => {
  let status = fixture();
  const view = await setup(async (tool) => tool === 'apollo_live_status' ? status : {});
  try {
    assert.equal(view.calls[0].url, '/api/plugins/orbit-apollo-live/call-tool');
    assert.equal(view.calls[0].init.credentials, 'same-origin');
    assert.equal(view.doc.getElementById('join').disabled, false);
    assert.match(view.doc.getElementById('join-consent-notice').textContent, /By clicking Join meeting/);
    const base = view.doc.getElementById('base-url');
    base.value = 'https://typing.example';
    base.dispatchEvent(new view.dom.window.Event('input'));
    base.focus();
    view.doc.getElementById('consent').click();
    assert.equal(view.doc.getElementById('join').disabled, false);
    status = fixture({ configured: { baseUrl: 'https://changed.example', hasApiKey: true } });
    view.doc.getElementById('configure-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(base.value, 'https://typing.example');
    assert.equal(view.doc.activeElement, base);
    view.doc.getElementById('join-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const join = view.calls.find((call) => call.tool === 'apollo_live_join');
    assert.equal(join.args.consentConfirmed, true);
  } finally { view.close(); }
});

test('#8384 returning user can paste and join with no name; past meeting is out of the way', async () => {
  const view = await setup(async () => fixture({
    configured: { baseUrl: 'https://vexa.example', hasApiKey: true, assistantDefaultEnabled: true },
    assistant: { available: true, agent: 'sivants', projectContextAvailable: false },
    capabilities: { privateAssistant: true, tools: ['apollo_live_assistant_message', 'apollo_live_assistant_suggestions'] },
    session: { id: 'old', status: 'ended', segments: [], decisions: [], drafts: [] },
  }));
  try {
    view.doc.getElementById('host-speaker').value = '';
    view.doc.getElementById('host-speaker').dispatchEvent(new view.dom.window.Event('input'));
    assert.equal(view.doc.getElementById('join-options').open, false);
    assert.equal(view.doc.getElementById('host-speaker').required, false);
    assert.equal(view.doc.getElementById('assistant-consent').checked, true);
    assert.equal(view.doc.getElementById('session-card').hidden, true);
    assert.equal(view.doc.getElementById('transcript-card').hidden, true);
    assert.equal(view.doc.getElementById('join').disabled, false);
    view.doc.getElementById('join-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 10));
    const submitted = view.calls.find(call => call.tool === 'apollo_live_join');
    assert.equal(submitted.args.consentConfirmed, true);
    assert.equal(submitted.args.assistantConsentConfirmed, true);
    assert.equal(submitted.args.hostSpeakerId, '');
  } finally { view.close(); }
});

test('transcript is rendered as text and action controls remain shadow only', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const view = await setup(async () => fixture({ session: {
    id: 's1', meetingUrl: 'https://meet.google.com/abc-defg-hij', status: 'transcribing', hostSpeakerId: 'Alice',
    segments: [{ id: 'a', text: hostile, isFinal: true, speakerLabel: 'Alice', startMs: 5000 }],
    decisions: [{ segmentId: 'a', addressed: true, intent: hostile, route: 'calendar', needsApproval: true, wouldDo: hostile, reason: 'detected' }],
  } }));
  try {
    assert.equal(view.doc.querySelectorAll('#transcript img').length, 0);
    assert.match(view.doc.getElementById('transcript').textContent, /<img src=x/);
    assert.match(view.doc.getElementById('decisions').textContent, /Would require approval/);
    assert.equal(view.doc.getElementById('delete').disabled, true);
    assert.equal(view.doc.getElementById('kill').disabled, false);
    assert.equal(view.doc.querySelector('[id*="approve"], [id*="enable-live"], [id="send"]'), null);
  } finally { view.close(); }
});

test('failed leave is visible and does not claim a stopped session', async () => {
  const view = await setup(async (tool) => {
    if (tool === 'apollo_live_leave') throw new Error('provider refused leave');
    return fixture({ session: { id: 's1', status: 'transcribing', segments: [], decisions: [] } });
  });
  try {
    view.doc.getElementById('kill').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(view.doc.getElementById('notice').textContent, /provider refused leave/);
    assert.equal(view.doc.getElementById('session-state').textContent, 'Failed to leave');
    assert.equal(view.doc.getElementById('kill').disabled, false);
  } finally { view.close(); }
});

test('runtime stopping and recovery states keep stop available without enabling deletion', async () => {
  for (const [status, expected] of [['stopping', 'Stopping'], ['leave_failed', 'Stop failed'], ['stop_unconfirmed', 'Stop unconfirmed'], ['storage_failed', 'Storage failed'], ['recovery_required', 'Recovery required'], ['degraded', 'Degraded']]) {
    const view = await setup(async () => fixture({ session: {
      id: 's1', status, historyTruncated: true, segments: [], decisions: [],
      providerStatus: { state: 'joining', admission: 'unknown' },
    } }));
    try {
      assert.equal(view.doc.getElementById('session-state').textContent, expected);
      assert.equal(view.doc.getElementById('delete').disabled, true);
      assert.equal(view.doc.getElementById('join').disabled, true);
      assert.equal(view.doc.getElementById('history-note').hidden, false);
      assert.match(view.doc.getElementById('provider-state').textContent, /admission: unknown/);
      assert.equal(view.doc.getElementById('kill').disabled, false);
    } finally { view.close(); }
  }
});

test('storage failure without a session leaves local cleanup available and shows the error as text', async () => {
  const error = '<img src=x onerror=alert(1)> Storage failed';
  const view = await setup(async () => fixture({ error, session: null }));
  try {
    assert.equal(view.doc.getElementById('delete').disabled, false);
    assert.match(view.doc.getElementById('notice').textContent, /Storage failed/);
    assert.equal(view.doc.querySelector('#notice img'), null);
  } finally { view.close(); }
});

test('host removal requires deliberate confirmation and never runs automatically', async () => {
  const view = await setup(async () => fixture({ session: {
    id: 'recover-1', status: 'stop_unconfirmed', segments: [], decisions: [],
  } }));
  try {
    const checkbox = view.doc.getElementById('removed-confirmation');
    const button = view.doc.getElementById('mark-removed');
    assert.equal(view.doc.getElementById('host-removal').hidden, false);
    assert.equal(button.disabled, true);
    assert.equal(view.calls.filter((call) => call.tool === 'apollo_live_confirm_removed').length, 0);
    checkbox.click();
    assert.equal(button.disabled, false);
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const calls = view.calls.filter((call) => call.tool === 'apollo_live_confirm_removed');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, { confirmed: true });
    assert.equal(checkbox.checked, false);
    assert.equal(button.disabled, true);
  } finally { view.close(); }
});

test('host-confirmed stop is identified as host confirmation, not provider verification', async () => {
  const view = await setup(async () => fixture({ session: {
    id: 'recover-1', status: 'stopped', stopVerifiedBy: 'host', segments: [], decisions: [],
  } }));
  try {
    assert.equal(view.doc.getElementById('session-state').textContent, 'Removal confirmed by host');
    assert.match(view.doc.getElementById('session-detail').textContent, /provider verification unavailable/);
    assert.equal(view.doc.getElementById('host-removal').hidden, true);
  } finally { view.close(); }
});

test('OpenAI key is optional, blank preserves it, explicit clear is sent, and model join needs separate opt-in', async () => {
  let status = fixture({ configured: { baseUrl: 'https://vexa.example', hasApiKey: true, hasOpenAiKey: false } });
  const view = await setup(async (tool, args) => {
    if (tool === 'apollo_live_configure') {
      status = fixture({ configured: { baseUrl: args.baseUrl, hasApiKey: true,
        hasOpenAiKey: args.clearOpenAiKey ? false : (args.openAiApiKey ? true : status.configured.hasOpenAiKey) } });
      return status;
    }
    return status;
  });
  try {
    const doc = view.doc;
    doc.getElementById('consent').click();
    assert.equal(doc.getElementById('model-consent').type, 'hidden');
    assert.equal(doc.getElementById('join').disabled, false);
    doc.getElementById('openai-key').value = 'secret-model-key';
    doc.getElementById('configure-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const save = view.calls.find((call) => call.tool === 'apollo_live_configure');
    assert.equal(save.args.openAiApiKey, 'secret-model-key');
    assert.equal(doc.getElementById('openai-key').value, '');
    assert.equal(doc.getElementById('join').disabled, false);
    doc.getElementById('join-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(view.calls.find((call) => call.tool === 'apollo_live_join').args.modelConsentConfirmed, false);
    assert.equal(doc.getElementById('model-consent').checked, false);
    doc.getElementById('configure-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const keep = view.calls.filter((call) => call.tool === 'apollo_live_configure')[1];
    assert.equal(Object.hasOwn(keep.args, 'openAiApiKey'), false);
    assert.equal(Object.hasOwn(keep.args, 'clearOpenAiKey'), false);
    assert.match(doc.getElementById('model-key-state').textContent, /key saved/);
    doc.getElementById('clear-openai-key').click();
    doc.getElementById('configure-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const configCalls = view.calls.filter((call) => call.tool === 'apollo_live_configure');
    assert.equal(configCalls[2].args.clearOpenAiKey, true);
    assert.equal(Object.hasOwn(configCalls[2].args, 'openAiApiKey'), false);
  } finally { view.close(); }
});

test('draft edit and review use revision and digest, with rehearsal-only labels', async () => {
  let draft = { id: 'd1', sessionId: 's1', segmentId: 'seg1', sourceText: '<unsafe>', intent: 'Email follow-up', summary: 'A follow-up', target: 'team', body: 'Initial body', clarification: '', revision: 1, digest: 'digest-1', status: 'pending', executable: false, needsApproval: true };
  const view = await setup(async (tool) => {
    if (tool === 'apollo_live_edit_draft') draft = { ...draft, target: 'updated target', body: 'Updated body', revision: 2, digest: 'digest-2' };
    if (tool === 'apollo_live_review_draft') draft = { ...draft, status: 'approved_for_rehearsal', revision: 3, digest: 'digest-3' };
    return fixture({ session: { id: 's1', status: 'transcribing', modelEnabled: true, modelState: { pending: 0, processed: 1, failed: 0, inputTokens: 120, outputTokens: 24, totalTokens: 144 }, drafts: [draft], segments: [], decisions: [] } });
  });
  try {
    const doc = view.doc;
    assert.equal(doc.querySelector('#drafts img'), null);
    assert.match(doc.getElementById('model-state').textContent, /input tokens: 120/);
    const card = doc.querySelector('[data-draft-id="d1"]');
    const target = card.querySelector('.draft-target');
    const body = card.querySelector('.draft-body');
    assert.equal(target.getAttribute('maxlength'), '200');
    assert.equal(body.getAttribute('maxlength'), '4000');
    target.value = 'updated target'; target.dispatchEvent(new view.dom.window.Event('input'));
    body.value = 'Updated body'; body.dispatchEvent(new view.dom.window.Event('input'));
    assert.equal(card.querySelector('.button.primary').disabled, true);
    [...card.querySelectorAll('.draft-actions button')].find(button => button.textContent === 'Save draft').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const edit = view.calls.find((call) => call.tool === 'apollo_live_edit_draft');
    assert.deepEqual(edit.args, { sessionId: 's1', draftId: 'd1', expectedRevision: 1, target: 'updated target', body: 'Updated body' });
    assert.equal(target.value, 'updated target');
    card.querySelector('.button.primary').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const review = view.calls.find((call) => call.tool === 'apollo_live_review_draft');
    assert.deepEqual(review.args, { sessionId: 's1', draftId: 'd1', expectedRevision: 2, expectedDigest: 'digest-2', verdict: 'approve' });
    assert.match(card.textContent, /approved for rehearsal/);
    assert.match(card.textContent, /Nothing is sent|rehearsal only/);
    assert.equal(target.disabled, false);
    assert.equal(card.querySelector('.button.primary').disabled, true);
    assert.equal(card.querySelector('.draft-actions .button.quiet').disabled, false);
    target.value = 'new revision'; target.dispatchEvent(new view.dom.window.Event('input'));
    assert.equal(card.querySelector('.draft-actions .button.secondary').disabled, false);
  } finally { view.close(); }
});

test('remote draft revision preserves typed input until explicit refresh', async () => {
  let draft = { id: 'd1', target: 'old', body: 'old body', revision: 1, digest: 'a', status: 'pending' };
  const view = await setup(async () => fixture({ session: { id: 's1', status: 'transcribing', modelEnabled: true, drafts: [draft], segments: [], decisions: [] } }));
  try {
    const doc = view.doc;
    const card = doc.querySelector('[data-draft-id="d1"]');
    const target = card.querySelector('.draft-target');
    target.value = 'typing'; target.focus(); target.dispatchEvent(new view.dom.window.Event('input'));
    draft = { ...draft, target: 'server value', revision: 2, digest: 'b' };
    doc.getElementById('configure-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(target.value, 'typing');
    assert.equal(doc.activeElement, target);
    assert.equal(card.querySelector('.draft-stale').hidden, false);
    assert.equal(card.querySelector('.button.primary').disabled, true);
    card.querySelector('.draft-actions .button.secondary:last-child').click();
    assert.equal(target.value, 'server value');
    assert.equal(card.querySelector('.draft-stale').hidden, true);
  } finally { view.close(); }
});

test('terminal sessions show drafts read-only and never permit rehearsal approval', async () => {
  const view = await setup(async () => fixture({ session: { id: 's1', status: 'stopped', modelEnabled: true,
    drafts: [{ id: 'd1', target: 'team', body: 'draft', revision: 1, digest: 'a', status: 'pending', needsApproval: true }],
    segments: [], decisions: [],
  } }));
  try {
    const card = view.doc.querySelector('[data-draft-id="d1"]');
    assert.equal(card.querySelector('.draft-target').disabled, true);
    assert.equal(card.querySelector('.draft-body').disabled, true);
    assert.equal(card.querySelector('.button.primary').disabled, true);
    assert.match(card.textContent, /would require approval/);
    assert.equal(view.calls.some((call) => call.tool === 'apollo_live_review_draft'), false);
  } finally { view.close(); }
});

test('joining session cannot edit or review drafts before runtime opens review', async () => {
  const view = await setup(async () => fixture({ session: { id: 's1', status: 'joining', modelEnabled: true,
    drafts: [{ id: 'd1', target: 'team', body: 'draft', revision: 1, digest: 'a', status: 'pending' }],
    segments: [], decisions: [],
  } }));
  try {
    const card = view.doc.querySelector('[data-draft-id="d1"]');
    assert.equal(card.querySelector('.draft-target').disabled, true);
    assert.equal(card.querySelector('.button.primary').disabled, true);
  } finally { view.close(); }
});

test('recap requests markdown and downloads an md file', async () => {
  const view = await setup(async (tool) => tool === 'apollo_live_recap'
    ? { markdown: '# Rehearsal recap', segmentCount: 2, draftCount: 1, truncated: false }
    : fixture({ session: { id: 's1', status: 'stopped', segments: [], decisions: [], drafts: [] } }));
  try {
    let filename = '';
    view.dom.window.URL.createObjectURL = () => 'blob:recap';
    view.dom.window.URL.revokeObjectURL = () => {};
    const originalClick = view.dom.window.HTMLAnchorElement.prototype.click;
    view.dom.window.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
    view.doc.getElementById('recap').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(filename, 'apollo-live-shadow-recap.md');
    assert.equal(view.calls.some((call) => call.tool === 'apollo_live_recap'), true);
    view.dom.window.HTMLAnchorElement.prototype.click = originalClick;
  } finally { view.close(); }
});

test('#8391 downloads plain text and labels saved meetings', async () => {
  const state = fixture({ session: { id: 'current', status: 'ended', startedAtMs: 1800000000000,
    totalSegments: 782, segments: [], decisions: [], drafts: [] }, history: [
      { id: 'a'.repeat(64), meetingUrl: 'https://meet.google.com/aaa-bbbb-ccc', startedAtMs: 1799900000000, segmentCount: 400 }
    ] });
  const view = await setup(async tool => tool === 'apollo_live_export' || tool === 'apollo_live_history'
    ? { text: '[0:00] Speaker\nReadable words\n', filename: 'apollo-live-unique-transcript.txt' } : state);
  try {
    let blob, filename;
    view.dom.window.URL.createObjectURL = value => { blob = value; return 'blob:transcript'; };
    view.dom.window.URL.revokeObjectURL = () => {};
    view.dom.window.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
    view.doc.getElementById('export').click();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(filename, 'apollo-live-unique-transcript.txt');
    assert.match(blob.type, /text\/plain/);
    const content = await new Promise(resolve => { const r = new view.dom.window.FileReader(); r.onload = () => resolve(r.result); r.readAsText(blob); });
    assert.equal(content, '[0:00] Speaker\nReadable words\n');
    assert.match(view.doc.getElementById('history-note').textContent, /latest 200.*all retained/);
    assert.match(view.doc.getElementById('saved-meetings').textContent, /Meeting ·.*aaaaaaaa/);
    view.doc.getElementById('saved-meetings').querySelector('button').click();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(view.calls.find(c => c.tool === 'apollo_live_history').args.id, 'a'.repeat(64));
  } finally { view.close(); }
});

test('phase choice is limited to release allowedPhases and explicit pricing is sent', async () => {
  const view = await setup(async () => fixture({ release: { allowedPhases: ['shadow', 'read_only'], checks: { acceptance: true } },
    configured: { provider: 'vexa', decisionEngine: 'openai', baseUrl: 'https://vexa.example', hasApiKey: true },
  }));
  try {
    const doc = view.doc;
    const phase = doc.getElementById('phase-choice');
    assert.equal(phase.querySelector('[value="read_only"]').disabled, false);
    assert.equal(phase.querySelector('[value="actions"]').disabled, true);
    phase.value = 'read_only'; phase.dispatchEvent(new view.dom.window.Event('change'));
    doc.getElementById('monthly-budget').value = '30';
    doc.getElementById('input-price').value = '1.25';
    doc.getElementById('output-price').value = '5';
    doc.getElementById('provider-choice').value = 'recall';
    doc.getElementById('provider-choice').dispatchEvent(new view.dom.window.Event('change'));
    doc.getElementById('recall-url').value = 'https://recall.example';
    doc.getElementById('recall-key').value = 'secret';
    doc.getElementById('configure-form').dispatchEvent(new view.dom.window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const request = view.calls.find((call) => call.tool === 'apollo_live_configure');
    assert.equal(request.args.phase, 'read_only');
    assert.equal(request.args.provider, 'recall');
    assert.equal(request.args.recallApiKey, 'secret');
    assert.equal(request.args.monthlyBudgetUsd, 30);
    assert.equal(request.args.inputPricePerMillion, 1.25);
    assert.equal(request.args.outputPricePerMillion, 5);
  } finally { view.close(); }
});

test('execution requires fresh online actions release and sends only fixed operation fields', async () => {
  const draft = { id: 'd1', target: 'team', body: 'draft', revision: 2, digest: 'digest-2', status: 'approved_for_rehearsal' };
  const status = fixture({ phase: 'actions', release: { allowedPhases: ['shadow', 'read_only', 'actions'], checks: {} },
    session: { id: 's1', status: 'transcribing', hostVerified: true, modelEnabled: true, drafts: [draft], segments: [], decisions: [],
      executions: [{ operation: 'project.list', state: 'confirmed' }, { operation: 'meeting.chat', state: 'awaiting_approval' }] },
  });
  const view = await setup(async () => status);
  try {
    const doc = view.doc;
    assert.match(doc.getElementById('actions').textContent, /awaiting_approval/);
    const card = doc.querySelector('[data-draft-id="d1"]');
    card.querySelector('.operation-choice').value = 'meeting.chat';
    card.querySelector('.operation-choice').dispatchEvent(new view.dom.window.Event('change'));
    assert.equal(card.querySelector('.execution-form button').disabled, false);
    const before = view.calls.filter((call) => call.tool === 'apollo_live_status').length;
    card.querySelector('.execution-form button').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const request = view.calls.find((call) => call.tool === 'apollo_live_execute_draft');
    assert.deepEqual(request.args, { sessionId: 's1', draftId: 'd1', expectedRevision: 2, expectedDigest: 'digest-2', operation: 'meeting.chat' });
    assert.ok(view.calls.filter((call) => call.tool === 'apollo_live_status').length > before);
  } finally { view.close(); }
});

test('offline or unreleased actions never call execution tool', async () => {
  const draft = { id: 'd1', target: 'team', body: 'draft', revision: 2, digest: 'digest-2', status: 'approved_for_rehearsal' };
  const view = await setup(async () => fixture({ phase: 'shadow', release: { allowedPhases: ['shadow'], checks: {} },
    session: { id: 's1', status: 'transcribing', drafts: [draft], segments: [], decisions: [] },
  }));
  try {
    const button = view.doc.querySelector('.execution-form button');
    assert.equal(button.disabled, true);
    view.dom.window.dispatchEvent(new view.dom.window.Event('offline'));
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(view.calls.some((call) => call.tool === 'apollo_live_execute_draft'), false);
  } finally { view.close(); }
});

test('calendar import does not arm events; one event needs explicit consent and fresh status', async () => {
  let calendar = [{ id: 'event-1', summary: 'Planning', meetingUrl: 'https://meet.google.com/abc-defg-hij', startMs: 2100000000000, endMs: 2100003600000, status: 'pending' }];
  const view = await setup(async (tool) => {
    if (tool === 'apollo_live_calendar_approve') calendar = [{ ...calendar[0], status: 'approved' }];
    return fixture({ calendar, configured: { baseUrl: 'https://vexa.example', hasApiKey: true, decisionEngine: 'openai', hasOpenAiKey: true } });
  });
  try {
    const doc = view.doc;
    const card = doc.querySelector('[data-event-id="event-1"]');
    assert.equal(view.calls.some((call) => call.tool === 'apollo_live_calendar_approve'), false);
    const button = card.querySelector('.button.primary');
    assert.equal(button.disabled, true);
    card.querySelector('input[type=text]').value = 'Alex Rivera';
    card.querySelector('input[type=text]').dispatchEvent(new view.dom.window.Event('input'));
    card.querySelectorAll('input[type=checkbox]')[0].click();
    card.querySelectorAll('input[type=checkbox]')[1].click();
    assert.equal(button.disabled, false);
    const priorStatuses = view.calls.filter((call) => call.tool === 'apollo_live_status').length;
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const approve = view.calls.find((call) => call.tool === 'apollo_live_calendar_approve');
    assert.deepEqual(approve.args, { id: 'event-1', consentConfirmed: true, modelConsentConfirmed: true, hostSpeakerId: 'Alex Rivera' });
    assert.ok(view.calls.filter((call) => call.tool === 'apollo_live_status').length > priorStatuses);
    assert.equal(doc.querySelector('[data-event-id="event-1"] input[type=checkbox]').checked, false);
  } finally { view.close(); }
});

test('only provider-verified hosts can be bound, with a fresh status check', async () => {
  const session = { id: 's1', status: 'transcribing', segments: [], decisions: [],
    providerStatus: { participants: [{ participantId: 'guest', displayName: 'Guest', isHost: false }, { participantId: 'host', displayName: 'Host', isHost: true }] } };
  const view = await setup(async () => fixture({ session }));
  try {
    const doc = view.doc;
    assert.equal(doc.getElementById('host-binding').hidden, false);
    assert.deepEqual([...doc.querySelectorAll('#verified-host option')].map((option) => option.value), ['host']);
    doc.getElementById('bind-host').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(view.calls.find((call) => call.tool === 'apollo_live_bind_host').args, { sessionId: 's1', participantId: 'host' });
  } finally { view.close(); }
});

test('provider deletion is separate from local deletion and requires a stopped session confirmation', async () => {
  const view = await setup(async () => fixture({ session: { id: 's1', status: 'stopped', segments: [], decisions: [] } }));
  try {
    const doc = view.doc;
    assert.equal(doc.getElementById('provider-delete-row').hidden, false);
    assert.equal(doc.getElementById('provider-delete').disabled, true);
    doc.getElementById('provider-delete-confirm').click();
    doc.getElementById('provider-delete').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(view.calls.find((call) => call.tool === 'apollo_live_delete_provider_data').args, { sessionId: 's1', confirmed: true });
    assert.equal(view.calls.some((call) => call.tool === 'apollo_live_delete'), false);
  } finally { view.close(); }
});

test('webhook address is derived from public base and top-level usage is shown without guessed prices', async () => {
  const view = await setup(async () => fixture({
    configured: { baseUrl: 'https://vexa.example', hasApiKey: true, publicBaseUrl: 'https://orbit.example' },
    usage: { inputTokens: 120, outputTokens: 50, costUsd: 0.42 },
  }));
  try {
    assert.match(view.doc.getElementById('webhook-ingress').textContent, /https:\/\/orbit\.example\/api\/plugins\/orbit-apollo-live\/webhooks\/recall/);
    assert.match(view.doc.getElementById('usage-state').textContent, /costUsd: 0\.42/);
  } finally { view.close(); }
});

test('ICS and acceptance imports require selected local files and never trigger automatically', async () => {
  const view = await setup(async () => fixture());
  try {
    const doc = view.doc;
    assert.equal(view.calls.some((call) => call.tool === 'apollo_live_calendar_import' || call.tool === 'apollo_live_acceptance_import'), false);
    const ics = doc.getElementById('ics-file');
    Object.defineProperty(ics, 'files', { configurable: true, value: [{ size: 80, text: async () => 'BEGIN:VCALENDAR\nEND:VCALENDAR' }] });
    ics.dispatchEvent(new view.dom.window.Event('change'));
    doc.getElementById('import-ics').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(view.calls.find((call) => call.tool === 'apollo_live_calendar_import').args, { ics: 'BEGIN:VCALENDAR\nEND:VCALENDAR' });
    const evidence = doc.getElementById('evidence-file');
    Object.defineProperty(evidence, 'files', { configurable: true, value: [{ size: 40, text: async () => '{"passed":true}' }] });
    evidence.dispatchEvent(new view.dom.window.Event('change'));
    doc.getElementById('import-evidence').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(view.calls.find((call) => call.tool === 'apollo_live_acceptance_import').args, { evidence: { passed: true } });
  } finally { view.close(); }
});

test('connected catalog fills a saved draft target/body and execution sends no arbitrary parameters', async () => {
  let draft = { id: 'd1', target: '', body: '', revision: 1, digest: 'one', status: 'pending' };
  const status = () => fixture({ phase: 'actions', release: { allowedPhases: ['shadow', 'actions'], checks: {} },
    session: { id: 's1', status: 'transcribing', hostVerified: true, drafts: [draft], segments: [], decisions: [] } });
  const view = await setup(async (tool, args) => {
    if (tool === 'apollo_live_connected_tools') return { tools: [
      { name: 'docs.search', description: 'Read documents', readOnly: true, schema: { type: 'object' } },
      { name: 'docs.write', description: 'Write documents', readOnly: false, schema: {} },
    ] };
    if (tool === 'apollo_live_edit_draft') draft = { ...draft, target: args.target, body: args.body, revision: 2, digest: 'two' };
    return status();
  });
  try {
    const card = view.doc.querySelector('[data-draft-id="d1"]');
    const operation = card.querySelector('.operation-choice');
    operation.value = 'connected.read'; operation.dispatchEvent(new view.dom.window.Event('change'));
    card.querySelector('.connected-chooser input').value = 'demo';
    card.querySelector('.connected-chooser input').dispatchEvent(new view.dom.window.Event('input'));
    card.querySelector('.connected-chooser button').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(view.calls.find((call) => call.tool === 'apollo_live_connected_tools').args, { project: 'demo' });
    assert.deepEqual([...card.querySelectorAll('.connected-chooser select option')].map((option) => option.value), ['docs.search']);
    assert.match(card.querySelector('.connected-doc').textContent, /Read documents/);
    card.querySelector('.connected-chooser textarea').value = '{"query":"risk"}';
    card.querySelectorAll('.connected-chooser button')[1].click();
    assert.equal(card.querySelector('.draft-target').value, 'docs.search');
    assert.equal(card.querySelector('.draft-body').value, '{"project":"demo","args":{"query":"risk"}}');
    [...card.querySelectorAll('.draft-actions button')].find(button => button.textContent === 'Save draft').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const edit = view.calls.find((call) => call.tool === 'apollo_live_edit_draft');
    assert.equal(edit.args.target, 'docs.search');
    card.querySelector('.execution-form button.button.danger').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const execute = view.calls.find((call) => call.tool === 'apollo_live_execute_draft');
    assert.deepEqual(execute.args, { sessionId: 's1', draftId: 'd1', expectedRevision: 2, expectedDigest: 'two', operation: 'connected.read' });
  } finally { view.close(); }
});

test('semantic recap needs separate model consent and renders untrusted text safely', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const view = await setup(async (tool) => tool === 'apollo_live_semantic_recap'
    ? { summary: hostile, decisions: [], actionItems: [], openQuestions: [] }
    : fixture({ session: { id: 's1', status: 'transcribing', modelEnabled: true, drafts: [], segments: [], decisions: [] } }));
  try {
    const doc = view.doc;
    assert.equal(doc.getElementById('semantic-recap').disabled, true);
    assert.equal(view.calls.some((call) => call.tool === 'apollo_live_semantic_recap'), false);
    doc.getElementById('semantic-consent').click();
    doc.getElementById('semantic-recap').click();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(view.calls.find((call) => call.tool === 'apollo_live_semantic_recap').args, { sessionId: 's1', modelConsentConfirmed: true });
    assert.equal(doc.querySelector('#semantic-result img'), null);
    assert.match(doc.getElementById('semantic-result').textContent, /<img src=x/);
    assert.equal(doc.getElementById('semantic-consent').checked, false);
    assert.equal(doc.getElementById('semantic-download').disabled, false);
  } finally { view.close(); }
});

test('#8132 phase zero shows own provider setup and hides unavailable managed plan', async () => {
  const view = await setup(async () => fixture());
  try {
    assert.equal(view.doc.getElementById('managed-plan').hidden, true);
    assert.equal(view.doc.getElementById('own-provider-settings').open, true);
    assert.equal(view.doc.getElementById('diagnostics').open, false);
    assert.match(view.doc.getElementById('meeting-coverage').textContent, /billed by Vexa.*Not covered by Sivants/);
    view.doc.getElementById('consent').click();
    assert.equal(view.doc.getElementById('join').disabled, false);
  } finally { view.close(); }
});

test('#8132 meeting tabs support arrows, preserve draft editing, and show queue previews', async () => {
  const view = await setup(async () => fixture({session:{id:'s',status:'transcribing',drafts:[{id:'d',summary:'Follow up',body:'Draft text',target:'Team',status:'pending',revision:1,digest:'a'}]}}));
  try {
    view.doc.querySelector('.review-preview-row').click();
    assert.equal(view.doc.getElementById('view-review').hidden, false);
    assert.equal(view.doc.activeElement.className, 'button secondary draft-edit');
    const field = view.doc.activeElement; field.value = 'My edit'; field.dispatchEvent(new view.dom.window.Event('input'));
    view.doc.getElementById('tab-review').dispatchEvent(new view.dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
    assert.equal(view.doc.getElementById('tab-settings').getAttribute('aria-selected'),'true');
    view.doc.getElementById('tab-review').click(); assert.equal(field.value,'My edit');
  } finally { view.close(); }
});

test('#8132 server platform map and legacy provider fallback both block unsupported links', async () => {
  for (const status of [fixture(), managedFixture()]) {
    const view = await setup(async () => status);
    try {
      view.doc.getElementById('consent').click();
      const input = view.doc.getElementById('meeting-url'); input.value='https://us02web.zoom.us/j/123456789'; input.dispatchEvent(new view.dom.window.Event('input'));
      assert.equal(view.doc.getElementById('join').disabled,true);
      assert.match(view.doc.getElementById('platform-detection').textContent,/Zoom.*not available/);
      view.doc.getElementById('join-form').dispatchEvent(new view.dom.window.Event('submit',{cancelable:true}));
      assert.equal(view.calls.some(call=>call.tool==='apollo_live_join'),false);
      input.value='https://meet.google.com.evil.test/abc-defg-hij'; input.dispatchEvent(new view.dom.window.Event('input'));
      assert.equal(view.doc.getElementById('join').disabled,true);
    } finally { view.close(); }
  }
});

test('#8132 managed AI uses its explicit service price without requiring a local API key', async () => {
  const view = await setup(async () => managedFixture());
  try {
    view.doc.getElementById('consent').click(); view.doc.getElementById('model-consent').click();
    assert.match(view.doc.getElementById('model-consent').parentElement.textContent,/Included AI processing/);
    assert.equal(view.doc.getElementById('join').disabled,false);
    view.doc.getElementById('join-form').dispatchEvent(new view.dom.window.Event('submit',{cancelable:true}));
    await new Promise(resolve=>setTimeout(resolve,15));
    const call=view.calls.find(call=>call.tool==='apollo_live_join');
    assert.equal(call.args.aiSource,'managed'); assert.equal(call.args.modelConsentConfirmed,false);
    assert.equal(view.doc.getElementById('consent').checked,false);
  } finally { view.close(); }
});

test('#8132 managed unknown AI pricing or missing credit capability never enables paid AI', async () => {
  for (const [pricing, creditSpending] of [['undecided',true],['credits',false]]) {
    const status=managedFixture(); status.entitlement.ai={pricing,priceMessage:'Service rate',minimumToStart:2};
    status.entitlement.spend.authorized=true;status.capabilities.creditSpending=creditSpending;
    status.session={id:'s',status:'transcribing',modelEnabled:true,drafts:[]};
    const view=await setup(async()=>status);
    try {
      assert.equal(view.doc.getElementById('model-consent').disabled,true);
      view.doc.getElementById('semantic-consent').click();
      assert.equal(view.doc.getElementById('semantic-recap').disabled,true);
      view.doc.getElementById('semantic-recap').click();
      assert.equal(view.calls.some(call=>call.tool==='apollo_live_semantic_recap'),false);
    } finally { view.close(); }
  }
});

test('#8132 own-provider join does not depend on managed account or balance availability', async () => {
  const view=await setup(async()=>fixture({service:'byo',serviceAvailable:false,entitlement:null,entitlementError:'Usage offline',account:{signedIn:false}}));
  try {view.doc.getElementById('consent').click();assert.equal(view.doc.getElementById('join').disabled,false);}
  finally {view.close();}
});

test('#8132 uncovered warning renders only service policy, links shared spending settings, and keeps Stop', async () => {
  const status=managedFixture({session:{id:'s',status:'transcribing',usage:{coverage:'uncovered',uncoveredReason:'limit_reached',creditsCharged:6,policy:{message:'Service policy says observation is paused.'}},receipt:{durationSec:600,includedSec:540,meetingCredits:6,final:false}}});
  status.entitlement.spend={authorized:true,limit:12,spentThisPeriod:6};
  const view=await setup(async()=>status);
  try {
    assert.match(view.doc.getElementById('coverage-warning').textContent,/Service policy says observation is paused/);
    assert.doesNotMatch(view.doc.getElementById('coverage-warning').textContent,/5 min|grace/);
    assert.match(view.doc.getElementById('credit-used').textContent,/6 credits used/);
    assert.equal(view.doc.getElementById('meeting-attention').hidden,false);
    assert.equal(view.doc.getElementById('mobile-stop-bar').hidden,false);
    assert.equal(view.doc.getElementById('coverage-stop').disabled,false);
    assert.equal(view.doc.getElementById('coverage-stop').disabled,view.doc.getElementById('kill').disabled);
    assert.equal(view.doc.getElementById('receipt-state').textContent,'Pending');
    assert.equal(view.doc.querySelectorAll('#credit-authorized').length,1);
    Object.defineProperty(view.dom.window.navigator,'onLine',{configurable:true,value:false});
    view.dom.window.dispatchEvent(new view.dom.window.Event('offline'));
    assert.equal(view.doc.getElementById('coverage-stop').disabled,true);
  } finally {view.close();}
});

test('#8132 credit authorization restores confirmed ON after failed off and disables offline controls', async () => {
  const status=managedFixture();status.entitlement.spend.authorized=true;
  const view=await setup(async tool=>{if(tool==='apollo_live_set_spend')throw new Error('Service refused change');return status;});
  try {
    const toggle=view.doc.getElementById('credit-authorized');toggle.click();
    assert.equal(toggle.disabled,true);
    await new Promise(resolve=>setTimeout(resolve,15));
    assert.equal(toggle.checked,true);assert.match(view.doc.getElementById('notice').textContent,/not confirmed/);
    assert.deepEqual(view.calls.find(call=>call.tool==='apollo_live_set_spend').args,{authorized:false,limit:20});
    Object.defineProperty(view.dom.window.navigator,'onLine',{configurable:true,value:false});
    view.dom.window.dispatchEvent(new view.dom.window.Event('offline'));
    assert.equal(toggle.disabled,true);assert.equal(view.doc.getElementById('credit-limit').disabled,true);
    toggle.click();assert.equal(toggle.checked,true);
  } finally {view.close();}
});

test('#8132 no spending or purchase tools run from undeclared capabilities', async () => {
  const status=managedFixture();status.capabilities.tools=['apollo_live_join'];
  const view=await setup(async()=>status);
  try {
    assert.equal(view.doc.getElementById('credit-controls').hidden,true);
    assert.equal(view.doc.getElementById('add-credits').hidden,true);
    view.doc.getElementById('save-spend').click();
    assert.equal(view.calls.some(call=>call.tool==='apollo_live_set_spend'),false);
  } finally {view.close();}
});

test('#8132 theme messages check parent source and origin and accept only whitelisted colors', async () => {
  const view=await setup(async()=>fixture());
  try {
    const message=(origin,source,tokens,mode='dark')=>view.dom.window.dispatchEvent(new view.dom.window.MessageEvent('message',{origin,source,data:{type:'orbit:theme',mode,tokens}}));
    const root=view.doc.documentElement;
    message('https://evil.test',view.dom.window,{'--parchment-background':'#111111'});assert.notEqual(root.dataset.theme,'dark');
    message('http://localhost',null,{'--parchment-background':'#111111'});assert.notEqual(root.dataset.theme,'dark');
    message('http://localhost',view.dom.window,{'--theme-color-background':'rgb(27, 28, 25)','--parchment-background':'url(https://evil.test)','--unknown':'#ffffff'});
    assert.equal(root.dataset.theme,'dark');assert.equal(root.style.getPropertyValue('--theme-color-background'),'rgb(27, 28, 25)');
    assert.equal(root.style.getPropertyValue('--parchment-background'),'');assert.equal(root.style.getPropertyValue('--unknown'),'');
    message('http://localhost',view.dom.window,{},'system');assert.equal(root.dataset.theme,'dark');
  } finally {view.close();}
});
