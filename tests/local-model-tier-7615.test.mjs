// Prompt #7615 — the `local` routing tier.
//
// Every assertion here traces to one of the ten required test areas. The
// launch-refusal test deliberately drives the same policy function the launch
// body calls, against a real refused TCP connection, with a continuation that
// stands in for the paid runner — and asserts that continuation was never
// invoked. Asserting the refusal text alone is explicitly not enough.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import {
  LOCAL_TIER_FALLBACK_LABEL,
  LOCAL_TIER_FALLBACK_MODELS,
  LOCAL_TIER_MAX_CONCURRENT,
  LOCAL_TIER_PROVIDERS,
  LOCAL_TIER_UNAVAILABLE_HOLD_REASON,
  ROUTING_COMPLEXITIES,
  countLocalTierLanes,
  fetchLocalModelList,
  isLocalTierComplexity,
  isLocalTierProvider,
  localTierCostEstimate,
  localTierFallbackRefusal,
  localTierLaneAvailable,
  localTierLaneRefusalMessage,
  localTierUnreachableMessage,
  localTierUnreachableTerminalReason,
  parseLocalModelList,
  probeLocalEndpoint,
  resolveLocalTierEndpoint,
  rowRequestsLocalTier,
} from '../src/local-model-tier.js';
import { evaluateLocalTierPreLaunch, launchWithLocalTierPolicy, localTierForRow } from '../src/local-tier-launch-policy.js';
import { inspectPromptRoutingTags, normalizeQueueRoutingRequest } from '../src/model-routing-truth.js';
import { PROMPT_COMPLEXITY_TAG, PROMPT_COMPLEXITY_VALUES } from '../src/prompt-contract.js';
import { _validateModelProfileConfig } from '../src/model-profile-utils.js';
import { promptReviewTierForComplexity, resolvePromptReviewPolicy } from '../src/prompt-review-flow.js';
import { resolveAuthoritativeLivenessComplexity, resolveLivenessWindowMinutes } from '../src/heartbeat-watchdog.js';
import { DEFAULT_MODEL_TIERS, SAFE_MODEL_TIER_DEFAULTS, resolveValidatedTierModel } from '../src/config.js';
import { computeCoordinatorCostProjection } from '../src/coordinator-cost-estimate.js';
import { LOCAL_PROVIDER_FALLBACK_MODELS, MODEL_REGISTRY, MODEL_TIER_MODELS } from '../src/model-registry.js';
import { __sivantsDispatcherTest } from '../src/server.js';

const { resolveFallbackTierModel } = __sivantsDispatcherTest;

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const dashboardSource = read('src/dashboard.html');

// A port nothing listens on: a real refused TCP connection, not a stub.
const UNREACHABLE_ENDPOINT = 'http://127.0.0.1:1';

const LOCAL_TIER_CFG = Object.freeze({
  provider: 'local',
  model: 'devstral-small-2',
  host: 'http://127.0.0.1:8081',
  effort: 'default',
  fallbackModel: null,
});

/** Start a real HTTP server answering one model-list route. */
async function withFakeEndpoint(handler, run) {
  const server = createServer(handler);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

function extractFunction(source, name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(source);
  assert.ok(match, `${name} declaration not found in dashboard.html`);
  const start = match.index;
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function extractVarArray(source, name) {
  const marker = source.indexOf(`var ${name} = [`);
  assert.ok(marker >= 0, `${name} declaration not found in dashboard.html`);
  const start = source.indexOf('[', marker);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '[') depth += 1;
    if (source[i] === ']' && --depth === 0) return `${source.slice(marker, i + 1)};`;
  }
  assert.fail(`could not bound ${name}`);
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. Live model list from a fake endpoint; fallback when it is down.
// ═══════════════════════════════════════════════════════════════════════════

test('area 1 — Ollama lists what /api/tags serves, not the registry names', async () => {
  const watched = [];
  await withFakeEndpoint((req, res) => {
    watched.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'devstral-small-2' }, { name: 'qwen3-coder:30b' }] }));
  }, async (baseUrl) => {
    const result = await fetchLocalModelList({ baseUrl, provider: 'ollama' });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'live');
    assert.deepEqual(result.models, ['devstral-small-2', 'qwen3-coder:30b']);
    assert.equal(result.label, 'installed on this endpoint');
  });
  assert.deepEqual(watched, ['/api/tags']);
  assert.ok(!LOCAL_TIER_FALLBACK_MODELS.ollama.includes('devstral-small-2'), 'the served model must not be one of the built-in fallback names');
});

test('area 1 — an OpenAI-compatible server (llama.cpp) lists what /v1/models serves', async () => {
  const watched = [];
  await withFakeEndpoint((req, res) => {
    watched.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'Devstral-Small-2-24B-Instruct' }] }));
  }, async (baseUrl) => {
    const result = await fetchLocalModelList({ baseUrl, provider: 'local' });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'live');
    assert.deepEqual(result.models, ['Devstral-Small-2-24B-Instruct']);
  });
  assert.deepEqual(watched, ['/v1/models']);
});

test('area 1 — a live endpoint with nothing installed is not masked by the built-in names', async () => {
  await withFakeEndpoint((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  }, async (baseUrl) => {
    const result = await fetchLocalModelList({ baseUrl, provider: 'local' });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'live');
    assert.deepEqual(result.models, []);
  });
});

