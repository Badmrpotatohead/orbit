import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveIncludedApolloChatModel } from '../src/apollo-chat-model.js';
import { curatedPickerModels, GOOGLE_BYOK_MODELS, GOOGLE_BYOK_PLACEHOLDER } from '../src/apollo-model-catalog.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

// Helper to extract a function from a source code string
function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

// Extract variables defined at the top of server.js or define them manually for the test
const source = readFileSync(resolve(repoRoot, 'src/server.js'), 'utf8');

const APOLLO_SUBSCRIPTION_GROUP = 'Included in Sivants subscription';
// Exercise the production subscription list and helpers, rather than a frozen
// duplicate that stops testing the picker when the server's catalog changes.
const APOLLO_DEFAULT_MODEL = /const APOLLO_DEFAULT_MODEL = '([^']+)'/.exec(source)[1];
const APOLLO_SUBSCRIPTION_MODELS = vm.runInNewContext(
  /const APOLLO_SUBSCRIPTION_MODELS = (\[[\s\S]*?\n\]);/.exec(source)[1],
  { APOLLO_DEFAULT_MODEL },
);

// Build VM Context to run getAvailableApolloModels
function setupTestContext({
  vaultKeys = {},
  catalog = [],
  configSettings = {},
} = {}) {
  const diskConfig = {
    settings: configSettings
  };

  const context = {
    // Globals/constants
    APOLLO_DEFAULT_MODEL,
    APOLLO_SUBSCRIPTION_MODELS,
    APOLLO_SUBSCRIPTION_GROUP,
    GOOGLE_BYOK_MODELS,
    GOOGLE_BYOK_PLACEHOLDER,
    config: {
      settings: configSettings
    },
    
    // Mocks
    loadConfig: () => diskConfig,
    saveConfig: (cfg) => {
      Object.assign(diskConfig, cfg);
    },
    isVaultInitialized: () => true,
    getSecret: (alias) => vaultKeys[alias] || null,
    getSelectableModelCatalog: () => catalog,
    resolveIncludedApolloChatModel,
    curatedPickerModels,
  };

  const code = [
    extractFunction(source, '_apolloVaultKey'),
    extractFunction(source, '_apolloByokModel'),
    extractFunction(source, '_apolloFetchGoogleModels'),
    extractFunction(source, 'getAvailableApolloModels'),
    '({ getAvailableApolloModels });',
  ].join('\n');

  return vm.runInNewContext(code, context);
}

test('Test A — Anthropic BYOK visible with key', async () => {
  const { getAvailableApolloModels } = setupTestContext({
    vaultKeys: { anthropic: 'sk-anthropic-key' },
    catalog: [], // Empty catalog, falls back to hardcoded models
    configSettings: {
      modelState: {}
    }
  });

  const result = await getAvailableApolloModels();
  
  // Verify Anthropic BYOK section / models exist
  const anthropicModels = result.models.filter(m => m.provider === 'anthropic' && m.group === 'Anthropic (BYOK)');
  assert.ok(anthropicModels.length > 0, 'Anthropic models exist');
  
  const sonnet45 = anthropicModels.find(m => m.id === 'claude-sonnet-5-5');
  assert.ok(sonnet45, 'curated Sonnet is present');
  assert.equal(sonnet45.requiresKey, true);
  assert.equal(sonnet45.keyAvailable, true);
});

test('Test B — Anthropic Add key remains visible without key', async () => {
  const { getAvailableApolloModels } = setupTestContext({
    vaultKeys: {}, // No key
    catalog: [],
    configSettings: {
      modelState: {}
    }
  });

  const result = await getAvailableApolloModels();
  
  // Verify placeholder shows up with keyAvailable: false
  const placeholder = result.models.find(m => m.id === '__anthropic_byok');
  assert.ok(placeholder, 'Anthropic placeholder is present');
  assert.equal(placeholder.requiresKey, true);
  assert.equal(placeholder.keyAvailable, false);
  assert.equal(placeholder.isPlaceholder, true);
});

test('Test C — refresh after Vault key add', async () => {
  let hasKey = false;
  const vaultKeys = {
    get anthropic() {
      return hasKey ? 'sk-anthropic-key' : null;
    }
  };

  const { getAvailableApolloModels } = setupTestContext({
    vaultKeys,
    catalog: [],
    configSettings: {
      modelState: {}
    }
  });

  // 1. Without key
  let result = await getAvailableApolloModels();
  let placeholder = result.models.find(m => m.id === '__anthropic_byok');
  assert.ok(placeholder, 'Should have placeholder initially');

  // 2. Simulate key add
  hasKey = true;
  result = await getAvailableApolloModels();
  placeholder = result.models.find(m => m.id === '__anthropic_byok');
  assert.ok(!placeholder, 'Should not have placeholder after key add');
  
  const sonnet45 = result.models.find(m => m.id === 'claude-sonnet-5-5');
  assert.ok(sonnet45, 'curated Sonnet should be present');
});

test('Test D — legacy Apollo selection is ignored for the included model', async () => {
  const { getAvailableApolloModels } = setupTestContext({
    vaultKeys: { anthropic: 'sk-anthropic' },
    catalog: [],
    configSettings: {
      apolloModel: 'claude-sonnet-4-5',
      apolloProvider: 'anthropic',
    }
  });

  const result = await getAvailableApolloModels();
  const selected = resolveIncludedApolloChatModel({});
  assert.equal(result.selectedModel?.id, selected.model);
  assert.equal(result.selectedModel?.provider, selected.provider);
});

test('Test E — no regression for OpenAI/Google/Sivants models', async () => {
  const { getAvailableApolloModels } = setupTestContext({
    vaultKeys: {},
    catalog: [],
  });

  const result = await getAvailableApolloModels();
  
  // Sivants subscription models are present
  const subscriptionModels = result.models.filter(m => m.group === 'Included in Sivants subscription');
  assert.equal(subscriptionModels.length, APOLLO_SUBSCRIPTION_MODELS.length);
  assert.equal(subscriptionModels.filter(m => m.isDefault).length, 1);
  
  // OpenAI and Google placeholders are present
  assert.ok(result.models.find(m => m.id === '__openai_byok'));
  assert.ok(result.models.find(m => m.id === '__google_byok'));
});
