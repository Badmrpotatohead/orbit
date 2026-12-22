import test from 'node:test';
import assert from 'node:assert/strict';
import { isRedactableSecretValue, redactVaultSecrets } from '../src/vault-redaction.js';
import { resolveSecretNames, getSecretStatus } from '../src/vault.js';

test('isRedactableSecretValue does not redact plugin ids or plain usernames', () => {
  assert.equal(isRedactableSecretValue('orbit-discord'), false, 'orbit-discord slug must not be redactable');
  assert.equal(isRedactableSecretValue('orbit-plugins'), false, 'orbit-plugins slug must not be redactable');
  assert.equal(isRedactableSecretValue('Badmrpotatohead'), false, 'plain username must not be redactable');
  assert.equal(isRedactableSecretValue('dismissed'), false, 'dismissed string must not be redactable');
  
  // Real high-entropy tokens must remain redactable
  assert.equal(isRedactableSecretValue('gho_1234567890abcdefghijklmnopqrstuv'), true, 'GitHub PAT must be redactable');
  assert.equal(isRedactableSecretValue('sk-ant-api03-abcdef1234567890abcdef'), true, 'Anthropic key must be redactable');
});

test('resolveSecretNames generates delimiter and casing variants', () => {
  const names = resolveSecretNames('orbit-discord:BOT_TOKEN');
  assert.ok(names.includes('orbit-discord:BOT_TOKEN'), 'includes original');
  assert.ok(names.includes('orbit-discord.BOT_TOKEN'), 'includes dot variant');
  assert.ok(names.includes('orbit-discord_BOT_TOKEN'), 'includes underscore variant');
  assert.ok(names.includes('orbit-discord:bot_token'), 'includes lowercase variant');
});

test('redactVaultSecrets ignores exempt non-secrets', () => {
  const customEntries = [
    { service: 'plugin', value: 'orbit-discord' },
    { service: 'bot_token', value: 'sk-ant-api03-secret123456' },
  ];
  const text = 'Rebuild the orbit-discord plugin with token sk-ant-api03-secret123456';
  const redacted = redactVaultSecrets(text, customEntries);
  assert.ok(!redacted.includes('[VAULT:plugin]'), 'orbit-discord is not redacted');
  assert.ok(redacted.includes('orbit-discord'), 'orbit-discord remains raw text');
  assert.ok(redacted.includes('[VAULT:bot_token]'), 'secret token is redacted');
});