test('area 1 — parseLocalModelList reads the right envelope per endpoint kind', () => {
  assert.deepEqual(parseLocalModelList({ models: [{ name: 'a' }, { model: 'b' }] }, { provider: 'ollama' }), ['a', 'b']);
  assert.deepEqual(parseLocalModelList({ data: [{ id: 'c' }] }, { provider: 'local' }), ['c']);
  // An Ollama payload through the OpenAI parser yields nothing, and vice versa —
  // proof the two shapes are not interchangeable.
  assert.deepEqual(parseLocalModelList({ models: [{ name: 'a' }] }, { provider: 'local' }), []);
});

test('area 1/2 — an endpoint that does not answer falls back to labelled built-in names', async () => {
  const result = await fetchLocalModelList({ baseUrl: UNREACHABLE_ENDPOINT, provider: 'local' });
  assert.equal(result.ok, false);
  assert.equal(result.source, 'fallback');
  assert.equal(result.label, LOCAL_TIER_FALLBACK_LABEL);
  assert.match(result.label, /not detected/);
  assert.deepEqual(result.models, LOCAL_TIER_FALLBACK_MODELS.local);
  assert.ok(result.error, 'the failure reason must be reported, not swallowed');

  const probe = await probeLocalEndpoint({ baseUrl: UNREACHABLE_ENDPOINT, provider: 'local' });
  assert.equal(probe.reachable, false);
  assert.equal(probe.address, UNREACHABLE_ENDPOINT);
  assert.ok(probe.error);
});

