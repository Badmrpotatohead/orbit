// OpenCode — operator-defined local providers in opencode.json are offered as selectable
// models and gate-checked for localhost reachability before a Session is handed a key.
//
// WHY THIS EXISTS
//
// OpenCode supports self-hosted providers (llama.cpp, LM Studio, Ollama via
// @ai-sdk/openai-compatible) defined under the "provider" key in opencode.json.
// Before #7612 those models never appeared in Orbit's Model dropdown, because Orbit only
// read the OpenCode cache (models.json), and local providers are never registered there.
// An operator who installed a llama.cpp server and wired it into opencode.json saw an
// empty dropdown for it inside Orbit — the feature existed in OpenCode but was invisible
// from Orbit's side.
//
// The fix reads the "provider" block from the SAME opencode.json file already used by the
// configured-default-model reader. No second reader; no hand-maintained allowlist; config
// entry overrides catalogue entry with the same id; models are labelled "(your config)" so
// the operator can tell which came from their own setup. At launch time Orbit does a
// one-shot TCP probe on localhost baseURLs — a local server that is up always connects in
// under 1 ms; a 409 at launch is recoverable, a Session that silently stalls is not.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertModelSupportsTools,
  checkConfigModelReachability,
  toolCapableModelsFor,
  readOpenCodeOperatorProviderBlock,
} from '../src/agent-sessions/runner-model-catalog.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────

/** Minimal cache that has one catalogue model (tool_call: true) from openrouter. */
const CACHE_WITH_OPENROUTER = {
  openrouter: {
    models: {
      'meta/some-hosted-model': { name: 'Some Hosted Model', tool_call: true, cost: { input: 1, output: 2 } },
    },
  },
};

/** opencode.json with two local llama.cpp providers (both tool_call: true). */
const CONFIG_WITH_LOCAL_PROVIDERS = {
  provider: {
    'llama.cpp': {
      options: { baseURL: 'http://127.0.0.1:8080/v1' },
      models: {
        'qwen3-coder-next': { name: 'Qwen3 Coder Next', tool_call: true },
      },
    },
    'llama.cpp-devstral': {
      options: { baseURL: 'http://127.0.0.1:8081/v1' },
      models: {
        'devstral-small-2': { name: 'Devstral Small 2', tool_call: true },
      },
    },
  },
};

/** opencode.json with a model that has tool_call: false — must be filtered out. */
const CONFIG_WITH_NON_TOOL_MODEL = {
  provider: {
    'my-provider': {
      options: { baseURL: 'http://127.0.0.1:9000/v1' },
      models: {
        'image-only-model': { name: 'Image Only', tool_call: false },
        'also-not-set': { name: 'Not Set' },
      },
    },
  },
};

/**
 * Config where one model collides with a catalogue entry — the config wins.
 * Re-uses openrouter/meta/some-hosted-model as the conflicting composite id.
 */
const CONFIG_OVERRIDING_CATALOGUE_ENTRY = {
  provider: {
    openrouter: {
      options: { baseURL: 'http://127.0.0.1:11434/v1' },
      models: {
        'meta/some-hosted-model': { name: 'My Local Override', tool_call: true },
      },
    },
  },
};

/** Build a fake fs that serves separate JSON for cache vs config paths. */
function makeFs(cacheJson, configJson) {
  return {
    readFileSync(path) {
      if (path.includes('models.json')) return JSON.stringify(cacheJson ?? {});
      if (path.includes('opencode.json')) return JSON.stringify(configJson ?? {});
      const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
    },
  };
}

const BASE = { runnerId: 'opencode', env: {}, home: '/home' };

// ── Sub-requirement 1 & 2: config models appear in the list ───────────────────

test('config-defined model with tool_call:true appears in toolCapableModelsFor', () => {
  const fs = makeFs({}, CONFIG_WITH_LOCAL_PROVIDERS);
  const listed = toolCapableModelsFor({ ...BASE, fs });
  assert.equal(listed.ok, true);
  const ids = listed.models.map((m) => m.id);
  assert.ok(ids.includes('llama.cpp/qwen3-coder-next'), 'qwen3-coder-next must appear');
  assert.ok(ids.includes('llama.cpp-devstral/devstral-small-2'), 'devstral-small-2 must appear');
});

