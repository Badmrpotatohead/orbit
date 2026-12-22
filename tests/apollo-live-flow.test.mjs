import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { OpenAIDecisionEngine } = require('../defaults/plugins/orbit-apollo-live/decision-engine.js');
const panelDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'defaults', 'plugins', 'orbit-apollo-live');
const html = readFileSync(path.join(panelDir, 'panel.html'), 'utf8');
const panelScript = readFileSync(path.join(panelDir, 'panel.js'), 'utf8');
const meetingUrl = 'https://meet.google.com/abc-defg-hij';

async function until(predicate, label) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('headless panel drives one shadow meeting from opt-in through review, recap, and stop', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'apollo-live-flow-'));
  let runtime;
  t.after(async () => {
    if (runtime) await runtime.dispose();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const secrets = new Map();
  const api = { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value), log() {} };
  const provider = {
    joins: [], leaves: 0, polls: 0, outbound: 0,
    status: { state: 'ready', admission: 'unknown', meetingRowId: null },
    async join(url) { this.joins.push(url); this.status = { state: 'joining', admission: 'unknown', meetingRowId: 17 }; },
    async poll() {
      this.polls += 1;
      return [{ id: 'host-command', text: 'Hey Apollo, email Jane the agenda', isFinal: true,
        speakerId: 'unverified:host', speakerLabel: 'Host', audioSource: 'unknown', startMs: 0, endMs: 100 }];
    },
    async leave() { this.leaves += 1; this.status = { ...this.status, state: 'stopping' }; return { state: 'stopping' }; },
    async checkStopped() { return this.leaves > 0; },
    send() { this.outbound += 1; throw new Error('Outbound provider action attempted'); },
  };
  const modelCalls = [];
  const mockOpenAiFetch = async (url, init) => {
    modelCalls.push({ url, init, body: JSON.parse(init.body) });
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({
      status: 'completed', model: 'gpt-6-luna',
      output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify({
        intent: 'outward', summary: 'Email the agenda to Jane', target: 'Jane', body: 'Here is the agenda.',
        clarification: null, addressedConfidence: 0.99, intentConfidence: 0.98, referentConfidence: 0.97,
      }) }] }],
      usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
    }) };
  };
  runtime = new ApolloLiveRuntime(api, {
    dataDir, providerFactory: () => provider,
    decisionEngineFactory: config => new OpenAIDecisionEngine({ ...config, fetchImpl: mockOpenAiFetch }),
    clock: () => 1000, schedule: () => ({ unref() {} }), unschedule: () => {},
  });
  await runtime.ready;
  const methods = {
    apollo_live_status: () => runtime.status(),
    apollo_live_configure: args => runtime.configure(args),
    // Legacy decision-engine coverage is explicitly enabled by this backend fixture,
    // never by the simplified panel, which always sends false.
    apollo_live_join: args => runtime.join({ ...args, modelConsentConfirmed: true }),
    apollo_live_leave: () => runtime.leave(),
    apollo_live_edit_draft: args => runtime.updateDraft(args),
    apollo_live_review_draft: args => runtime.updateDraft(args, true),
    apollo_live_recap: () => runtime.recap(),
  };
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const doc = dom.window.document;
  const bridgeCalls = [];
  const originalSetTimeout = dom.window.setTimeout.bind(dom.window);
  dom.window.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback, Math.min(delay, 20), ...args);
  dom.window.fetch = async (url, init) => {
    assert.equal(url, '/api/plugins/orbit-apollo-live/call-tool');
    assert.equal(init.credentials, 'same-origin');
    const { tool, args } = JSON.parse(init.body);
    bridgeCalls.push({ tool, args });
    assert.ok(methods[tool], `Unexpected panel tool ${tool}`);
    try {
      const result = await methods[tool](args);
      return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
    } catch (error) {
      return { ok: false, status: 400, json: async () => ({ ok: false, error: error.message }) };
    }
  };
  dom.window.eval(panelScript);
  await until(() => doc.getElementById('session-state').textContent === 'Inactive', 'initial panel status');

  doc.getElementById('base-url').value = 'http://127.0.0.1:18056';
  doc.getElementById('api-key').value = 'dummy-vexa-key';
  doc.getElementById('openai-key').value = 'dummy-openai-key';
  await until(() => !doc.getElementById('configure').disabled, 'configuration enabled');
  doc.getElementById('configure-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await until(() => doc.getElementById('model-key-state').textContent === 'Decision engine key saved', 'saved model key');
  assert.equal(secrets.get('OPENAI_API_KEY'), 'dummy-openai-key');
  assert.equal(doc.getElementById('openai-key').value, '');

  doc.getElementById('meeting-url').value = meetingUrl;
  doc.getElementById('host-speaker').value = 'Host';
  doc.getElementById('assistant-consent').click(); // This fixture tests capture without a private assistant host.
  doc.getElementById('consent').click();
  doc.getElementById('model-consent').click();
  await until(() => !doc.getElementById('join').disabled, 'join enabled');
  doc.getElementById('join-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await until(() => provider.joins.length === 1, 'provider join');
  await runtime.pending;
  await until(() => bridgeCalls.some(call => call.tool === 'apollo_live_join'), 'join request');
  assert.deepEqual(provider.joins, [meetingUrl]);
  assert.equal(bridgeCalls.find(call => call.tool === 'apollo_live_join').args.modelConsentConfirmed, false);
  assert.equal((await runtime.status()).session.modelEnabled, true);

  await runtime.poll();
  await until(() => runtime.record.drafts.length === 1 && runtime.record.modelState.pending === 0, 'model draft');
  await runtime.write;
  assert.equal(modelCalls.length, 1);
  assert.equal(modelCalls[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(modelCalls[0].body.store, false);
  assert.deepEqual(modelCalls[0].body.tools, []);
  assert.equal(modelCalls[0].body.model, 'gpt-6-luna');
  assert.equal(provider.outbound, 0);
  await until(() => doc.querySelector('.draft-card'), 'panel draft');
  const card = doc.querySelector('.draft-card');
  assert.match(card.textContent, /rehearsal only/);
  const firstDraft = runtime.record.drafts[0];
  const staleReview = { sessionId: runtime.record.id, draftId: firstDraft.id,
    expectedRevision: firstDraft.revision, expectedDigest: firstDraft.digest, verdict: 'approve' };

  doc.getElementById('tab-review').click();
  await until(() => !card.querySelector('.draft-actions .button.primary').disabled, 'draft review enabled');
  card.querySelector('.draft-actions .button.primary').click();
  await until(() => runtime.record.drafts[0].status === 'approved_for_rehearsal', 'rehearsal approval');
  assert.equal(provider.outbound, 0);
  const body = card.querySelector('.draft-body');
  await until(() => card.textContent.includes('approved for rehearsal') && !body.disabled, 'review reflected in panel');
  doc.querySelector('[data-draft-filter="approved_for_rehearsal"]').click();
  assert.equal(card.hidden, false);
  card.querySelector('.draft-edit').click();
  assert.equal(card.querySelector('.draft-editor').hidden, false);
  body.value = 'Edited rehearsal copy only.';
  body.dispatchEvent(new dom.window.Event('input'));
  const saveDraft = [...card.querySelectorAll('.draft-actions button')].find(button => button.textContent === 'Save draft');
  await until(() => !saveDraft.disabled, 'draft save enabled');
  saveDraft.click();
  await until(() => runtime.record.drafts[0].body === 'Edited rehearsal copy only.', 'saved draft edit');
  assert.equal(runtime.record.drafts[0].status, 'pending');
  await assert.rejects(runtime.updateDraft(staleReview, true), /Stale draft approval/);
  assert.equal(provider.outbound, 0);

  let recapFilename = '';
  dom.window.URL.createObjectURL = () => 'blob:recap';
  dom.window.URL.revokeObjectURL = () => {};
  dom.window.HTMLAnchorElement.prototype.click = function () { recapFilename = this.download; };
  await until(() => !doc.getElementById('recap').disabled, 'recap enabled');
  doc.getElementById('recap').click();
  await until(() => recapFilename === 'apollo-live-shadow-recap.md', 'recap download');
  assert.match((await runtime.recap()).markdown, /email Jane the agenda/);

  await until(() => !doc.getElementById('kill').disabled, 'kill enabled');
  doc.getElementById('kill').click();
  await runtime.pending;
  await until(() => runtime.record.status === 'stopped', 'verified provider departure');
  assert.equal(provider.leaves, 1);
  assert.equal(runtime.record.drafts[0].status, 'cancelled');
  assert.equal(provider.outbound, 0);
  await until(() => doc.getElementById('session-state').textContent === 'Stopped', 'panel stopped state');
});

test('read-only release permits a verified host to request a fresh project read but blocks outward action', async t => {
  const draft = { id: 'read-1', sessionId: 'session-1', intent: 'answer', target: '', body: '',
    summary: 'List projects', revision: 1, digest: 'read-digest', status: 'pending', executable: false, needsApproval: true,
    plan: { operation: 'project.list' } };
  const status = { mode: 'read_only', configured: { provider: 'vexa', decisionEngine: 'openai', phase: 'read_only', hasApiKey: true },
    release: { allowedPhases: ['shadow', 'read_only', 'actions'], metricsPassed: true, attested: true, checks: {} },
    session: { id: 'session-1', phase: 'read_only', status: 'transcribing', hostVerified: true,
      segments: [], decisions: [], drafts: [draft], executions: [] } };
  const calls = [];
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.fetch = async (_url, init) => {
    const request = JSON.parse(init.body); calls.push(request);
    return { ok: true, status: 200, json: async () => ({ ok: true, result: status }) };
  };
  dom.window.eval(panelScript);
  await until(() => dom.window.document.querySelector('.draft-card'), 'read-only draft');
  const card = dom.window.document.querySelector('.draft-card');
  assert.match(card.querySelector('.draft-plan').textContent, /project\.list/);
  assert.match(dom.window.document.getElementById('release-state').textContent, /operator attestation recorded/);
  const operation = card.querySelector('.operation-choice');
  const execute = card.querySelector('.execution-form button.button.danger');
  assert.equal(execute.disabled, false);
  operation.value = 'queue.create'; operation.dispatchEvent(new dom.window.Event('change'));
  assert.equal(execute.disabled, true);
  operation.value = 'project.list'; operation.dispatchEvent(new dom.window.Event('change'));
  execute.click();
  await until(() => calls.some(call => call.tool === 'apollo_live_execute_draft'), 'read-only execution request');
  assert.equal(calls.find(call => call.tool === 'apollo_live_execute_draft').args.operation, 'project.list');
});

test('answer reply preparation creates a review draft without sending or executing', async t => {
  const source = { id: 'answer-1', sessionId: 'session-1', intent: 'answer', target: '', body: 'The project is on track.',
    summary: 'Answer project status', revision: 1, digest: 'answer-digest', status: 'pending', executable: false, needsApproval: true };
  const outward = { ...source, id: 'reply-1', intent: 'outward', target: 'meeting', summary: 'Reply to host',
    digest: 'reply-digest', status: 'pending' };
  const status = { mode: 'shadow', configured: { provider: 'vexa', decisionEngine: 'openai', phase: 'shadow' },
    release: { allowedPhases: ['shadow'], checks: {} },
    session: { id: 'session-1', phase: 'shadow', status: 'transcribing', hostVerified: false,
      segments: [], decisions: [], drafts: [source], executions: [] } };
  const calls = [];
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.fetch = async (_url, init) => {
    const request = JSON.parse(init.body); calls.push(request);
    if (request.tool === 'apollo_live_prepare_reply') status.session.drafts.push(outward);
    return { ok: true, status: 200, json: async () => ({ ok: true, result: status }) };
  };
  dom.window.eval(panelScript);
  await until(() => dom.window.document.querySelector('[data-draft-id="answer-1"]'), 'answer draft');
  const card = dom.window.document.querySelector('[data-draft-id="answer-1"]');
  const prepare = [...card.querySelectorAll('button')].find(button => button.textContent === 'Prepare reply draft');
  assert.equal(prepare.disabled, false);
  prepare.click();
  await until(() => dom.window.document.querySelector('[data-draft-id="reply-1"]'), 'prepared reply draft');
  assert.deepEqual(calls.find(call => call.tool === 'apollo_live_prepare_reply').args,
    { sessionId: 'session-1', draftId: 'answer-1', expectedRevision: 1, expectedDigest: 'answer-digest' });
  assert.equal(calls.some(call => call.tool === 'apollo_live_execute_draft'), false);
  assert.equal(dom.window.document.querySelector('[data-draft-id="reply-1"] .button.primary').disabled, false);
});

test('confirmed read output is bounded plain text and can be prepared as a reviewed reply', async t => {
  const hostile = '<img src=x onerror=alert(1)>';
  const source = { id: 'research-1', sessionId: 'session-1', intent: 'research', target: 'orbit', body: 'project.md',
    summary: 'Read project', revision: 1, digest: 'research-digest', status: 'pending', executable: false, needsApproval: true };
  const status = { mode: 'read_only', configured: { provider: 'recall', phase: 'read_only' },
    release: { allowedPhases: ['shadow', 'read_only'], metricsPassed: true, attested: true, checks: {} },
    session: { id: 'session-1', status: 'transcribing', phase: 'read_only', hostVerified: true,
      acknowledgments: [{ segmentId: 'one', status: 'played', playbackCompletedMs: 120 },
        { segmentId: 'two', status: 'unknown_outcome', playbackCompletedMs: null }],
      segments: [], decisions: [], drafts: [source], executions: [
        { id: 'read-action', draftId: source.id, operation: 'context.read', status: 'confirmed',
          result: { content: hostile + 'x'.repeat(21000) } },
      ] } };
  const calls = [];
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.fetch = async (_url, init) => {
    const request = JSON.parse(init.body); calls.push(request);
    return { ok: true, status: 200, json: async () => ({ ok: true, result: status }) };
  };
  dom.window.eval(panelScript);
  await until(() => dom.window.document.querySelector('[data-draft-id="research-1"]'), 'research draft');
  const doc = dom.window.document;
  const details = doc.querySelector('#actions .action-result');
  assert.match(doc.getElementById('ack-state').textContent, /played: 1/);
  assert.match(doc.getElementById('ack-state').textContent, /unknown_outcome: 1/);
  assert.match(doc.getElementById('ack-state').textContent, /not measured speech onset/);
  assert.match(details.querySelector('summary').textContent, /truncated/);
  assert.match(details.querySelector('pre').textContent, /<img src=x/);
  assert.equal(details.querySelector('pre').textContent.length <= 20040, true);
  assert.equal(doc.querySelector('#actions img'), null);
  const prepare = [...doc.querySelector('[data-draft-id="research-1"]').querySelectorAll('button')]
    .find(button => button.textContent === 'Prepare reply draft');
  assert.equal(prepare.hidden, false);
  assert.equal(prepare.disabled, false);
  prepare.click();
  await until(() => calls.some(call => call.tool === 'apollo_live_prepare_reply'), 'research reply preparation');
  assert.equal(calls.some(call => call.tool === 'apollo_live_execute_draft'), false);
});
