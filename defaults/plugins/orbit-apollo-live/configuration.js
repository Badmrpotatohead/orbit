'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULTS = Object.freeze({ provider: 'vexa', decisionEngine: 'openai', phase: 'shadow',
  recallBaseUrl: 'https://us-east-1.recall.ai', publicBaseUrl: '', voiceEnabled: false, speakInMeeting: false,
  monthlyBudgetUsd: null, inputPricePerMillion: null, outputPricePerMillion: null,
  assistantAgent: 'sivants', assistantModel: '', codexChatThreadId: '', meetingDisplayName: '', assistantDefaultEnabled: true });
const PUBLIC_KEYS = new Set(Object.keys(DEFAULTS));
const IGNORED_LEGACY_KEYS = new Set(['baseUrl', 'apiKey', 'openAiApiKey', 'clearOpenAiKey']);
// These pairs name vault entries; none contain credential values.
const SECRET_FIELDS = Object.fromEntries([['recallApiKey', 'RECALL_API_KEY'], ['jevApiKey', 'JEV_API_KEY'],
  ['recallWebhookSecret', 'RECALL_WEBHOOK_SECRET'], ['claudeApiKey', 'CLAUDE_API_KEY']]);
const CLEAR_FIELDS = Object.fromEntries([['clearRecallKey', 'RECALL_API_KEY'], ['clearJevKey', 'JEV_API_KEY'],
  ['clearWebhookSecret', 'RECALL_WEBHOOK_SECRET'], ['clearClaudeKey', 'CLAUDE_API_KEY']]);
const PHASES = new Set(['shadow', 'read_only', 'actions']);

function origin(value, kind) {
  if (typeof value !== 'string' || value.length > 2048) throw new TypeError(`Invalid ${kind} URL`);
  let url;
  try { url = new URL(value); } catch { throw new TypeError(`Invalid ${kind} URL`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/' || (kind === 'Recall' && url.port)) throw new TypeError(`Invalid ${kind} URL`);
  if (kind === 'Recall') {
    if (!/^(?:us-east-1|us-west-2|eu-central-1|ap-northeast-1)\.recall\.ai$/.test(url.hostname)) {
      throw new TypeError('Recall URL must use an official region');
    }
  } else {
    if (url.hostname === 'localhost' || url.hostname.endsWith('.localhost') ||
        url.hostname.endsWith('.local') || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) ||
        url.hostname.startsWith('[')) throw new TypeError('Public URL must use a public HTTPS host');
  }
  return url.origin;
}

function validate(preferences, allowedPhases = ['shadow']) {
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences) ||
      Object.keys(preferences).some(key => !PUBLIC_KEYS.has(key))) throw new TypeError('Invalid saved preferences');
  const value = { ...DEFAULTS, ...preferences };
  if (typeof value.meetingDisplayName !== 'string' || value.meetingDisplayName.length > 200 ||
      typeof value.assistantDefaultEnabled !== 'boolean' || typeof value.speakInMeeting !== 'boolean') throw new TypeError('Invalid meeting defaults');
  value.meetingDisplayName = value.meetingDisplayName.trim();
  if (value.speakInMeeting && value.provider !== 'managed') throw new TypeError('Public voice uses Sivants capture. Turn it off before selecting your own provider.');
  if (typeof value.codexChatThreadId !== 'string' || value.codexChatThreadId !== '' && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.codexChatThreadId)) throw new TypeError('Enter a valid Codex chat ID.');
  if (!['sivants', 'codex', 'codex-chat', 'muse-code', 'claude-api', 'grok-build'].includes(value.assistantAgent) || typeof value.assistantModel !== 'string' ||
      value.assistantModel !== '' && !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(value.assistantModel)) throw new TypeError('Invalid meeting agent or model');
  if (!['vexa', 'recall', 'managed'].includes(value.provider) || !['openai', 'jev'].includes(value.decisionEngine) ||
      !PHASES.has(value.phase) || !(Array.isArray(allowedPhases) || allowedPhases instanceof Set) ||
      !new Set(allowedPhases).has(value.phase) || typeof value.voiceEnabled !== 'boolean') {
    throw new TypeError('Invalid provider, engine, phase, or voice setting');
  }
  value.recallBaseUrl = origin(value.recallBaseUrl, 'Recall');
  value.publicBaseUrl = value.publicBaseUrl === '' ? '' : origin(value.publicBaseUrl, 'Public');
  for (const key of ['monthlyBudgetUsd', 'inputPricePerMillion', 'outputPricePerMillion']) {
    const number = value[key];
    if (number !== null && (typeof number !== 'number' || !Number.isFinite(number) ||
        number < (key === 'monthlyBudgetUsd' ? 0.01 : 0) || number > (key === 'monthlyBudgetUsd' ? 1_000_000 : 1_000))) {
      throw new TypeError(`Invalid ${key}`);
    }
  }
  if (value.monthlyBudgetUsd !== null &&
      (value.inputPricePerMillion === null || value.outputPricePerMillion === null)) {
    throw new TypeError('Monthly budget requires both token prices');
  }
  return value;
}

