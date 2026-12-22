// Agent Sessions — the per-runner model catalogue, and the tool-calling refusal.
//
// WHAT THIS PINS, and the incident it comes from.
//
// The launch sheet's Model dropdown was empty for OpenCode and said so. It is filled by
// matching Orbit's own catalogue against each runner's recorded `supportedModels`, and
// OpenCode's is the literal string `provider/model` — a description of the FORMAT, not a
// pattern that matches any id. So nothing matched, the operator chose OpenCode's model
// outside Orbit, and on 2026-09-03 a Session ran on an image model.
//
// The failure was expensive precisely because it was silent from Orbit's side: the
// Session started, looked healthy, accepted a prompt, and could never run a command,
// because a model that cannot call tools has no way to. OpenRouter explained it inside
// the CLI's own screen, which Orbit does not read. Five agent-action capabilities were
// reported unmeasured for the better part of an hour on that basis; pointed at a
// tool-capable model, the same runner passed all five on the first attempt.
//
// The filter is the VENDOR'S OWN `tool_call` field, not a list Orbit maintains. A
// hand-written allowlist would drift the day a vendor ships a model, and a name-based
// guess would not have caught `nano-banana-pro` either.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RUNNER_MODEL_CATALOGUES,
  assertModelSupportsTools,
  runnerDefaultModelId,
  runnerModelCatalogue,
  toolCapableModelsFor,
  configuredRunnerModel,
  configuredRunnerModelAsync,
} from '../src/agent-sessions/runner-model-catalog.js';
import { CLI_DISCOVERY_STATE, CLI_DISCOVERY_TARGETS } from '../src/cli-discovery.js';

/** A stand-in for OpenCode's own cache, shaped exactly as the real one is. */
const CACHE = {
  opencode: {
    models: {
      'muse-spark-1.3-contributor-free': {
        name: 'Muse Spark 1.3', tool_call: true, cost: { input: 0, output: 0 },
      },
      'paid-tool-model': { name: 'Paid Tool Model', tool_call: true, cost: { input: 3, output: 15 } },
    },
  },
  openrouter: {
    models: {
      'google/nano-banana-pro': { name: 'Nano Banana Pro', tool_call: false, cost: { input: 0, output: 0 } },
      'meta/muse-spark-1.3': { name: 'Muse Spark 1.3', tool_call: true, cost: { input: 1, output: 2 } },
    },
  },
  'some-provider-nobody-signed-into': {
    models: { 'unused-model': { name: 'Unused', tool_call: true, cost: { input: 0, output: 0 } } },
  },
};

const fs = { readFileSync: () => JSON.stringify(CACHE) };
const opts = { runnerId: 'opencode', env: {}, home: '/home', fs };

// ── The filter ───────────────────────────────────────────────

test('a model that cannot call tools is never offered', () => {
  const listed = toolCapableModelsFor(opts);
  assert.equal(listed.ok, true);
  const ids = listed.models.map((m) => m.id);
  assert.ok(!ids.includes('openrouter/google/nano-banana-pro'), 'the image model must not be listed');
  assert.ok(ids.includes('opencode/muse-spark-1.3-contributor-free'));
  // Counted, not silently dropped: the sheet tells the operator models were excluded, so
  // someone hunting for a model they know exists learns it was filtered rather than
  // concluding Orbit is broken.
  assert.equal(listed.rejectedForTools, 1);
});

test('the id is the one the CLI own --model flag takes, provider included', () => {
  const ids = toolCapableModelsFor(opts).models.map((m) => m.id);
  // A model id may itself contain slashes; the provider is simply the first segment.
  assert.ok(ids.includes('openrouter/meta/muse-spark-1.3'));
  assert.ok(ids.includes('opencode/paid-tool-model'));
});

test('the list is scoped to providers the vendor reports as signed in', () => {
  const scoped = toolCapableModelsFor({ ...opts, authenticatedProviders: ['opencode'] });
  assert.equal(scoped.providersScoped, true);
  assert.deepEqual(
    scoped.models.map((m) => m.provider),
    ['opencode', 'opencode'],
  );
  // 213 providers live in the real cache. An unscoped dropdown is a haystack, not a choice.
  assert.ok(!scoped.models.some((m) => m.provider === 'some-provider-nobody-signed-into'));
});

