// Tier-1 response contract at the single MCP result seam (normalizeToolResultContent).
// Each case here is a defect observed live on 2026-07-16, not a hypothetical.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isRedactableSecretValue,
  redactVaultSecrets,
  redactVaultToolResult,
  setVaultRedactionEntries,
} from '../src/vault-redaction.js';

// The real poisoned corpus: the vault doubles as a plugin KV store.
const PLUGIN_JUNK = [
  { service: 'orbit-plugins.orbit-discord.tray-introduced', value: 'true' },
  { service: 'orbit-plugins.last-selected', value: 'orbit-discord' },
  { service: 'multinode_alpha_banner_dismissed_v2.4098.0', value: 'dismissed' },
];
const REAL_SECRET = { service: 'runpod', value: 'rp_fake_5289_secret_value' };

test('a boolean literal is never rewritten into a vault tag', () => {
  setVaultRedactionEntries([...PLUGIN_JUNK, REAL_SECRET]);
  const text = JSON.stringify({ queued: true, id: 9355, assignedNumber: '5291' }, null, 2);
  const out = redactVaultSecrets(text);
  const parsed = JSON.parse(out); // must still be valid JSON
  assert.equal(parsed.queued, true, 'queued must stay a real boolean');
  assert.equal(parsed.id, 9355);
  assert.doesNotMatch(out, /\[VAULT:/);
});

test('"true"/"dismissed" are rejected from the redaction corpus; real secrets are not', () => {
  assert.equal(isRedactableSecretValue('true'), false);
  assert.equal(isRedactableSecretValue('dismissed'), false);
  assert.equal(isRedactableSecretValue('false'), false);
  assert.equal(isRedactableSecretValue('12345'), false);
  assert.equal(isRedactableSecretValue(REAL_SECRET.value), true);
});

test('a real secret is still redacted inside a JSON string value (#5289 contract)', () => {
  setVaultRedactionEntries([REAL_SECRET]);
  const text = JSON.stringify({ stdout: `script echoed ${REAL_SECRET.value}`, ok: true });
  const out = redactVaultSecrets(text);
  assert.doesNotMatch(out, new RegExp(REAL_SECRET.value));
  assert.match(out, /\[VAULT:runpod\]/);
  assert.equal(JSON.parse(out).ok, true);
});

test('a real secret is still redacted in non-JSON plaintext (#5289 contract)', () => {
  setVaultRedactionEntries([REAL_SECRET]);
  const out = redactVaultSecrets(`line one\nkey=${REAL_SECRET.value}\nline three`);
  assert.doesNotMatch(out, new RegExp(REAL_SECRET.value));
  assert.match(out, /\[VAULT:runpod\]/);
});

test('object KEYS are never rewritten', () => {
  setVaultRedactionEntries([{ service: 'runpod', value: 'orbit-discord-token-xyz' }]);
  const text = JSON.stringify({ 'orbit-discord-token-xyz': 1, safe: true });
  const out = redactVaultSecrets(text);
  const parsed = JSON.parse(out);
  assert.ok(Object.prototype.hasOwnProperty.call(parsed, 'orbit-discord-token-xyz'));
});

test('redactVaultToolResult keeps a tool result parseable', () => {
  setVaultRedactionEntries(PLUGIN_JUNK);
  const result = redactVaultToolResult({
    content: [{ type: 'text', text: JSON.stringify({ queued: true, id: 42 }, null, 2) }],
  });
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.queued, true);
  assert.equal(parsed.id, 42);
});