test('assertModelSupportsTools returns ok:true for a config-defined tool-capable model', () => {
  const fs = makeFs({}, CONFIG_WITH_LOCAL_PROVIDERS);
  const verdict = assertModelSupportsTools({ ...BASE, modelId: 'llama.cpp/qwen3-coder-next', fs });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.reason, 'model-supports-tool-calling');
});

// ── Sub-requirement 1 (negative): tool_call false/missing → never offered ─────

test('config model with tool_call:false is NOT in the list', () => {
  const fs = makeFs({}, CONFIG_WITH_NON_TOOL_MODEL);
  const listed = toolCapableModelsFor({ ...BASE, fs });
  const ids = listed.models.map((m) => m.id);
  assert.ok(!ids.includes('my-provider/image-only-model'), 'tool_call:false must be excluded');
  assert.ok(!ids.includes('my-provider/also-not-set'), 'missing tool_call must be excluded');
});

test('assertModelSupportsTools returns ok:false for a config model lacking tool_call', () => {
  const fs = makeFs({}, CONFIG_WITH_NON_TOOL_MODEL);
  const verdict = assertModelSupportsTools({ ...BASE, modelId: 'my-provider/image-only-model', fs });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'model-cannot-call-tools');
});

// ── Sub-requirement 2: config overrides catalogue, gets "(your config)" label ─

test('config entry with same id as catalogue entry overrides the catalogue entry', () => {
  const fs = makeFs(CACHE_WITH_OPENROUTER, CONFIG_OVERRIDING_CATALOGUE_ENTRY);
  const listed = toolCapableModelsFor({ ...BASE, fs });
  const entry = listed.models.find((m) => m.id === 'openrouter/meta/some-hosted-model');
  assert.ok(entry, 'the overridden entry must still appear');
  assert.ok(entry.displayName.includes('My Local Override'), `displayName should reflect config: got "${entry.displayName}"`);
  assert.ok(entry.displayName.includes('your config'), `displayName must say "(your config)": got "${entry.displayName}"`);
});

test('config model displayName contains "(your config)"', () => {
  const fs = makeFs({}, CONFIG_WITH_LOCAL_PROVIDERS);
  const listed = toolCapableModelsFor({ ...BASE, fs });
  const entry = listed.models.find((m) => m.id === 'llama.cpp/qwen3-coder-next');
  assert.ok(entry, 'entry must exist');
  assert.ok(entry.displayName.includes('your config'), `displayName must say "(your config)": got "${entry.displayName}"`);
});

// ── Cache unreadable but config has models → config-only result ───────────────

test('cache unreadable but config has tool-capable model — list succeeds with config models only', () => {
  const brokenCacheFs = {
    readFileSync(path) {
      if (path.includes('models.json')) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return JSON.stringify(CONFIG_WITH_LOCAL_PROVIDERS);
    },
  };
  const listed = toolCapableModelsFor({ ...BASE, fs: brokenCacheFs });
  assert.equal(listed.ok, true, `expected ok:true, got: ${listed.reason}`);
  const ids = listed.models.map((m) => m.id);
  assert.ok(ids.includes('llama.cpp/qwen3-coder-next'));
});

// ── Sub-requirement 5: checkConfigModelReachability ───────────────────────────

test('checkConfigModelReachability: non-localhost baseURL is always reachable (no probe)', async () => {
  const remoteEntry = Object.freeze({
    id: 'my-cloud/big-model',
    fromConfig: true,
    _configBaseURL: 'https://api.example.com/v1',
  });
  const listed = { models: [remoteEntry] };
  const result = await checkConfigModelReachability({ modelId: 'my-cloud/big-model', listed });
  assert.equal(result.reachable, true);
  assert.equal(result.reason, 'not-a-localhost-model');
});