test('an unscoped list says so rather than pretending it was filtered', () => {
  const all = toolCapableModelsFor(opts);
  assert.equal(all.providersScoped, false);
  // "We could not tell which providers are signed in" and "no providers are signed in"
  // are different answers, and a dropdown that showed nothing would conflate them.
  assert.ok(all.models.length > 0);
});

test('free models sort first, because that is the one an operator hunts for', () => {
  const listed = toolCapableModelsFor(opts);
  assert.equal(listed.models[0].free, true);
  assert.equal(listed.models.at(-1).free, false);
});

// ── The refusal ──────────────────────────────────────────────

test('launching on a model that cannot call tools is refused, with the reason', () => {
  const verdict = assertModelSupportsTools({
    ...opts, modelId: 'openrouter/google/nano-banana-pro', authenticatedProviders: ['openrouter'],
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'model-cannot-call-tools');
  // The message has to explain the consequence, not just name a flag: "cannot call tools"
  // means nothing to someone who has not just spent an hour on it.
  assert.match(verdict.message, /could never run a command/);
});

test('a tool-capable model is admitted', () => {
  const verdict = assertModelSupportsTools({
    ...opts, modelId: 'opencode/muse-spark-1.3-contributor-free', authenticatedProviders: ['opencode'],
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.reason, 'model-supports-tool-calling');
});

test('no model selected is not a refusal', () => {
  assert.equal(assertModelSupportsTools({ ...opts, modelId: '' }).ok, true);
  assert.equal(assertModelSupportsTools({ ...opts, modelId: null }).ok, true);
});

// ── Failing open, deliberately, in the two cases where refusing would be a guess ──

test('a runner without a catalogue is never refused', () => {
  // An entirely unrecognized runner id: Orbit has no catalogue for it, so it has no basis
  // to second-guess an id.
  const verdict = assertModelSupportsTools({ runnerId: 'some-future-runner', modelId: 'whatever-they-use', fs });
  assert.equal(verdict.ok, true, 'some-future-runner must not be refused');
  assert.equal(verdict.reason, 'no-catalogue-for-runner-so-no-basis-to-refuse');
});

test('claude and codex now HAVE catalogues, so an unrecognized model id on them is refused', () => {
  // Before #7124's follow-up, Claude and Codex had no declared catalogue and so failed
  // open on any model id. Now that both are catalogued (see
  // agent-sessions-new-chat-model-lists.test.mjs), Orbit can and does refuse a model that
  // is not one of the ones it actually offers.
  for (const runnerId of ['claude', 'codex']) {
    const verdict = assertModelSupportsTools({ runnerId, modelId: 'whatever-they-use', fs });
    assert.equal(verdict.ok, false, `${runnerId} must refuse an unrecognized model id`);
    assert.equal(verdict.reason, 'model-cannot-call-tools');
  }
});

test('claude and codex accept their own declared model ids', () => {
  assert.equal(assertModelSupportsTools({ runnerId: 'claude', modelId: '__agent_default', fs }).ok, true);
  assert.equal(assertModelSupportsTools({ runnerId: 'codex', modelId: 'gpt-5.6-luna', fs }).ok, true);
});

test('an unreadable catalogue allows the launch and says the check did not run', () => {
  const broken = { readFileSync: () => { const e = new Error('nope'); e.code = 'ENOENT'; throw e; } };
  const verdict = assertModelSupportsTools({ ...opts, modelId: 'anything', fs: broken });
  // A cache the CLI has not written yet must not block every Session on the machine.
  assert.equal(verdict.ok, true);
  assert.match(verdict.reason, /^unverified:catalogue-unreadable:ENOENT$/);
});

test('a missing catalogue reports why rather than looking like an empty vendor', () => {
  const broken = { readFileSync: () => { const e = new Error('nope'); e.code = 'ENOENT'; throw e; } };
  const listed = toolCapableModelsFor({ ...opts, fs: broken });
  assert.equal(listed.ok, false);
  assert.equal(listed.reason, 'catalogue-unreadable:ENOENT');
});

// ── The registry ─────────────────────────────────────────────

test('Grok, Muse, and AGY catalogues pin the installed CLI defaults', () => {
  // claude and codex joined this registry so the New chat sheet stops drawing their model
  // lists from Apollo's own BYOK-gated chat-model picker — see
  // agent-sessions-new-chat-model-lists.test.mjs for the incident this fixes.
  assert.deepEqual(Object.keys(RUNNER_MODEL_CATALOGUES), ['claude', 'codex', 'grok', 'muse', 'antigravity', 'opencode', 'commandcode']);
  const grok = toolCapableModelsFor({ runnerId: 'grok' });
  assert.equal(grok.defaultModelId, 'grok-4.6');
  assert.equal(grok.models[0].id, 'grok-4.6');
  const muse = toolCapableModelsFor({ runnerId: 'muse' });
  assert.equal(muse.defaultModelId, 'muse-spark-1.3-contributor');
  assert.deepEqual(muse.models.map((model) => model.id), [
    'muse-spark-1.3-contributor', 'muse-ember-1.0', 'muse-spark-1.3', 'muse-wonder-1.0', 'muse-wonder-full-1.0',
  ]);
  const agy = toolCapableModelsFor({ runnerId: 'antigravity' });
  assert.equal(agy.defaultModelId, 'gemini-3.8-flash-medium');
  assert.equal(agy.models[0].id, 'gemini-3.8-flash-medium');
  assert.ok(agy.models.every(model => !/flash-lite/i.test(model.id)));
});

test('OpenCode uses its configured model before its searchable catalogue', () => {
  const configured = runnerDefaultModelId({
    runnerId: 'opencode',
    env: {},
    home: '/home',
    fs: { readFileSync: () => JSON.stringify({ agent: { build: { model: 'openrouter/meta/tool' } } }) },
  });
  assert.equal(configured, 'openrouter/meta/tool');
});

test('OpenCode reads the vendor own tool_call field', () => {
  assert.equal(runnerModelCatalogue('opencode').toolCallField, 'tool_call');
  // codex now has a declared catalogue (see agent-sessions-new-chat-model-lists.test.mjs);
  // it just does not use the cache-file shape opencode's tool_call filter reads.
  assert.equal(runnerModelCatalogue('codex').toolCallField, undefined);
});

test('OpenCode config is not probed until binary discovery finds the executable', () => {
  const calls = [];
  const config = { agent: { build: { model: 'openrouter/meta/tool' } } };
  const cliDiscovery = { peek(targetId) {
    calls.push(targetId);
    return targetId === 'opencode'
      ? { state: CLI_DISCOVERY_STATE.UNAVAILABLE }
      : { state: CLI_DISCOVERY_STATE.AVAILABLE, stdout: JSON.stringify(config) };
  } };
  assert.equal(configuredRunnerModel({ ...opts, cliDiscovery }), null);
  assert.deepEqual(calls, ['opencode']);

  cliDiscovery.peek = (targetId) => {
    calls.push(targetId);
    return { state: CLI_DISCOVERY_STATE.AVAILABLE, stdout: targetId === 'opencodeConfig' ? JSON.stringify(config) : '' };
  };
  assert.equal(configuredRunnerModel({ ...opts, cliDiscovery }), 'openrouter/meta/tool');
  assert.deepEqual(calls, ['opencode', 'opencode', 'opencodeConfig']);
  assert.deepEqual(CLI_DISCOVERY_TARGETS.opencode.args, ['--version']);
});

test('async OpenCode config discovery waits for the binary and then requests config once', async () => {
  const calls = [];
  let installed = false;
  const cliDiscovery = { async discover(targetId) {
    calls.push(targetId);
    if (targetId === 'opencode') return { state: installed ? CLI_DISCOVERY_STATE.AVAILABLE : CLI_DISCOVERY_STATE.UNAVAILABLE };
    return { state: CLI_DISCOVERY_STATE.AVAILABLE, stdout: JSON.stringify({ agent: { build: { model: 'openrouter/meta/tool' } } }) };
  } };
  assert.equal(await configuredRunnerModelAsync({ ...opts, cliDiscovery }), null);
  assert.deepEqual(calls, ['opencode']);
  installed = true;
  assert.equal(await configuredRunnerModelAsync({ ...opts, cliDiscovery }), 'openrouter/meta/tool');
  assert.deepEqual(calls, ['opencode', 'opencode', 'opencodeConfig']);
});

test('the cache path follows XDG_CACHE_HOME, exactly as the CLI does', () => {
  const entry = runnerModelCatalogue('opencode');
  assert.match(entry.cachePath({ XDG_CACHE_HOME: '/custom' }, '/home'), /custom/);
  assert.match(entry.cachePath({}, '/home'), /home/);
});