test('area 2 — the registry names are marked as fallback-only, not as the primary source', () => {
  for (const provider of ['local', 'ollama', 'lmstudio', 'custom']) {
    for (const model of MODEL_REGISTRY[provider]) {
      assert.equal(model.fallbackOnly, true, `${provider}:${model.id} must be flagged fallbackOnly`);
    }
    assert.deepEqual(MODEL_TIER_MODELS[provider], (LOCAL_TIER_FALLBACK_MODELS[provider] || MODEL_TIER_MODELS[provider]));
  }
  assert.deepEqual(LOCAL_PROVIDER_FALLBACK_MODELS.local, LOCAL_TIER_FALLBACK_MODELS.local);
  // Non-local providers must not be flagged: the flag is what the UI uses to say
  // "these are undetected defaults", so an uncurated paid provider would lie.
  for (const provider of ['anthropic', 'openai', 'google']) {
    for (const model of MODEL_REGISTRY[provider]) assert.equal(model.fallbackOnly, false, `${provider}:${model.id}`);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. Tag parsing for `complexity: local`.
// ═══════════════════════════════════════════════════════════════════════════

test('area 3 — `complexity: local` is parsed from the routing header', () => {
  assert.equal(inspectPromptRoutingTags('Title\ncomplexity: local\n').complexity, 'local');
  assert.equal(inspectPromptRoutingTags('Title\nCOMPLEXITY : Local\n').complexity, 'local');

  const normalized = normalizeQueueRoutingRequest({ content: 'Title\ncomplexity: local' });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.requestedComplexity, 'local');
  assert.equal(normalized.routingRequest.contentComplexity, 'local');
  assert.equal(normalized.routingRequest.complexitySource, 'content-tag');

  const viaBody = normalizeQueueRoutingRequest({ content: 'Title', complexity: 'local' });
  assert.equal(viaBody.ok, true);
  assert.equal(viaBody.requestedComplexity, 'local');
  assert.equal(viaBody.routingRequest.complexitySource, 'structured-body');

  assert.deepEqual(PROMPT_COMPLEXITY_VALUES, ['low', 'medium', 'high', 'ludicrous', 'local']);
  assert.equal(PROMPT_COMPLEXITY_TAG, 'complexity: low|medium|high|ludicrous|local');
  assert.ok(ROUTING_COMPLEXITIES.includes('local'));

  assert.equal(rowRequestsLocalTier({ content: 'x\ncomplexity: local' }), true);
  assert.equal(rowRequestsLocalTier({ content: 'x\ncomplexity: low' }), false);
  assert.equal(rowRequestsLocalTier({ content: 'x' }), false);
  assert.equal(rowRequestsLocalTier({ content: 'x', complexity: 'local' }), true);
});

test('area 3 — a contradiction between tag and body still fails closed', () => {
  const conflict = normalizeQueueRoutingRequest({ content: 'Title\ncomplexity: local', complexity: 'high' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'ROUTING_COMPLEXITY_CONFLICT');
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. No automatic routing into or out of it.
// ═══════════════════════════════════════════════════════════════════════════

test('area 4 — nothing classifies a prompt into `local`', () => {
  // No tag, empty content, prose that mentions local, an unknown value: none of
  // these may land on the local tier.
  const untagged = normalizeQueueRoutingRequest({ content: 'Title\n\n## Context\nnothing here' });
  assert.equal(untagged.ok, true);
  assert.equal(untagged.requestedComplexity, 'medium');
  assert.notEqual(untagged.requestedComplexity, 'local');

  for (const content of ['', 'Title', 'Title\ncomplexity: unknown-tier', 'Title\nlocal models are great']) {
    const result = normalizeQueueRoutingRequest({ content });
    if (result.ok) assert.notEqual(result.requestedComplexity, 'local', `"${content}" must not classify as local`);
  }

  // The default fallback is a constant, not a tier that could drift to local.
  assert.equal(normalizeQueueRoutingRequest({ content: 'Title', defaultComplexity: 'medium' }).requestedComplexity, 'medium');

  // An invalid value is refused rather than coerced to a neighbouring tier.
  const invalid = normalizeQueueRoutingRequest({ content: 'Title', complexity: 'localish' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID_ROUTING_COMPLEXITY');
  assert.match(invalid.error, /local/);
});

test('area 4 — nothing demotes a local prompt out of the tier', () => {
  // The tier resolvers that could substitute a paid model must have no local rung.
  assert.equal(Object.prototype.hasOwnProperty.call(SAFE_MODEL_TIER_DEFAULTS, 'local'), false);
  assert.equal(DEFAULT_MODEL_TIERS.local.provider, 'local');
  assert.equal(DEFAULT_MODEL_TIERS.local.model, '');
  assert.equal(DEFAULT_MODEL_TIERS.local.fallbackModel, null);

  // A local row is still recognised as local with the tier unconfigured, and it
  // keeps `local` as its complexity — never a neighbouring paid tier.
  const localTier = localTierForRow({ row: { content: 'Title\ncomplexity: local' } });
  assert.ok(localTier);
  assert.equal(localTier.complexity, 'local');
  assert.equal(localTier.configured, false, 'the shipped local tier is unconfigured until the operator sets it');

  // The fallback resolver itself refuses a local row outright, whatever the tier
  // config or the failed provider says.
  const sabotagedConfig = { modelTiers: { local: { provider: 'local', model: 'devstral-small-2', fallbackModel: 'claude-opus-5' } } };
  assert.equal(resolveFallbackTierModel({ content: 'Title\ncomplexity: local', model: 'devstral-small-2' }, sabotagedConfig), null);
  assert.equal(resolveFallbackTierModel({ content: 'Title\ncomplexity: local' }, sabotagedConfig), null);
  assert.equal(localTierFallbackRefusal({ complexity: 'local' }), 'No fallback — local only. A local run never becomes a paid run.');
  assert.equal(localTierFallbackRefusal({ failedProvider: 'ollama' }), 'No fallback — local only. A local run never becomes a paid run.');
  assert.equal(localTierFallbackRefusal({ complexity: 'high', provider: 'anthropic' }), null);

  // A local prompt is never escalated to a paid prompt review.
  assert.equal(promptReviewTierForComplexity('local'), 'local');
  const policy = resolvePromptReviewPolicy({ tier: 'local', reviewCfg: { modes: { local: 'auto', medium: 'auto' } } });
  assert.equal(policy.mode, 'skip');
  assert.equal(policy.shouldRunReview, false);
  assert.equal(policy.auditStatus, 'skipped_local_tier');

  // A local row's liveness tier stays local, and the watchdog does not
  // auto-enroll it.
  assert.equal(resolveAuthoritativeLivenessComplexity({ content: 'Title\ncomplexity: local' }).complexity, 'local');
  assert.equal(resolveLivenessWindowMinutes('local'), resolveLivenessWindowMinutes('high'));
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. Refusal when unreachable, with no paid spawn. (FAILURE CONDITION)
// ═══════════════════════════════════════════════════════════════════════════

test('area 5 — the real launch gate refuses an unreachable local endpoint and spawns nothing', async () => {
  const spawns = [];
  const refusals = [];

  // The real policy function, the real probe (a real refused TCP connection),
  // and the real tier resolution the launch body performs.
  const result = await launchWithLocalTierPolicy({
    localTier: localTierForRow({ row: { content: 'Title\ncomplexity: local' }, tierConfig: LOCAL_TIER_CFG }),
    probe: probeLocalEndpoint,
    spawn: async () => {
      spawns.push('paid-runner');
      throw new Error('a paid runner must never be reached for a local row');
    },
    onUnreachable: async (outcome) => { refusals.push(outcome); },
  });

  assert.equal(result.stopped, true);
  assert.equal(result.spawned, false);
  assert.equal(spawns.length, 0, 'no paid runner may be spawned when the local endpoint is unreachable');
  assert.equal(refusals.length, 1, 'the refusal must be reported so the row can be parked');

  const refusal = refusals[0];
  assert.equal(refusal.address, 'http://127.0.0.1:8081');
  assert.match(refusal.message, /127\.0\.0\.1:8081/, 'the refusal must name the server address');
  assert.match(refusal.message, /complexity: local/);
  assert.match(refusal.message, /No paid model/);
  assert.equal(refusal.terminalReason.retryable, true);
  assert.equal(refusal.terminalReason.state, 'LOCAL_TIER_UNREACHABLE');
  assert.equal(refusal.terminalReason.evidence.paidFallbackUsed, false);
  assert.equal(refusal.terminalReason.evidence.address, 'http://127.0.0.1:8081');
});

test('area 5 — the same gate DOES continue when the endpoint answers, so the refusal is not vacuous', async () => {
  await withFakeEndpoint((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'devstral-small-2' }] }));
  }, async (baseUrl) => {
    const spawns = [];
    const result = await launchWithLocalTierPolicy({
      localTier: localTierForRow({
        row: { content: 'Title\ncomplexity: local' },
        tierConfig: { ...LOCAL_TIER_CFG, host: baseUrl },
      }),
      probe: probeLocalEndpoint,
      spawn: async () => { spawns.push('local-runner'); return 'ran'; },
      onUnreachable: () => { throw new Error('must not refuse a reachable endpoint'); },
    });
    assert.equal(result.stopped, false);
    assert.equal(result.spawned, true);
    assert.deepEqual(spawns, ['local-runner']);
  });
});

test('area 5 — an unconfigured local tier is refused by naming the toggle, not a server', async () => {
  const spawns = [];
  const result = await evaluateLocalTierPreLaunch({
    row: { content: 'Title\ncomplexity: local' },
    // The shipped default: provider local, no host, no model.
    tierConfig: { ...DEFAULT_MODEL_TIERS.local },
    spawn: async () => { spawns.push('paid-runner'); },
  });
  assert.equal(result.local, true);
  assert.equal(result.refused, true);
  assert.equal(spawns.length, 0);
  assert.match(result.refusal.message, /Show local model tier/);
  assert.match(result.refusal.message, /never .*fall back|will not fall back/);
  assert.equal(result.refusal.terminalReason.evidence.configured, false);
  assert.equal(localTierUnreachableMessage({ address: null, configured: false }), localTierUnreachableTerminalReason({ address: null, configured: false }).headline);
});

test('area 5 — a non-local row is never gated by the local policy', async () => {
  // spawn-claude-code.js passes config.modelTiers.local as tierConfig for EVERY row,
  // and the shipped default carries provider 'local'. That exact shape must not gate
  // a non-local row (2026-09-18: it refused every queued prompt, q12296 #7628).
  const tierConfigs = [
    { provider: 'anthropic', model: 'claude-opus-5' },
    { ...DEFAULT_MODEL_TIERS.local },
    { ...DEFAULT_MODEL_TIERS.local, host: 'http://127.0.0.1:11434', model: 'qwen3-coder' },
  ];
  for (const tierConfig of tierConfigs) {
    for (const complexity of ['low', 'medium', 'high', 'ludicrous']) {
      const spawns = [];
      const result = await evaluateLocalTierPreLaunch({
        row: { content: `Title\ncomplexity: ${complexity}` },
        tierConfig,
        // If the policy probed at all, this probe would throw.
        probe: async () => { throw new Error('a paid tier must not be probed'); },
        onContinue: async () => { spawns.push(complexity); },
      });
      assert.equal(result.local, false, `${complexity} with ${tierConfig.provider} tier config`);
      assert.equal(result.refused, false);
      assert.equal(result.spawned, true);
      assert.deepEqual(spawns, [complexity]);
    }
  }
});

test('area 5 — the launch body calls the gate before any credential inspection and before the claim', () => {
  const source = read('src/spawn/spawn-claude-code.js');
  const gateAt = source.indexOf('evaluateLocalTierPreLaunch({');
  const credentialAt = source.indexOf('const gate = await resolveLaunchCredentialGate({');
  // The call site, not the module import at the top of the file.
  const holdCallAt = source.indexOf('queueSetPreLaunchHold(preClaimRow.id, LOCAL_TIER_UNAVAILABLE_HOLD_REASON');
  assert.ok(gateAt > 0, 'the launch body must call the local gate');
  assert.ok(credentialAt > gateAt, 'the local gate must run before the credential gate');
  assert.ok(holdCallAt > gateAt, 'the refusal must park the row through the pre-launch hold');
  // The refusal returns before the claim, which is what keeps "approved-and-waiting" true.
  assert.match(source.slice(gateAt, gateAt + 3000), /if \(_localDecision\.refused\) \{[\s\S]*?return bypassPausedQueue/);
  // No fallback branch exists inside the gate: the refusal path has no model or
  // tier substitution in it.
  const refusalBlock = source.slice(source.indexOf('if (_localDecision.refused)'), source.indexOf('if (_localDecision.refused)') + 400);
  assert.doesNotMatch(refusalBlock, /fallbackModel|resolveFallbackTierModel|SAFE_MODEL_TIER_DEFAULTS/);
  // The new preflight is registered with the launch-gate classifier, as every
  // other launch preflight is: it declares itself row-attributable, because the
  // refusal is about the row's own endpoint and never about the project.
  assert.match(source, /classifyLaunchPreflightGate\('local-tier-endpoint'\);/);
  assert.match(source, /'local-tier-endpoint': Object\.freeze\(\{ scope: 'row-attributable' \}\)/);
});

test('area 5 — the refused local row is parked approved-and-waiting, not failed', () => {
  const server = read('src/server.js');
  const queue = read('src/queue.js');
  // Parked through the existing waiting lifecycle: `setPreLaunchHold` writes the
  // preLaunchHold metadata and moves the row to `waiting` with its approval kept.
  const setHoldAt = queue.indexOf('export function setPreLaunchHold(id, holdReason, message, details = {}) {');
  assert.ok(setHoldAt > 0, 'setPreLaunchHold must exist');
  const setHoldBody = queue.slice(setHoldAt, queue.indexOf('export function recordDependencyBaselineWait', setHoldAt));
  assert.match(setHoldBody, /preLaunchHold: \{/);
  assert.match(setHoldBody, /status = 'waiting'/);
  assert.match(setHoldBody, /pre_approved = 1/);
  // The refused row is never marked failed by the refusal path.
  const gateSource = read('src/spawn/spawn-claude-code.js');
  const gateAt = gateSource.indexOf('evaluateLocalTierPreLaunch({');
  const gateBlock = gateSource.slice(gateAt, gateAt + 2200);
  assert.doesNotMatch(gateBlock, /queueUpdateStatus\([^)]*'failed'/, 'a refused local row must not be failed');
  assert.doesNotMatch(gateBlock, /markLaunchFailed|markLaunchNotAccepted/, 'a refused local row must not consume a launch-failure budget');
  // Released through the existing lifecycle recheck gate, with approval kept,
  // and without contacting the endpoint (no probe in the release branch).
  const releaseAt = server.indexOf('meta?.preLaunchHold?.reason === LOCAL_TIER_UNAVAILABLE_HOLD_REASON');
  assert.ok(releaseAt > 0, 'the waiting tick must know about the local hold or the row is stranded');
  const releaseBlock = server.slice(releaseAt, releaseAt + 1600);
  // #8579 — the same branch also releases the no_agent_available hold, passing
  // the held reason through.
  assert.match(releaseBlock, /queueReleasePreLaunchHold\(entry\.id, _waitHoldReason, \{ keepApproval: true \}\)/);
  assert.match(releaseBlock, /next_recheck_at/);
  assert.doesNotMatch(releaseBlock, /probeLocalEndpoint|fetch\(/, 'releasing the hold must not itself contact the local endpoint');
  // The hold reason is a named constant, not a loose string.
  assert.equal(LOCAL_TIER_UNAVAILABLE_HOLD_REASON, 'local_tier_unreachable');
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. Hiding the card still routes a tagged prompt.
// ═══════════════════════════════════════════════════════════════════════════

test('area 6 — the Local card sits above Low and is hidden unless the toggle is on', () => {
  const ctx = vm.createContext({});
  vm.runInContext(extractVarArray(dashboardSource, 'MT_TIERS'), ctx);
  vm.runInContext(extractFunction(dashboardSource, '_mtLocalTierCardVisible'), ctx);
  vm.runInContext('var _mtShowLocalTier = false;', ctx);

  const keys = Array.from(ctx.MT_TIERS, (t) => t.key);
  // #8479 added the Agent Review card after Coordinator Review; #8480 the Brainstorm card.
  assert.deepEqual(keys, ['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview', 'agentReview', 'brainstorm'], 'Local must be the first Tier Routing card');
  assert.equal(ctx.MT_TIERS[0].label, 'Local');
  assert.ok(ctx.MT_TIERS[0].level < ctx.MT_TIERS[1].level, 'the Local card must not be costed above Low');

  ctx._mtShowLocalTier = false;
  const hidden = Array.from(ctx.MT_TIERS.filter(ctx._mtLocalTierCardVisible), (t) => t.key);
  assert.equal(hidden.includes('local'), false, 'the card is hidden while the toggle is off');
  assert.deepEqual(hidden, ['low', 'medium', 'high', 'ludicrous', 'coordinatorReview', 'agentReview', 'brainstorm']);

  ctx._mtShowLocalTier = true;
  const shown = Array.from(ctx.MT_TIERS.filter(ctx._mtLocalTierCardVisible), (t) => t.key);
  assert.equal(shown[0], 'local');
});

test('area 6 — hiding the card cannot change routing: the flag exists only in the display layer', () => {
  // `_mtShowLocalTier` is a renderer flag. If it were read by routing, hiding the
  // card could demote a tagged prompt — the exact failure this test rules out.
  for (const file of [
    'src/local-model-tier.js',
    'src/local-tier-launch-policy.js',
    'src/spawn/spawn-claude-code.js',
    'src/server.js',
    'src/queue.js',
    'src/routes/settings.js',
  ]) {
    assert.doesNotMatch(read(file), /_mtShowLocalTier/, `${file} must not read the display flag`);
  }
  // A tagged prompt is a local row whether or not the card was ever rendered.
  assert.equal(localTierForRow({ row: { content: 'Title\ncomplexity: local' }, tierConfig: LOCAL_TIER_CFG })?.complexity, 'local');
  assert.equal(localTierForRow({ row: { content: 'Title\ncomplexity: local' }, tierConfig: { ...DEFAULT_MODEL_TIERS.local } })?.tier, 'local');

  // And the toggle persists exactly one boolean display key, nothing else.
  const toggle = extractFunction(dashboardSource, 'mtToggleShowLocalTier');
  assert.match(toggle, /state\.settings\[_MT_LOCAL_TIER_SETTING\] = _mtShowLocalTier/);
  assert.match(dashboardSource, /const _MT_LOCAL_TIER_SETTING = 'showLocalModelTier';/);
  assert.match(read('src/routes/settings.js'), /'showLocalModelTier' in updates/);
  // Off by default: the flag starts false and is only true when explicitly set.
  assert.match(dashboardSource, /var _mtShowLocalTier = false;/);
  assert.match(dashboardSource, /_mtShowLocalTier = serverSettings\[_MT_LOCAL_TIER_SETTING\] === true;/);
  // The toggle is rendered in the panel header next to Refresh models.
  const header = extractFunction(dashboardSource, '_mtTabHeader');
  assert.match(header, /id="mt-local-tier-toggle"/);
  assert.match(header, /Show local model tier/);
  assert.ok(header.indexOf('refresh-model-lists-btn') < header.indexOf('mt-local-tier-toggle'), 'the toggle sits beside Refresh models');
});

// ═══════════════════════════════════════════════════════════════════════════
// 7. No fallback control rendered on the Local card.
// ═══════════════════════════════════════════════════════════════════════════

function tierBodyContext(tierCfg) {
  const ctx = vm.createContext({
    state: { modelTiers: { local: tierCfg, low: tierCfg } },
    esc: (v) => String(v),
    _mtIcon: () => '<i></i>',
    _mtTierCfg: () => ({ ...tierCfg }),
    _modelTierEffortOptions: () => [],
    _modelTierShowsAgyEffort: () => false,
    _modelTierEffortSelectOptions: () => '',
    _shouldShowOrbitApolloProviderOption: () => false,
    _mtModelOptionsHtml: () => '<option>devstral-small-2</option>',
    _mtProviderSigil: () => '<span></span>',
    orbitAgentHarnessOptions: () => '<option value="automatic">Automatic</option>',
    _mtFallbackModelOptionsHtml: () => '<option value="claude-opus-5">claude-opus-5</option>',
    _mtTierAuthSection: () => '<div id="auth"></div>',
    _mtTierOverride: () => '<div id="override"></div>',
    _mtProviderRequiresVaultKey: () => false,
    _mtProviderKeyWarningHtml: () => '',
    _mtCuratedBucketForProvider: (p) => p,
    getModelListForProvider: () => [],
    getModelStateForProvider: () => [],
    MODEL_HIDE_PROVIDERS: [],
    MODEL_TIER_MODELS: {},
    EMERGENCY_CURATED_MODELS_FALLBACK: {},
    LUDICROUS_ELIGIBLE_MODELS: [],
    getStableModelDefaultForProvider: () => '',
  });
  vm.runInContext(extractFunction(dashboardSource, '_mtTierBody'), ctx);
  return ctx;
}

test('area 7 — the Local card renders no fallback control, only the local-only reason', () => {
  const localCfg = { provider: 'local', model: 'devstral-small-2', host: 'http://127.0.0.1:8081', effort: 'default', fallbackModel: 'claude-opus-5' };
  const localBody = tierBodyContext(localCfg)._mtTierBody({ key: 'local', spec: 'local', label: 'Local', level: 0, note: 'x' });
  assert.doesNotMatch(localBody, /fallback-dropdown-local/, 'the Local card must not render a fallback dropdown');
  assert.doesNotMatch(localBody, /onModelTierFallbackChange\('local'/, 'the Local card must not wire a fallback handler');
  assert.match(localBody, /No fallback — local only/);
  assert.match(localBody, /id="local-no-fallback-local"/);

  // Control case: an ordinary tier still renders the control, so the assertion
  // above is about the local card and not about a stubbed-out body.
  const paidBody = tierBodyContext({ provider: 'anthropic', model: 'claude-opus-5', effort: 'high', fallbackModel: '' })._mtTierBody(
    { key: 'low', spec: 'low', label: 'Low', level: 1, note: 'y' },
  );
  assert.match(paidBody, /fallback-dropdown-low/);
  assert.match(paidBody, /On failure, retry with:/);
  assert.doesNotMatch(paidBody, /No fallback — local only/);
});

test('area 7 — the Local card header shows a local chip instead of a price chip', () => {
  const cfg = { provider: 'local', model: 'devstral-small-2', host: 'http://127.0.0.1:8081', effort: 'default', fallbackModel: '' };
  const ctx = vm.createContext({
    state: { modelTiers: {} },
    esc: (v) => String(v),
    _mtIcon: () => '<i></i>',
    _mtTierCfg: () => ({ ...cfg }),
    _mtProviderMeta: () => ({ label: 'Local' }),
    _mtProviderSigil: () => '<span></span>',
    _mtAuthBadge: () => '<span></span>',
    _mtCostMeter: (level) => `<span class="mt-costmeter" data-level="${level}"></span>`,
    _mtTierBody: () => '',
    orbitResolvedHarnessLabel: () => 'Automatic',
    _modelTierEffortOptions: () => [],
    _modelTierEffortLabel: () => 'default',
    MODEL_TIER_MODELS: { local: ['a'] },
    getModelListForProvider: () => ['devstral-small-2'],
    _modelTierSaveInFlight: {},
    _mtExpandedTier: null,
  });
  vm.runInContext(extractFunction(dashboardSource, '_mtTierCard'), ctx);
  const tier = { key: 'local', spec: 'local', label: 'Local', level: 0, note: 'x' };
  const html = ctx._mtTierCard(tier);
  assert.match(html, /mt-local-chip/);
  assert.doesNotMatch(html, /mt-costmeter/, 'the Local card must not show a cost meter');
  assert.match(html, /No fallback — local only/);
  assert.doesNotMatch(html, /Fallback: /);

  const paid = ctx._mtTierCard({ key: 'low', spec: 'low', label: 'Low', level: 1, note: 'y' });
  assert.match(paid, /mt-costmeter/);
  assert.doesNotMatch(paid, /mt-local-chip/);
});

// ═══════════════════════════════════════════════════════════════════════════
// 8. $0 estimate.
// ═══════════════════════════════════════════════════════════════════════════

test('area 8 — a local run costs $0 and never counts against quota', () => {
  const cost = localTierCostEstimate();
  assert.equal(cost.usd, 0);
  assert.equal(cost.chip, 'local');
  assert.equal(cost.countsAgainstSubscriptionQuota, false);
  assert.equal(cost.countsAgainstApiQuota, false);
});

test('area 8 — the coordinator projection for a local subtask is $0, not a neighbour tier price', () => {
  const localProjection = computeCoordinatorCostProjection({ subtasks: [{ complexity: 'local' }], config: {} });
  assert.equal(localProjection.totalUSD, 0);
  assert.equal(localProjection.perModel[0].model, null);

  // Control: the same shape at `high` is priced, so $0 is the local tier and not
  // an artefact of the fixture.
  const highProjection = computeCoordinatorCostProjection({ subtasks: [{ complexity: 'high' }], config: {} });
  assert.ok(highProjection.totalUSD > 0);
});

// ═══════════════════════════════════════════════════════════════════════════
// 9. One-at-a-time slot behaviour.
// ═══════════════════════════════════════════════════════════════════════════

test('area 9 — one local run at a time, independent of the parallel session cap', () => {
  assert.equal(LOCAL_TIER_MAX_CONCURRENT, 1);
  assert.equal(localTierLaneAvailable(0), true);
  assert.equal(localTierLaneAvailable(1), false);
  assert.equal(localTierLaneAvailable(4), false);
  assert.equal(localTierLaneAvailable(-3), true);
  assert.match(localTierLaneRefusalMessage(), /One GPU serves one local run at a time/);

  // Only local rows count as local lanes.
  const entries = [
    { queueRowId: 1, slug: 'orbit' },
    { queueRowId: 2, slug: 'orbit' },
    { queueRowId: 3, slug: 'orbit' },
  ];
  const localRowIds = new Set([2, 3]);
  assert.equal(countLocalTierLanes(entries, { isLocalRow: (e) => localRowIds.has(e.queueRowId) }), 2);
  assert.equal(countLocalTierLanes(entries, { isLocalRow: () => false }), 0);
  assert.equal(countLocalTierLanes(entries), 0);
});

test('area 9 — the rule is carried by the existing dispatch-lane accounting, not a second scheduler', () => {
  const server = read('src/server.js');
  const accounting = read('src/queue-live-slot-accounting.js');
  // The local rule reads the SAME occupancy source the capacity check uses.
  const tickAt = server.indexOf('const _runProjectDispatchTick = async (slug, { setPhase, launch, refresh }) => {');
  assert.ok(tickAt > 0);
  const tick = server.slice(tickAt, tickAt + 200000);
  assert.match(tick, /const _dispatchSessionAccounting = \(\) => activeRunningQueueSessions\(slug\);/);
  assert.match(tick, /const _localTierLanesOccupied = \(\) => countLocalTierLanes\(_dispatchSessionAccounting\(\)/);
  assert.match(tick, /if \(rowRequestsLocalTier\(row\) && !localTierLaneAvailable\(_localTierLanesOccupied\(\)\)\) \{/);
  assert.match(tick, /local_tier_lane:q\$\{row\.id\}/);
  // The cap itself is untouched: the parallel-session limit is still resolved the
  // same way and the accountancy module gains no timer, interval or sweep.
  assert.match(tick, /const maxParallel = resolveProjectParallelSessions\(config\.projects\?\.\[slug\], executionLimits\.project\);/);
  assert.doesNotMatch(accounting, /setInterval|setTimeout|localTier/);
  assert.doesNotMatch(server.slice(tickAt, tickAt + 200000), /setInterval\([\s\S]{0,200}local_tier_lane/);
});

// ═══════════════════════════════════════════════════════════════════════════
// 10. The four existing tiers route exactly as before.
// ═══════════════════════════════════════════════════════════════════════════

test('area 10 — low/medium/high/ludicrous still parse, resolve and route unchanged', () => {
  const expectedReviewTier = { low: 'low', medium: 'medium', high: 'high', ludicrous: 'ludicrous' };
  const expectedWindow = { low: 30, medium: 45, high: 90, ludicrous: 240 };
  const expectedMode = { low: 'skip', medium: 'auto', high: 'manual' };

  for (const complexity of ['low', 'medium', 'high', 'ludicrous']) {
    // Tag parsing and normalisation.
    assert.equal(inspectPromptRoutingTags(`Title\ncomplexity: ${complexity}`).complexity, complexity);
    const normalized = normalizeQueueRoutingRequest({ content: `Title\ncomplexity: ${complexity}` });
    assert.equal(normalized.ok, true);
    assert.equal(normalized.requestedComplexity, complexity);
    assert.equal(normalized.routingRequest.complexitySource, 'content-tag');

    // Review routing (ludicrous inherits High, as before).
    assert.equal(promptReviewTierForComplexity(complexity), expectedReviewTier[complexity]);
    const policy = resolvePromptReviewPolicy({ tier: complexity, reviewCfg: { modes: {} } });
    if (complexity !== 'ludicrous') assert.equal(policy.mode, expectedMode[complexity]);

    // Watchdog windows.
    assert.equal(resolveLivenessWindowMinutes(complexity), expectedWindow[complexity]);
    assert.equal(resolveAuthoritativeLivenessComplexity({ content: `Title\ncomplexity: ${complexity}` }).complexity, complexity);

    // Row locality must not claim any of them.
    assert.equal(rowRequestsLocalTier({ content: `Title\ncomplexity: ${complexity}` }), false);
    assert.equal(localTierForRow({ row: { content: `Title\ncomplexity: ${complexity}` }, tierConfig: { provider: 'anthropic' } }), null);
    // The launch gate passes the REAL local tier config for every row. Its default
    // provider is local, and that must not make a non-local row local (q12296).
    assert.equal(localTierForRow({ row: { content: `Title\ncomplexity: ${complexity}` }, tierConfig: { ...DEFAULT_MODEL_TIERS.local } }), null);
  }

  // The existing tier definitions are byte-for-byte what they were.
  assert.deepEqual(DEFAULT_MODEL_TIERS.low, { provider: 'google', model: 'gemini-2.5-flash', effort: 'default', authMode: 'subscription', fallbackModel: null });
  assert.deepEqual(DEFAULT_MODEL_TIERS.medium, { provider: 'anthropic', model: 'claude-sonnet-5', effort: 'high', authMode: 'subscription', fallbackModel: null });
  assert.deepEqual(DEFAULT_MODEL_TIERS.high, { provider: 'anthropic', model: 'claude-opus-5', effort: 'high', authMode: 'subscription', fallbackModel: 'claude-sonnet-5' });
  assert.deepEqual(DEFAULT_MODEL_TIERS.ludicrous, { provider: 'anthropic', model: 'claude-fable-5-2', effort: 'high', authMode: 'subscription', fallbackModel: 'claude-opus-5' });
  assert.deepEqual(DEFAULT_MODEL_TIERS.coordinatorReview, { provider: 'anthropic', model: 'claude-opus-5', effort: 'high', authMode: 'subscription', fallbackModel: null });
  assert.deepEqual(Object.keys(SAFE_MODEL_TIER_DEFAULTS), ['low', 'medium', 'high', 'ludicrous', 'coordinatorReview']);

  // An existing tier still validates through the curated path, unchanged.
  const CURATED_STATE = {
    settings: {
      modelState: {
        google: [{ id: 'gemini-2.5-flash', curated: true, enabled: true, category: 'chat' }],
        anthropic: [
          { id: 'claude-sonnet-5', curated: true, enabled: true, category: 'chat' },
          { id: 'claude-opus-5', curated: true, enabled: true, category: 'chat' },
          { id: 'claude-fable-5-2', curated: true, enabled: true, category: 'chat' },
        ],
      },
    },
  };
  const curatedConfig = { ...CURATED_STATE, modelTiers: DEFAULT_MODEL_TIERS };
  for (const complexity of ['low', 'medium', 'high', 'ludicrous']) {
    const validation = resolveValidatedTierModel(curatedConfig, complexity, DEFAULT_MODEL_TIERS[complexity]);
    assert.equal(validation.allowed, true, `${complexity} must still resolve`);
    assert.equal(validation.substituted, false, `${complexity} must not be substituted`);
    assert.equal(validation.model, DEFAULT_MODEL_TIERS[complexity].model);
  }
  // And an unknown paid tier model is still substituted exactly as before.
  const uncuratedTier = { provider: 'anthropic', model: 'not-a-real-model', fallbackModel: 'claude-sonnet-5' };
  const uncurated = resolveValidatedTierModel(
    { ...CURATED_STATE, modelTiers: { ...DEFAULT_MODEL_TIERS, high: uncuratedTier } },
    'high',
    uncuratedTier,
  );
  assert.equal(uncurated.allowed, true);
  assert.equal(uncurated.substituted, true);
  assert.equal(uncurated.model, 'claude-sonnet-5');
});

// ═══════════════════════════════════════════════════════════════════════════
// Cross-cutting: no tier list still enumerates only four tiers.
// ═══════════════════════════════════════════════════════════════════════════

test('no tier enumeration in the codebase stops at four tiers', () => {
  const fourTierTag = /complexity: low\|medium\|high\|ludicrous(?!\|local)/;
  for (const file of [
    'src/prompt-contract.js',
    'src/mcp-server.js',
    'src/apollo/setup-docs.js',
    'src/routes/queue.js',
    'src/server.js',
  ]) {
    const content = read(file);
    assert.doesNotMatch(content, fourTierTag, `${file} still carries a four-tier tag`);
    assert.match(content, /low\|medium\|high\|ludicrous\|local/, `${file} must advertise the fifth tier`);
  }
  assert.match(read('src/mcp-server.js'), /enum: \['low', 'medium', 'high', 'ludicrous', 'local'\]/);
  assert.match(read('src/model-routing-truth.js'), /new Set\(\['low', 'medium', 'high', 'ludicrous', 'local'\]\)/);
  assert.match(read('src/model-routing-truth.js'), /low, medium, high, ludicrous, or local/);
  assert.match(read('src/model-profile-utils.js'), /CANONICAL_MODEL_TIER_KEYS = \['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview'\]/);
  assert.match(read('src/routes/settings.js'), /const CANONICAL = \['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview', AGENT_REVIEW_TIER_KEY, 'brainstorm'\]/);
  assert.match(read('src/server.js'), /const _CANONICAL_TIER_KEYS = \['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview', 'agentReview', 'brainstorm'\]/);
  // The queue-creation error message names the fifth tier.
  assert.match(read('src/mcp-server.js'), /Add 'complexity: low\|medium\|high\|ludicrous\|local' on line 2/);
  // The dashboard's three tier lists.
  assert.match(dashboardSource, /const CANONICAL_TIERS = \['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview', 'agentReview', 'brainstorm'\]/);
  assert.match(dashboardSource, /const _MT_PROFILE_TIER_KEYS = \['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview'\]/);
  assert.match(dashboardSource, /onModelTierHostChange/);
  // A saved profile may carry the local tier.
  assert.match(dashboardSource, /const keys = \['local', 'low', 'medium', 'high', 'ludicrous'\];/);
  // The pipeline cost badge says "local" rather than a dollar label, matching the
  // Model Tiers card chip.
  const pipeline = read('src/modules/pipeline.js');
  assert.match(pipeline, /local: Object\.freeze\(\{ label: 'local'/);
  assert.match(pipeline, /title: 'Local complexity — runs on your machine at \$0'/);
  assert.deepEqual(
    Object.keys(_validateModelProfileConfig({ local: { provider: 'local', model: 'devstral-small-2' } })),
    ['local'],
  );
  assert.equal(isLocalTierProvider('local'), true);
  assert.deepEqual(LOCAL_TIER_PROVIDERS, ['local', 'ollama', 'lmstudio', 'custom']);
  assert.equal(isLocalTierComplexity('local'), true);
  assert.equal(LOCAL_TIER_PROVIDERS.includes(resolveLocalTierEndpoint({ complexity: 'local', tierConfig: { provider: 'local' } }).provider), true);
});

test('hotfix — expanding a tier card references the tier list that exists', () => {
  // #7615 and #7628 called _MT_TIERS.find() inside mtToggleTier, but the list is
  // MT_TIERS. The ReferenceError fired before the open class was toggled, so no
  // tier card on Model Tiers could be opened (2026-09-18).
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.equal(/\b_MT_TIERS\b/.test(html), false);
  const toggle = html.slice(html.indexOf('function mtToggleTier('), html.indexOf('function mtToggleTier(') + 1500);
  assert.match(toggle, /\bMT_TIERS\.find\(/);
  assert.match(html, /\bvar MT_TIERS = \[/);
});
