import assert from 'node:assert/strict';
import test from 'node:test';
import configuration from '../defaults/plugins/orbit-apollo-live/configuration.js';

const { readPreferences, savePreferences } = configuration;
function vault() {
  const secrets = new Map();
  return { secrets, getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value) };
}

test('defaults expose safe public state but never stored secret values', async () => {
  const api = vault();
  assert.deepEqual(readPreferences(api), {
    provider: 'vexa', decisionEngine: 'openai', phase: 'shadow', assistantAgent: 'sivants', assistantModel: '', codexChatThreadId: '', meetingDisplayName: '', assistantDefaultEnabled: true,
    recallBaseUrl: 'https://us-east-1.recall.ai', publicBaseUrl: '', voiceEnabled: false, speakInMeeting: false,
    monthlyBudgetUsd: null, inputPricePerMillion: null, outputPricePerMillion: null,
    jevBaseUrl: 'https://api.typesafe.ai', hasRecallApiKey: false,
    hasJevApiKey: false, hasRecallWebhookSecret: false, hasClaudeApiKey: false,
  });
  const saved = await savePreferences(api, { provider: 'recall', decisionEngine: 'jev',
    recallBaseUrl: 'https://eu-central-1.recall.ai', publicBaseUrl: 'https://apollo.example',
    recallApiKey: 'recall-secret', jevApiKey: 'jev-secret', recallWebhookSecret: 'whsec_test',
    monthlyBudgetUsd: 20, inputPricePerMillion: 1, outputPricePerMillion: 2,
    baseUrl: 'http://127.0.0.1:18056', apiKey: 'vexa-legacy-key',
    openAiApiKey: 'fixture-openai-legacy-key', jevBaseUrl: 'https://api.typesafe.ai' });
  assert.equal(saved.provider, 'recall');
  assert.equal(saved.hasRecallApiKey, true);
  assert.equal(saved.hasJevApiKey, true);
  assert.equal(saved.hasRecallWebhookSecret, true);
  assert.equal(JSON.stringify(saved).includes('recall-secret'), false);
  assert.equal(api.secrets.get('RECALL_API_KEY'), 'recall-secret');
  assert.equal(api.secrets.get('JEV_API_KEY'), 'jev-secret');
  assert.equal(api.secrets.has('BASE_URL'), false);
  assert.equal(api.secrets.has('API_KEY'), false);
  assert.equal(api.secrets.has('OPENAI_API_KEY'), false);
  assert.equal(api.secrets.get('PREFERENCES').includes('recall-secret'), false);
});

test('phase gate and URL validation reject unsafe configuration before vault changes', async () => {
  const api = vault();
  for (const args of [
    { phase: 'actions' }, { provider: 'other' }, { decisionEngine: 'other' },
    { recallBaseUrl: 'https://evil.example' },
    { publicBaseUrl: 'https://user:pass@apollo.example' },
    { publicBaseUrl: 'https://apollo.example/path' },
    { publicBaseUrl: 'http://apollo.example' },
    { jevBaseUrl: 'https://jev.example' },
    { monthlyBudgetUsd: 1 },
    { voiceEnabled: 'true' },
    { unexpected: true },
  ]) await assert.rejects(async () => (await savePreferences(api, args, ['shadow'])), TypeError);
  assert.equal(api.secrets.size, 0);
  const allowed = await savePreferences(api, { phase: 'read_only' }, ['shadow', 'read_only']);
  assert.equal(allowed.phase, 'read_only');
});

test('blank keys preserve values, clear flags remove only their own vault entries', async () => {
  const api = vault();
  await savePreferences(api, { recallApiKey: 'one', jevApiKey: 'two', recallWebhookSecret: 'three' });
  await savePreferences(api, { recallApiKey: '', jevApiKey: '', recallWebhookSecret: '' });
  assert.equal(api.secrets.get('RECALL_API_KEY'), 'one');
  assert.equal(api.secrets.get('JEV_API_KEY'), 'two');
  assert.equal(api.secrets.get('RECALL_WEBHOOK_SECRET'), 'three');
  const after = await savePreferences(api, { clearRecallKey: true, clearJevKey: true, clearWebhookSecret: true });
  assert.equal(after.hasRecallApiKey, false);
  assert.equal(after.hasJevApiKey, false);
  assert.equal(after.hasRecallWebhookSecret, false);
  await assert.rejects(async () => (await savePreferences(api, { clearRecallKey: true, recallApiKey: 'new' })), /set and clear/);
});

test('corrupt or secret-bearing saved preferences fail closed', async () => {
  const api = vault();
  await api.setSecret('PREFERENCES', '{bad json');
  assert.throws(() => readPreferences(api), /Invalid saved preferences/);
  await api.setSecret('PREFERENCES', JSON.stringify({ provider: 'vexa', recallApiKey: 'fixture-should-not-be-here' }));
  assert.throws(() => readPreferences(api), /Invalid saved preferences/);
});
test('managed-capable hosts default to Sivants capture while explicit provider choices persist', async () => {
 const api=vault();api.meetingCapture=async()=>({});
 assert.equal(readPreferences(api,{provider:'recall'}).provider,'managed');
 await savePreferences(api,{provider:'recall'});
 assert.equal(readPreferences(api).provider,'recall');
});