function publicStatus(api, value) {
  // Preserve #8219's existing plugin setting while exposing one explicit choice
  // in the join UI. Saving a selection synchronizes this compatibility key.
  const legacyAgent = api.getSecret('ASSISTANT_AGENT');
  if (legacyAgent) value = { ...value, assistantAgent: ['sivants', 'codex', 'codex-chat', 'muse-code', 'claude-api', 'grok-build'].includes(legacyAgent) ? legacyAgent : 'unavailable' };
  return { ...value, jevBaseUrl: 'https://api.typesafe.ai',
    hasClaudeApiKey: Boolean(api.getSecret('CLAUDE_API_KEY')),
    hasRecallApiKey: Boolean(api.getSecret('RECALL_API_KEY')),
    hasJevApiKey: Boolean(api.getSecret('JEV_API_KEY')),
    hasRecallWebhookSecret: Boolean(api.getSecret('RECALL_WEBHOOK_SECRET')) };
}

// Local installation settings contain only connection metadata. They cannot
// enable live actions, voice, model processing, or supply credentials.
async function loadInitialConnection(dataDir) {
  const file = path.join(dataDir, 'initial-connection.json');
  let raw;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 8192) throw new TypeError('Invalid initial connection');
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new TypeError('Invalid initial connection');
  }
  let value;
  try { value = JSON.parse(raw); } catch { throw new TypeError('Invalid initial connection'); }
  const permitted = new Set(['provider', 'recallBaseUrl', 'publicBaseUrl']);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !permitted.has(key)) || value.provider !== 'recall') {
    throw new TypeError('Invalid initial connection');
  }
  const checked = validate(value);
  return Object.fromEntries([...permitted].map(key => [key, checked[key]]));
}

function readPreferences(api, initialConnection = {}) {
  if (!api || typeof api.getSecret !== 'function') throw new TypeError('Secret vault is required');
  const raw = api.getSecret('PREFERENCES');
  let stored = typeof api.meetingCapture === 'function' ? { ...initialConnection, provider: 'managed' } : initialConnection;
  if (raw) {
    if (typeof raw !== 'string' || raw.length > 8192) throw new TypeError('Invalid saved preferences');
    try { stored = JSON.parse(raw); } catch { throw new TypeError('Invalid saved preferences'); }
  }
  return publicStatus(api, validate(stored, PHASES));
}

async function savePreferences(api, args = {}, allowedPhases = ['shadow'], initialConnection = {}) {
  if (!api || typeof api.getSecret !== 'function' || typeof api.setSecret !== 'function' ||
      !args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Invalid preference request');
  const permitted = new Set([...PUBLIC_KEYS, ...IGNORED_LEGACY_KEYS, ...Object.keys(SECRET_FIELDS),
    ...Object.keys(CLEAR_FIELDS), 'jevBaseUrl']);
  if (Object.keys(args).some(key => !permitted.has(key))) throw new TypeError('Unknown preference field');
  if (args.jevBaseUrl !== undefined && args.jevBaseUrl !== '' && args.jevBaseUrl !== 'https://api.typesafe.ai') {
    throw new TypeError('Jev uses its fixed official endpoint');
  }
  const current = readPreferences(api, initialConnection);
  const next = { ...DEFAULTS };
  for (const key of PUBLIC_KEYS) next[key] = Object.prototype.hasOwnProperty.call(args, key) ? args[key] : current[key];
  const checked = validate(next, allowedPhases);
  for (const [field, vaultKey] of Object.entries(SECRET_FIELDS)) {
    const clear = Object.entries(CLEAR_FIELDS).find(([, value]) => value === vaultKey)?.[0];
    if (args[clear] !== undefined && typeof args[clear] !== 'boolean') throw new TypeError('Invalid key clear flag');
    if (args[field] !== undefined && (typeof args[field] !== 'string' || args[field].length > 4096)) {
      throw new TypeError('Invalid API secret');
    }
    if (args[clear] === true && args[field]?.trim()) throw new TypeError('Cannot set and clear a secret together');
  }
  for (const [field, vaultKey] of Object.entries(SECRET_FIELDS)) {
    const clear = Object.entries(CLEAR_FIELDS).find(([, value]) => value === vaultKey)?.[0];
    if (args[clear] === true) await api.setSecret(vaultKey, '');
    else if (args[field]?.trim()) await api.setSecret(vaultKey, args[field].trim());
    if (vaultKey === 'CLAUDE_API_KEY' && (args[clear] === true || args[field]?.trim())) {
      const expected = args[clear] === true ? '' : args[field].trim();
      if ((api.getSecret(vaultKey) || '') !== expected) throw new Error('Orbit could not save the Claude Console key in its vault.');
    }
  }
  await api.setSecret('PREFERENCES', JSON.stringify(checked));
  if (Object.hasOwn(args, 'assistantAgent')) await api.setSecret('ASSISTANT_AGENT', checked.assistantAgent);
  return publicStatus(api, checked);
}

module.exports = { readPreferences, savePreferences, loadInitialConnection };
