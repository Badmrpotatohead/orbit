import test from 'node:test';
import assert from 'node:assert/strict';

import { buildAiderCommandSpec } from '../src/aider-direct-command.js';
import { AIDER_PROVIDER_REGISTRY } from '../src/aider-provider-registry.js';
import {
  buildCommandEnvironment,
  validateCommandSpecV1,
} from '../src/direct-command-engine.js';

const owner = {
  nodeId: 'test-local',
  nodeKind: 'desktop',
  platform: process.platform === 'win32' ? 'windows' : process.platform,
};

function aiderSpec(args) {
  return validateCommandSpecV1(buildAiderCommandSpec({
    args,
    host: 'http://127.0.0.1:11434',
    ...owner,
    timeoutMilliseconds: 5_000,
  }));
}

test('DeepSeek aider models resolve DEEPSEEK_API_KEY from the Orbit vault descriptor', async () => {
  const secret = 'vault-only-deepseek-fixture';
  const requested = [];
  const spec = aiderSpec(['--model', 'deepseek/deepseek-chat', '--message', 'hello']);

  assert.deepEqual(spec.environment.set.DEEPSEEK_API_KEY, {
    kind: 'secretRef',
    service: 'deepseek_api_key',
    optional: true,
  });
  assert.doesNotMatch(JSON.stringify(spec), new RegExp(secret));

  const built = await buildCommandEnvironment(spec, {
    sanitizedPath: process.env.PATH || '',
    platform: owner.platform,
  }, {
    sourceEnvironment: {
      ...process.env,
      DEEPSEEK_API_KEY: 'os-level-value-must-not-win',
    },
    resolveSecret: ({ service, name }) => {
      requested.push({ service, name });
      return secret;
    },
  });

  assert.equal(built.env.DEEPSEEK_API_KEY, secret);
  assert.deepEqual(requested, [{ service: 'deepseek_api_key', name: 'DEEPSEEK_API_KEY' }]);
  assert.deepEqual(built.secretReferences, [{
    name: 'DEEPSEEK_API_KEY',
    service: 'deepseek_api_key',
    field: null,
  }]);
  assert.deepEqual(built.secrets, [secret]);
});

test('DeepSeek model spellings are recognized without changing the Ollama environment', () => {
  for (const args of [
    ['--model=deepseek-reasoner'],
    ['-m', 'deepseek/deepseek-chat'],
  ]) {
    assert.deepEqual(aiderSpec(args).environment.set.DEEPSEEK_API_KEY, {
      kind: 'secretRef',
      service: 'deepseek_api_key',
      optional: true,
    });
  }

  const ollama = aiderSpec(['--model', 'ollama/qwen2.5-coder:7b']);
  assert.deepEqual(ollama.environment.set, {
    OPENAI_API_KEY: { kind: 'literal', value: 'ollama' },
    OPENAI_API_BASE: { kind: 'literal', value: 'http://127.0.0.1:11434' },
  });
});

test('missing provider vault credentials are omitted without exposing a value or blocking Aider spawn', async () => {
  const spec = aiderSpec(['--model', 'deepseek/deepseek-chat']);

  const built = await buildCommandEnvironment(spec, {
    sanitizedPath: process.env.PATH || '',
    platform: owner.platform,
  }, {
    sourceEnvironment: { ...process.env, DEEPSEEK_API_KEY: undefined },
    resolveSecret: () => null,
  });

  assert.equal(built.env.DEEPSEEK_API_KEY, undefined);
  assert.deepEqual(built.droppedSecrets, [{ name: 'DEEPSEEK_API_KEY', service: 'deepseek_api_key' }]);
  assert.doesNotMatch(JSON.stringify(built), /os-level-value-must-not-win|vault-only-deepseek-fixture/);
});

test('OpenRouter models use the canonical vault service and standard environment variable', async () => {
  const spec = aiderSpec(['--model', 'OpenRouter/stealth/ox-alpha', '--message', 'hello']);

  assert.deepEqual(spec.environment.set.OPENROUTER_API_KEY, {
    kind: 'secretRef',
    service: 'openrouter_api_key',
    optional: true,
  });

  const built = await buildCommandEnvironment(spec, {
    sanitizedPath: process.env.PATH || '',
    platform: owner.platform,
  }, {
    resolveSecret: ({ service, name }) => (
      service === 'openrouter_api_key' && name === 'OPENROUTER_API_KEY' ? 'vault-only-openrouter-fixture' : null
    ),
  });

  assert.equal(built.env.OPENROUTER_API_KEY, 'vault-only-openrouter-fixture');
  assert.deepEqual(built.secretReferences, [{
    name: 'OPENROUTER_API_KEY',
    service: 'openrouter_api_key',
    field: null,
  }]);
});

test('every registered Aider provider maps its model boundary to one optional vault reference', () => {
  for (const provider of AIDER_PROVIDER_REGISTRY) {
    const spec = aiderSpec(['--model', `${provider.prefixes[0]}/fixture-model`]);
    const environmentVariable = `${(provider.environmentPrefix || provider.id).toUpperCase()}_API_KEY`;
    assert.deepEqual(spec.environment.set[environmentVariable], {
      kind: 'secretRef',
      service: provider.vaultService,
      optional: true,
    }, provider.id);
  }
});