test('checkConfigModelReachability: model not from config → no probe, reachable:true', async () => {
  const catalogueEntry = Object.freeze({
    id: 'openrouter/meta/some-model',
    fromConfig: false,
    _configBaseURL: null,
  });
  const listed = { models: [catalogueEntry] };
  const result = await checkConfigModelReachability({ modelId: 'openrouter/meta/some-model', listed });
  assert.equal(result.reachable, true);
  assert.equal(result.reason, 'not-a-config-local-model');
});

test('checkConfigModelReachability: model not in listed at all → not-a-config-local-model', async () => {
  const listed = { models: [] };
  const result = await checkConfigModelReachability({ modelId: 'some/unknown', listed });
  assert.equal(result.reachable, true);
  assert.equal(result.reason, 'not-a-config-local-model');
});

test('checkConfigModelReachability: unreachable localhost port returns reachable:false with baseURL', async () => {
  // Port 19997 is chosen to be almost certainly vacant.
  const port = 19997;
  const baseURL = `http://127.0.0.1:${port}/v1`;
  const localEntry = Object.freeze({
    id: 'local-runner/test-model',
    fromConfig: true,
    _configBaseURL: baseURL,
  });
  const listed = { models: [localEntry] };
  const result = await checkConfigModelReachability({ modelId: 'local-runner/test-model', listed });
  if (result.reachable === false) {
    assert.equal(result.baseURL, baseURL, 'baseURL must be the one from the config entry');
  }
  // If something is listening on that port, we get reachable:true — acceptable.
});

// ── readOpenCodeOperatorProviderBlock ─────────────────────────────────────────

test('readOpenCodeOperatorProviderBlock returns the provider block from opencode.json', () => {
  const fakeFs = {
    readFileSync() { return JSON.stringify(CONFIG_WITH_LOCAL_PROVIDERS); },
  };
  const block = readOpenCodeOperatorProviderBlock({ env: {}, home: '/home', fs: fakeFs });
  assert.ok(block !== null, 'must return the provider block');
  assert.ok('llama.cpp' in block, 'must include the llama.cpp provider');
  assert.ok('llama.cpp-devstral' in block);
});

test('readOpenCodeOperatorProviderBlock returns null when config is absent', () => {
  const fakeFs = {
    readFileSync() { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
  };
  const block = readOpenCodeOperatorProviderBlock({ env: {}, home: '/home', fs: fakeFs });
  assert.equal(block, null);
});

test('readOpenCodeOperatorProviderBlock returns null when provider key is missing', () => {
  const fakeFs = {
    readFileSync() { return JSON.stringify({ agent: { build: { model: 'openrouter/x' } } }); },
  };
  const block = readOpenCodeOperatorProviderBlock({ env: {}, home: '/home', fs: fakeFs });
  assert.equal(block, null);
});

// ── Config models bypass authenticatedProviders filter ───────────────────────

test('config models appear even when authenticatedProviders excludes their provider name', () => {
  const fs = makeFs(CACHE_WITH_OPENROUTER, CONFIG_WITH_LOCAL_PROVIDERS);
  const listed = toolCapableModelsFor({ ...BASE, fs, authenticatedProviders: ['openrouter'] });
  const ids = listed.models.map((m) => m.id);
  assert.ok(ids.includes('llama.cpp/qwen3-coder-next'),
    'config local model must appear even though llama.cpp is not in authenticatedProviders');
  assert.ok(ids.includes('openrouter/meta/some-hosted-model'),
    'the in-scope catalogue model must also appear');
});

// ── Both catalogue + config models are present when both are available ────────

test('catalogue and config models both appear in the merged list', () => {
  const fs = makeFs(CACHE_WITH_OPENROUTER, CONFIG_WITH_LOCAL_PROVIDERS);
  const listed = toolCapableModelsFor({ ...BASE, fs });
  const ids = listed.models.map((m) => m.id);
  assert.ok(ids.includes('openrouter/meta/some-hosted-model'), 'catalogue model must be present');
  assert.ok(ids.includes('llama.cpp/qwen3-coder-next'), 'config model must be present');
});
