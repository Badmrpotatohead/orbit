// ============================================================
// Orbit — per-runner model catalogue, filtered to models that can actually work
// ============================================================
//
// WHY THIS EXISTS, and what it cost not to have it.
//
// The Agent Session launch sheet has had a Model dropdown all along. For OpenCode it was
// always empty, and said so: "Orbit has no default for this vendor, so it is not choosing
// one for you." The dropdown is filled by matching Orbit's own Apollo model catalogue
// against each runner's `providers` and `supportedModels`, and OpenCode's recorded
// `supportedModels` is the literal string `provider/model` — a description of the FORMAT,
// not a pattern that matches any real id. So nothing ever matched.
//
// That left the operator choosing OpenCode's model outside Orbit, and on 2026-09-03 it
// was pointed at an image model. Every attempt to prove OpenCode could run a shell
// command failed for five minutes at a time with no visible reason, because an agent
// whose model cannot call tools cannot run anything at all. OpenRouter said so plainly —
// "No endpoints found that support tool use" — but only inside the CLI's own screen,
// where Orbit never looks. Measured against a tool-capable model minutes later, the same
// runner passed all five agent-action capabilities on the first attempt.
//
// THE FILTER IS NOT ORBIT'S OPINION. `~/.cache/opencode/models.json` is OpenCode's own
// catalogue, written by OpenCode, carrying a `tool_call` boolean per model. This module
// reads that field and nothing else decides the question. Orbit does not maintain a
// hand-written allowlist that would drift the moment a vendor ships a model, and it does
// not guess from a name — `nano-banana-pro` is not obviously an image model to a regular
// expression, and the next one will not be either.
//
// SCOPED TO WHAT THE OPERATOR CAN ACTUALLY USE. The cache lists 213 providers. A dropdown
// of every model on all of them is not a choice, it is a haystack. The list is therefore
// narrowed to providers OpenCode reports as authenticated, which
// `agent-harness-runtime.js` already probes and already returns as
// `authenticatedProviders` — provider NAMES only, never credentials.
//
// NOTHING HERE READS A CREDENTIAL. The catalogue file holds model metadata. `auth.json`
// is deliberately not opened: which providers are signed in arrives as a list of names
// from a probe that has already been through the auth boundary's review.

import { readFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
// #7216b: `opencode debug config` used to run as execFileSync from inside HTTP
// handlers, so listing a runner's models blocked the server for as long as the
// CLI took to start. The command now runs in the scan executor worker, behind
// the same coalescing and bounded freshness as every other CLI lookup.
import { CLI_DISCOVERY_STATE, discoverCli, peekCli } from '../cli-discovery.js';
import { OPENAI_MODELS, curatedPickerModels } from '../apollo-model-catalog.js';
// #defect(codex-model-dropdown-missing-astra) — the codex catalogue used to be a
// hand-typed `models` array of three ids (commit 1bf3ae57b), which is exactly the
// pattern this file's own header forbids: a vendor ships a new model
// (`gpt-6-astra`) and the dropdown never learns about it because nothing here reads
// from a shared source. `model-registry.js` is the single place both flags this
// module needs already live together: `curated` (Orbit has vetted the model and
// wants it offered to an operator) and `selectable` — EXCEPT that `selectable` in
// that registry answers a different question ("can this id be assigned as a model
// TIER", per the `MODEL_TIER_MODELS`/xai comment there), not "should Codex CLI's
// launch dropdown offer it". Proof: `gpt-5.6-terra` and `gpt-5.6-luna` are marked
// `curated: true` but `selectable: false` in that registry, yet both are
// long-standing Codex tiers this dropdown must keep showing. So the authority used
// here is `curated` alone for the `openai` provider — every id the registry has
// vetted as a real, offerable OpenAI model — and `SIVANTS_MODEL_FALLBACK` from
// config.js supplies the default tier, exactly as it already does for Apollo.
// Display names come from `apollo-model-catalog.js`'s `OPENAI_MODELS` where an id
// is listed there, and are otherwise derived from the id itself (see
// `_deriveOpenAiDisplayName` below) rather than hand-typed per id.
import { MODEL_REGISTRY } from '../model-registry.js';
import { SIVANTS_MODEL_FALLBACK } from '../config.js';
// #7628 — one literal for the Go provider id, declared beside the harness that serves
// it (coding-runner-registry.js), so the tier provider, the auth parser and this
// catalogue cannot drift apart.
import { COMMAND_CODE_PROVIDER_ID, OPENCODE_GO_PROVIDER_ID } from '../coding-runner-registry.js';

const DEFAULT_FS = Object.freeze({ readFileSync });

// `GPT-6 Astra`, `GPT-5.6 Sol` — the pattern every hand-typed OpenAI display name
// in this codebase already follows. Used only for a curated openai id that has no
// entry in apollo-model-catalog.js's OPENAI_MODELS (the tiers, and any future
// curated id), so a new curated model never needs a hand-typed display name here.
function _deriveOpenAiDisplayName(id) {
  const match = String(id).match(/^gpt-([\d.]+)(?:-(.+))?$/);
  if (!match) return id;
  const [, version, suffix] = match;
  const base = `GPT-${version}`;
  if (!suffix) return base;
  const label = suffix.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  return `${base} ${label}`;
}

const _OPENAI_DISPLAY_NAMES = new Map(OPENAI_MODELS.map((model) => [model.id, model.displayName]));

// The curated, offerable OpenAI model ids — see the import comment above for why
// `curated` (not `selectable`) is the flag this dropdown reads from the registry.
const _CODEX_MODELS = Object.freeze(
  (MODEL_REGISTRY.openai || [])
    .filter((model) => model.curated)
    .map((model) => Object.freeze({
      id: model.id,
      displayName: _OPENAI_DISPLAY_NAMES.get(model.id) || _deriveOpenAiDisplayName(model.id),
      provider: 'openai',
      toolCall: true,
      ...(model.id === SIVANTS_MODEL_FALLBACK ? { isDefault: true } : {}),
    })),
);

// `Grok 4.6`, `Grok Build 0.1` — apollo-model-catalog.js has no xai list to borrow
// display names from (xai is not one of Apollo's BYOK vendors), so every xai
// display name is derived from its id the same mechanical way.
function _deriveGrokDisplayName(id) {
  return String(id).split('-').map((word) => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1))).join(' ');
}

// model-registry.js does carry curated `xai` entries (grok-4.6, grok-build-0.1),
// so the same hand-typed-list defect this prompt fixed for `codex` applies here
// too — the old `models` array below hard-typed `grok-4.5`, an id that does not
// exist anywhere in model-registry.js's xai list (confirmed by
// tests/model-registry-6013.test.mjs, which already asserts grok-4.5 is NOT a
// curated fallback id). Derived instead, from the same `curated` flag as codex.
const _GROK_MODELS = Object.freeze(
  (MODEL_REGISTRY.xai || [])
    .filter((model) => model.curated)
    .map((model) => Object.freeze({
      id: model.id,
      displayName: _deriveGrokDisplayName(model.id),
      provider: 'xai',
      toolCall: true,
      ...(model.id === 'grok-4.6' ? { isDefault: true } : {}),
    })),
);

// The id the launch route treats as "no --model flag at all" — see
// session-runtime.js's `modelArgs` composition, which only appends `--model`
// when `modelId` is a non-empty string. Kept here, not invented per-caller, so
// the dropdown, the helper text, and the launch route agree on one spelling.
export const AGENT_DEFAULT_MODEL_ID = '__agent_default';

/**
 * The model id a launch may pass as `--model`.
 *
 * Empty, and the catalogue sentinel Agent default, mean the CLI's own
 * configuration chooses. They are not model ids. Orbit's vendor-catalogue
 * head is not a substitute, and neither is a queued prompt's routing choice.
 */
export function explicitLaunchModelId(modelId) {
  const explicit = modelId == null ? '' : String(modelId).trim();
  if (!explicit || explicit === AGENT_DEFAULT_MODEL_ID) return '';
  return explicit;
}

/**
 * Claude Code's configured model, read from `~/.claude/settings.json`.
 *
 * Display only. Absent, unreadable, or non-string means Orbit does not know,
 * and must not invent one. This is the CLI's own `model` field, never a
 * Settings model tier.
 */
export function cliConfiguredDefaultModel({
  runnerId,
  home = homedir(),
  fs = DEFAULT_FS,
} = {}) {
  const id = String(runnerId || '').trim().toLowerCase();
  if (id !== 'claude' && id !== 'claude-code') return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
  } catch {
    return null;
  }
  const model = parsed?.model;
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  if (!trimmed || trimmed === AGENT_DEFAULT_MODEL_ID) return null;
  return trimmed;
}

/**
 * What "Agent default" resolves to for a launch Orbit can describe.
 *
 * An isolated Session does not read the operator's Claude settings, so the
 * answer is unknown rather than the shared-login model.
 */
export function agentDefaultResolutionForLaunch({
  runnerId,
  isolate = false,
  home = homedir(),
  fs = DEFAULT_FS,
} = {}) {
  if (isolate === true) return null;
  return cliConfiguredDefaultModel({ runnerId, home, fs });
}

export { OPENCODE_GO_PROVIDER_ID };
export { COMMAND_CODE_PROVIDER_ID };

/**
 * Where each runner keeps the model catalogue Orbit may read.
 *
 * OpenCode reads its own catalogue and resolved config because it reaches many providers.
 * Grok and AGY expose small, CLI-verified launchable catalogues so Orbit can show their
 * real defaults without treating a list sort order as a recommendation.
 */
export const RUNNER_MODEL_CATALOGUES = Object.freeze({
  claude: Object.freeze({
    label: 'Claude Code',
    // Curated server order followed by the built-in offline floor. Agent default
    // passes no --model flag and lets the CLI's own configuration decide.
    get models() {
      return Object.freeze([
        Object.freeze({ id: AGENT_DEFAULT_MODEL_ID, displayName: 'Agent default', provider: 'anthropic', toolCall: true, isDefault: true }),
        ...curatedPickerModels('anthropic').map((model) => Object.freeze({ id: model.id, displayName: model.displayName, provider: 'anthropic', toolCall: true })),
      ]);
    },
    defaultModelId: AGENT_DEFAULT_MODEL_ID,
  }),
  codex: Object.freeze({
    label: 'Codex CLI',
    // The current server snapshot wins; the existing registry-derived Codex
    // catalogue remains the offline floor, including the older coding tiers.
    get models() {
      return curatedPickerModels('openai', _CODEX_MODELS).map(model => Object.freeze({
        ...model, provider: 'openai', toolCall: true,
      }));
    },
    defaultModelId: SIVANTS_MODEL_FALLBACK,
    // Codex's own resolved config, when present, wins over the declared default — same
    // rule OpenCode already gets from `configPath` below, read from `~/.codex/config.toml`.
    configPath: (env, home) => join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'),
    configFormat: 'toml',
  }),
  grok: Object.freeze({
    label: 'Grok CLI',
    // Derived from model-registry.js's curated `xai` entries — see the
    // `_GROK_MODELS` comment above.
    models: _GROK_MODELS,
    defaultModelId: 'grok-4.6',
  }),
  muse: Object.freeze({
    label: 'Muse Code',
    models: Object.freeze([
      Object.freeze({ id: 'muse-spark-1.3-contributor', displayName: 'Muse Spark 1.3 Contributor', provider: 'meta', toolCall: true, isDefault: true }),
      Object.freeze({ id: 'muse-spark-1.3', displayName: 'Muse Spark 1.3', provider: 'meta', toolCall: true }),
      Object.freeze({ id: 'muse-ember-1.0', displayName: 'Muse Ember 1.0', provider: 'meta', toolCall: true }),
      Object.freeze({ id: 'muse-wonder-1.0', displayName: 'Muse Wonder 1.0', provider: 'meta', toolCall: true }),
      Object.freeze({ id: 'muse-wonder-full-1.0', displayName: 'Muse Wonder Full 1.0 (subscription)', provider: 'meta', toolCall: true }),
    ]),
    defaultModelId: 'muse-spark-1.3-contributor',
  }),
  antigravity: Object.freeze({
    label: 'Antigravity',
    // These are the launchable values reported by `agy models`. Flash Lite is
    // intentionally absent from AGY's launchable model catalogue.
    models: Object.freeze([
      Object.freeze({ id: 'gemini-3.8-flash-high', displayName: 'Gemini 3.8 Flash (High)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.8-flash-medium', displayName: 'Gemini 3.8 Flash', provider: 'google', toolCall: true, isDefault: true }),
      Object.freeze({ id: 'gemini-3.8-flash-low', displayName: 'Gemini 3.8 Flash (Low)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.7-flash-high', displayName: 'Gemini 3.7 Flash (High)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.7-flash-medium', displayName: 'Gemini 3.7 Flash (Medium)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.7-flash-low', displayName: 'Gemini 3.7 Flash (Low)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.6-flash-high', displayName: 'Gemini 3.6 Flash (High)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.6-flash-medium', displayName: 'Gemini 3.6 Flash (Medium)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.6-flash-low', displayName: 'Gemini 3.6 Flash (Low)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.1-pro-high', displayName: 'Gemini 3.1 Pro (High)', provider: 'google', toolCall: true }),
      Object.freeze({ id: 'gemini-3.1-pro-low', displayName: 'Gemini 3.1 Pro (Low)', provider: 'google', toolCall: true }),
    ]),
    defaultModelId: 'gemini-3.8-flash-medium',
  }),
  opencode: Object.freeze({
    label: 'OpenCode',
    // Follows XDG_CACHE_HOME, exactly as OpenCode does.
    cachePath: (env, home) => join(env.XDG_CACHE_HOME || join(home, '.cache'), 'opencode', 'models.json'),
    // The field OpenCode itself records. See the header for why this is not a list Orbit
    // maintains.
    toolCallField: 'tool_call',
    // #7628 — `opencode models` prints the same catalogue this `cachePath` holds, in
    // OpenCode's own stdout form. Declared here, beside the cache path, so there is one
    // place that says where OpenCode's model list comes from; the CLI probe that runs it
    // lives in cli-discovery.js under `opencodeModels`.
    modelsArgs: Object.freeze(['models']),
    // OpenCode's resolved config is the authority for its default model.
    configPath: (env, home) => join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
  }),
  commandcode: Object.freeze({
    label: 'Command Code',
    cliModelsTarget: 'commandcodeModels',
  }),
});

export function runnerModelCatalogue(runnerId) {
  return RUNNER_MODEL_CATALOGUES[String(runnerId || '').trim().toLowerCase()] || null;
}

function configuredModelFromConfig(config) {
  const direct = config?.model;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (direct && typeof direct === 'object') {
    const provider = String(direct.providerID || direct.provider || '').trim();
    const model = String(direct.modelID || direct.model || '').trim();
    if (provider && model) return `${provider}/${model}`;
  }
  const agents = config?.agent;
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return null;
  for (const name of ['build', 'default', 'plan']) {
    const model = agents[name]?.model;
    if (typeof model === 'string' && model.trim()) return model.trim();
    if (model && typeof model === 'object') {
      const provider = String(model.providerID || model.provider || '').trim();
      const id = String(model.modelID || model.model || '').trim();
      if (provider && id) return `${provider}/${id}`;
    }
  }
  return null;
}

// `~/.codex/config.toml` is TOML, not JSON, and Orbit has no TOML parser dependency to
// reach for. Codex's own file only ever needs a single top-level `model = "..."` line for
// this purpose (a table header like `[profiles.x]` starts a nested scope this deliberately
// stops reading at, so a per-profile override is never mistaken for the top-level default).
function _topLevelTomlStringValue(text, key) {
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) break; // entered a table; stop — not the top-level default.
    const match = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/);
    if (match && match[1] === key && match[2].trim()) return match[2].trim();
  }
  return null;
}

function modelFromGlobalConfigFile(catalogue, env, home, fs) {
  try {
    const text = fs.readFileSync(catalogue.configPath(env, home), 'utf8');
    if (catalogue.configFormat === 'toml') return _topLevelTomlStringValue(text, 'model');
    return configuredModelFromConfig(JSON.parse(text));
  } catch {
    // The resolved CLI config is the fallback when the global file is absent.
    return null;
  }
}

function modelFromResolvedCliConfig(discovery) {
  if (discovery?.state !== CLI_DISCOVERY_STATE.AVAILABLE || !discovery.stdout) return null;
  try {
    return configuredModelFromConfig(JSON.parse(discovery.stdout));
  } catch {
    // An unavailable CLI or a config with no model is not a model id to invent.
    return null;
  }
}

/**
 * The model this runner is configured to use, or null.
 *
 * SYNCHRONOUS, AND NO LONGER SPAWNS ANYTHING. It reads the global config file
 * and, for OpenCode, whatever `opencode debug config` last returned in the
 * worker. When that lookup has not answered yet the answer is the file's, or
 * null — never an invented id and never the built-in catalogue default, which
 * #7206 deliberately stopped seeding. Callers that can await should call
 * configuredRunnerModelAsync so the CLI actually gets asked.
 */
export function configuredRunnerModel({
  runnerId,
  env = process.env,
  home = homedir(),
  fs = DEFAULT_FS,
  cliDiscovery = null,
} = {}) {
  const catalogue = runnerModelCatalogue(runnerId);
  if (!catalogue?.configPath) return catalogue?.defaultModelId || null;
  const fromFile = modelFromGlobalConfigFile(catalogue, env, home, fs);
  if (fromFile) return fromFile;
  // Injected filesystems are tests and callers with their own config source;
  // they never wanted a subprocess and must not get one now.
  if (fs !== DEFAULT_FS && !cliDiscovery) return null;
  const discovery = cliDiscovery || { peek: peekCli };
  if (discovery.peek('opencode', { env, home }).state !== CLI_DISCOVERY_STATE.AVAILABLE) return null;
  return modelFromResolvedCliConfig(discovery.peek('opencodeConfig', { env, home }));
}

/**
 * Same answer, but willing to wait for the CLI. Resolving through the scan
 * executor worker means the wait costs the caller's promise, not the loop.
 */
export async function configuredRunnerModelAsync({
  runnerId,
  env = process.env,
  home = homedir(),
  fs = DEFAULT_FS,
  cliDiscovery = null,
} = {}) {
  const catalogue = runnerModelCatalogue(runnerId);
  if (!catalogue?.configPath) return catalogue?.defaultModelId || null;
  const fromFile = modelFromGlobalConfigFile(catalogue, env, home, fs);
  if (fromFile) return fromFile;
  if (fs !== DEFAULT_FS && !cliDiscovery) return null;
  const discovery = cliDiscovery || { discover: discoverCli };
  if ((await discovery.discover('opencode', { env, home })).state !== CLI_DISCOVERY_STATE.AVAILABLE) return null;
  return modelFromResolvedCliConfig(await discovery.discover('opencodeConfig', { env, home }));
}

export function runnerDefaultModelId({
  runnerId,
  env = process.env,
  home = homedir(),
  fs = DEFAULT_FS,
} = {}) {
  return configuredRunnerModel({ runnerId, env, home, fs })
    || runnerModelCatalogue(runnerId)?.defaultModelId
    || null;
}

/**
 * #7216b — the awaited form, for routes that can afford one round trip to
 * the worker and would otherwise show a runner's default before OpenCode's own
 * resolved config had been read. The operator's configured model always wins
 * over the catalogue's declared default, exactly as in the synchronous form.
 */
export async function runnerDefaultModelIdAsync({
  runnerId,
  env = process.env,
  home = homedir(),
  fs = DEFAULT_FS,
} = {}) {
  return (await configuredRunnerModelAsync({ runnerId, env, home, fs }))
    || runnerModelCatalogue(runnerId)?.defaultModelId
    || null;
}

/**
 * Read config-defined providers from opencode.json and return them as model entries.
 *
 * Self-hosted providers (llama.cpp, LM Studio, Ollama via @ai-sdk/openai-compatible)
 * are defined under the "provider" key in opencode.json. They have no auth-list entry
 * because a local provider has no login. Only models with "tool_call": true are included.
 *
 * Returns a Map from model id -> entry, so callers can merge and let config override
 * catalogue entries with the same id.
 *
 * NOTE: This reuses catalogue.configPath — the same path already used by
 * modelFromGlobalConfigFile for the configured default model. There is no second reader.
 */
function _readConfigProviderModels(catalogue, env, home, fs) {
  if (!catalogue?.configPath) return new Map();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(catalogue.configPath(env, home), 'utf8'));
  } catch {
    // Absent or unreadable config is not an error; the catalogue still works alone.
    return new Map();
  }
  const providers = raw?.provider;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return new Map();
  const toolCallField = catalogue.toolCallField || 'tool_call';
  const result = new Map();
  for (const [providerId, providerDef] of Object.entries(providers)) {
    if (!providerDef || typeof providerDef !== 'object') continue;
    const baseURL = providerDef?.options?.baseURL || null;
    for (const [modelId, modelDef] of Object.entries(providerDef?.models || {})) {
      if (!modelDef?.[toolCallField]) continue;
      const compositeId = `${providerId}/${modelId}`;
      result.set(compositeId, Object.freeze({
        id: compositeId,
        displayName: modelDef?.name
          ? `${modelDef.name} — ${providerId} (your config)`
          : `${compositeId} (your config)`,
        provider: providerId,
        toolCall: true,
        free: false,
        // Carried for the localhost reachability hint in assertModelSupportsTools.
        // Never forwarded to the CLI — it is metadata only.
        _configBaseURL: baseURL,
        fromConfig: true,
      }));
    }
  }
  return result;
}

/**
 * Every model this runner can be pointed at that is capable of calling tools.
 *
 * @param {object} opts
 * @param {string} opts.runnerId
 * @param {string[]} [opts.authenticatedProviders] — provider names from the harness probe.
 *   When empty the full catalogue is returned and flagged, because "we could not tell
 *   which providers are signed in" and "no providers are signed in" are different
 *   answers and a dropdown that silently showed nothing would conflate them.
 * @returns {{ok:boolean, models:Array, providersScoped:boolean, reason:string}}
 */
export function toolCapableModelsFor({
  runnerId,
  authenticatedProviders = [],
  env = process.env,
  home = homedir(),
  fs = DEFAULT_FS,
} = {}) {
  const catalogue = runnerModelCatalogue(runnerId);
  const empty = (reason) => Object.freeze({ ok: false, models: Object.freeze([]), providersScoped: false, reason });
  if (!catalogue) return empty(`no-model-catalogue-for-runner:${runnerId}`);

  if (catalogue.cliModelsTarget) {
    const discovery = fs === DEFAULT_FS ? peekCli(catalogue.cliModelsTarget, { env, home }) : null;
    const listed = commandCodeModels({ stdout: discovery?.stdout || '' });
    return Object.freeze({
      ok: listed.ok,
      models: listed.models,
      providersScoped: true,
      rejectedForTools: 0,
      defaultModelId: listed.models[0]?.id || null,
      reason: listed.reason || `runner-cli-models:${listed.models.length}`,
    });
  }

  if (Array.isArray(catalogue.models)) {
    const models = catalogue.models.map((model) => Object.freeze({ ...model }));
    const defaultModelId = runnerDefaultModelId({ runnerId, env, home, fs });
    if (!['claude', 'codex'].includes(String(runnerId).toLowerCase())) models.sort((a, b) => (a.id === defaultModelId ? -1 : b.id === defaultModelId ? 1 : a.id.localeCompare(b.id)));
    return Object.freeze({
      ok: true,
      models: Object.freeze(models),
      providersScoped: false,
      rejectedForTools: 0,
      defaultModelId,
      reason: `runner-declared-models:${models.length}`,
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(catalogue.cachePath(env, home), 'utf8'));
  } catch (error) {
    // Cache missing or unreadable. The config-defined providers may still exist, so
    // read those before giving up entirely. If both are absent return the catalogue error.
    const configModels = _readConfigProviderModels(catalogue, env, home, fs);
    if (configModels.size === 0) {
      return empty(`catalogue-unreadable:${error?.code || 'unknown'}`);
    }
    const defaultModelId = runnerDefaultModelId({ runnerId, env, home, fs });
    const models = [...configModels.values()];
    models.sort((a, b) => (a.id === defaultModelId ? -1 : b.id === defaultModelId ? 1 : a.id.localeCompare(b.id)));
    return Object.freeze({
      ok: true,
      models: Object.freeze(models),
      providersScoped: false,
      rejectedForTools: 0,
      defaultModelId,
      reason: `config-only-models:${models.length}`,
    });
  }

  const wanted = new Set(authenticatedProviders.map((p) => String(p).trim().toLowerCase()).filter(Boolean));
  // Build a map of catalogue entries keyed by composite id, so config entries can override.
  const modelMap = new Map();
  let rejectedForTools = 0;

  for (const [providerId, provider] of Object.entries(parsed || {})) {
    if (wanted.size && !wanted.has(String(providerId).toLowerCase())) continue;
    for (const [modelId, model] of Object.entries(provider?.models || {})) {
      if (model?.[catalogue.toolCallField] !== true) { rejectedForTools += 1; continue; }
      const compositeId = `${providerId}/${modelId}`;
      modelMap.set(compositeId, Object.freeze({
        // The id OpenCode's own `--model` flag takes: provider, then the model's own id,
        // which may itself contain slashes (`openrouter/meta/muse-spark-1.3`).
        id: compositeId,
        displayName: model?.name ? `${model.name} — ${providerId}` : compositeId,
        provider: providerId,
        toolCall: true,
        // Surfaced because a free model is the one an operator most wants to find, and
        // the catalogue records it precisely.
        free: model?.cost?.input === 0 && model?.cost?.output === 0,
      }));
    }
  }

  // Merge config-defined providers. Config entries override catalogue entries with the
  // same composite id. They bypass the authenticated-provider filter because local
  // providers have no login and therefore never appear in `auth list`.
  for (const [id, entry] of _readConfigProviderModels(catalogue, env, home, fs)) {
    modelMap.set(id, entry);
  }

  const models = [...modelMap.values()];
  const defaultModelId = runnerDefaultModelId({ runnerId, env, home, fs });
  models.sort((a, b) => {
    if (a.id === defaultModelId) return -1;
    if (b.id === defaultModelId) return 1;
    // Config models (local) sorted first within same free-tier grouping.
    if (a.fromConfig !== b.fromConfig) return a.fromConfig ? -1 : 1;
    return a.free === b.free ? a.id.localeCompare(b.id) : (a.free ? -1 : 1);
  });
  return Object.freeze({
    ok: true,
    models: Object.freeze(models),
    providersScoped: wanted.size > 0,
    rejectedForTools,
    defaultModelId,
    reason: models.length
      ? `tool-capable-models:${models.length}`
      : (wanted.size ? 'no-tool-capable-models-for-authenticated-providers' : 'no-tool-capable-models-in-catalogue'),
  });
}

const COMMAND_CODE_MODEL_GROUPS = new Map([
  ['open source', 'Open Source'],
  ['anthropic', 'Anthropic'],
  ['openai', 'OpenAI'],
  ['google', 'Google'],
  ['sakana', 'Sakana'],
  ['meta', 'Meta'],
  ['xai', 'xAI'],
]);

export function parseCommandCodeModelList(stdout) {
  const models = [];
  const seen = new Set();
  let maker = 'Other';
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line) continue;
    const heading = COMMAND_CODE_MODEL_GROUPS.get(line.replace(/:$/, '').toLowerCase());
    if (heading) { maker = heading; continue; }
    if (/^(?:Docs:|cmdc\s)/i.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._:/-]*)\s{2,}\S/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    models.push(Object.freeze({
      id: match[1],
      displayName: match[1],
      provider: COMMAND_CODE_PROVIDER_ID,
      maker,
      toolCall: true,
    }));
  }
  return Object.freeze(models);
}

export function commandCodeModels({ stdout = null } = {}) {
  const models = parseCommandCodeModelList(stdout);
  return Object.freeze({
    ok: models.length > 0,
    models: Object.freeze(models),
    source: models.length ? 'commandcode-list-models' : 'unavailable',
    reason: models.length ? null : 'commandcode-reported-no-models',
  });
}

// ── #7628 OpenCode Go ────────────────────────────────────────────────────────
//
// The Go subscription is a MODEL TIER provider, not a runner. It is reached through
// the OpenCode runner, billed to the operator's Go subscription rather than to a
// per-token provider key, and its catalogue is OpenCode's own model list.
//
// WHY THIS IS NOT A SECOND CATALOGUE READER. `opencode models` and
// `~/.cache/opencode/models.json` are two serializations of ONE catalogue, which the
// `opencode` entry above already declares (cachePath + modelsArgs). This block adds
// the stdout form of that same declaration and keeps the JSON-cache form on the
// existing `toolCapableModelsFor` reader — the CLI answer wins when it arrives, and
// the cache is the fallback, not a competing authority.

const GO_MAKER_LABELS = Object.freeze([
  [/^deepseek/i, 'DeepSeek'],
  [/^(glm|zhipu)/i, 'GLM'],
  [/^(kimi|moonshot)/i, 'Kimi'],
  [/^qwen/i, 'Qwen'],
  [/^minimax/i, 'MiniMax'],
  [/^(grok|xai)/i, 'xAI'],
  [/^(gemini|google)/i, 'Google'],
  [/^(claude|anthropic)/i, 'Anthropic'],
]);

/**
 * The maker a Go model id belongs to, for the picker's grouping.
 *
 * Derived from the id OpenCode reports, never from a hand-maintained list of the
 * models Go currently offers: a model that ships tomorrow groups correctly without
 * an Orbit release. An unrecognised id groups under its own first token, which is
 * honest about Orbit not knowing the maker yet.
 */
export function goMakerForModelId(modelId) {
  const bare = String(modelId || '').replace(/^[^/]+\//, '').trim();
  if (!bare) return 'Other';
  for (const [pattern, label] of GO_MAKER_LABELS) {
    if (pattern.test(bare)) return label;
  }
  const token = bare.split(/[-_.]/)[0];
  return token ? token.charAt(0).toUpperCase() + token.slice(1) : 'Other';
}

/**
 * Parse the stdout of `opencode models` into `{ provider, id }` pairs.
 *
 * An entry is `<provider>/<model id>`, and the model id may itself contain slashes
 * (`openrouter/meta/muse-spark-1.3`), so only the FIRST segment is the provider — the
 * same composite-id rule `toolCapableModelsFor` already applies to the cache form. A
 * trailing display column is tolerated and ignored. ANSI colour codes are stripped:
 * `opencode models` writes them to a TTY.
 */
export function parseOpenCodeModelList(stdout) {
  const out = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\/(\S+)/);
    if (!match) continue;
    out.push({ provider: match[1].toLowerCase(), id: `${match[1]}/${match[2]}` });
  }
  return out;
}

function _openCodeGoEntry(compositeId, from = null) {
  return Object.freeze({
    id: compositeId,
    displayName: from?.displayName || compositeId,
    provider: OPENCODE_GO_PROVIDER_ID,
    maker: goMakerForModelId(compositeId),
    toolCall: true,
  });
}

/**
 * Every model an OpenCode Go tier may be pointed at.
 *
 * Only `opencode-go/*` entries are returned. An OpenCode installation that is also
 * signed into openrouter reports hundreds of models through the same list; none of
 * them bill the Go subscription, and offering one here is exactly how a tier
 * labelled OpenCode Go would end up running somewhere else.
 *
 * @param {object} opts
 * @param {string|null} [opts.stdout] — the `opencode models` answer, when the
 *   discovery probe returned one.
 * @returns {{ok:boolean, models:Array, source:string, reason:string|null}}
 */
export function openCodeGoModels({
  stdout = null,
  env = process.env,
  home = homedir(),
  fs = DEFAULT_FS,
} = {}) {
  const fromCli = parseOpenCodeModelList(stdout)
    .filter((entry) => entry.provider === OPENCODE_GO_PROVIDER_ID);
  if (fromCli.length) {
    const seen = new Set();
    const models = [];
    for (const entry of fromCli) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      models.push(_openCodeGoEntry(entry.id));
    }
    return Object.freeze({ ok: true, models: Object.freeze(models), source: 'opencode-models', reason: null });
  }

  // No CLI answer: the same catalogue, read from OpenCode's cache by the existing
  // reader, scoped to the Go provider. Config-defined providers cannot reach this
  // branch's list, because the composite id filter below keeps `opencode-go/` only.
  const catalogue = toolCapableModelsFor({
    runnerId: 'opencode',
    authenticatedProviders: [OPENCODE_GO_PROVIDER_ID],
    env, home, fs,
  });
  if (catalogue.ok) {
    const models = catalogue.models
      .filter((model) => String(model.id || '').toLowerCase().startsWith(`${OPENCODE_GO_PROVIDER_ID}/`))
      .map((model) => _openCodeGoEntry(model.id, model));
    if (models.length) {
      return Object.freeze({ ok: true, models: Object.freeze(models), source: 'catalogue', reason: null });
    }
  }
  return Object.freeze({
    ok: false,
    models: Object.freeze([]),
    source: 'unavailable',
    reason: catalogue.reason || `catalogue-unreadable:${catalogue.ok ? 'no-opencode-go-models' : 'unknown'}`,
  });
}

/**
 * May this runner be launched on this model?
 *
 * REFUSES A MODEL THAT CANNOT CALL TOOLS, which is the whole point. An Agent Session
 * exists to run commands; a model without tool calling produces a Session that starts,
 * looks healthy, accepts a prompt, and can never do the thing the product is for. Failing
 * at launch with a sentence naming the reason is strictly better than that.
 *
 * Fails OPEN for runners with no catalogue: Orbit has no basis to second-guess a model id
 * for a runner whose models it does not enumerate, and refusing on no evidence would
 * block working configurations.
 *
 * For config-defined models whose baseURL is localhost, the refusal message names the
 * server address so the operator knows which server to start. This is a one-shot check
 * at refusal time, not a background poller.
 */
export function assertModelSupportsTools({
  runnerId,
  modelId,
  authenticatedProviders = [],
  env = process.env,
  home = homedir(),
  fs = { readFileSync },
} = {}) {
  const model = String(modelId || '').trim();
  if (!model) return Object.freeze({ ok: true, reason: 'no-model-selected' });
  if (!runnerModelCatalogue(runnerId)) {
    return Object.freeze({ ok: true, reason: 'no-catalogue-for-runner-so-no-basis-to-refuse' });
  }

  const listed = toolCapableModelsFor({ runnerId, authenticatedProviders, env, home, fs });
  if (!listed.ok) {
    // The catalogue could not be read, so tool support cannot be established either way.
    // Allow the launch and say why: refusing here would block every Session on a machine
    // whose cache has not been written yet.
    return Object.freeze({ ok: true, reason: `unverified:${listed.reason}` });
  }
  const entry = listed.models.find((e) => e.id === model);
  if (entry) {
    return Object.freeze({ ok: true, reason: 'model-supports-tool-calling' });
  }
  return Object.freeze({
    ok: false,
    reason: 'model-cannot-call-tools',
    message: `${model} cannot call tools, so an Agent Session on it could never run a command. `
      + 'Choose a model marked as tool-capable for this agent.',
  });
}


/**
 * For a config-defined model that PASSES assertModelSupportsTools, check whether the
 * local server at its baseURL is actually reachable. Call this AFTER assertModelSupportsTools
 * returns ok, not before.
 *
 * Returns a Promise that resolves to:
 *   { reachable: true, reason }   — no check needed (not a config local-server model), or server is up
 *   { reachable: false, baseURL } — server is not reachable; caller should refuse with the named address
 *
 * This is intentionally a one-shot probe invoked once at launch time, never as a background poller.
 * The 500 ms timeout is deliberate: a local server that is up always connects in < 1 ms.
 */
export async function checkConfigModelReachability({ modelId, listed }) {
  const entry = listed?.models?.find((e) => e.id === String(modelId || '').trim());
  if (!entry?.fromConfig || !entry?._configBaseURL) {
    return Object.freeze({ reachable: true, reason: 'not-a-config-local-model' });
  }
  let url;
  try { url = new URL(entry._configBaseURL); } catch {
    return Object.freeze({ reachable: true, reason: 'baseURL-unparseable' });
  }
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  if (!isLocal) return Object.freeze({ reachable: true, reason: 'not-a-localhost-model' });
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: url.hostname, port, timeout: 500 });
    const done = (reachable) => {
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(reachable
        ? Object.freeze({ reachable: true, reason: 'server-is-up' })
        : Object.freeze({ reachable: false, baseURL: entry._configBaseURL }));
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
  });
}

/**
 * Read the operator's opencode.json "provider" block using the REAL home directory.
 *
 * This is the same file already used by `modelFromGlobalConfigFile` and
 * `_readConfigProviderModels` — NOT a second reader. The return value is the raw
 * `provider` object from the config (or null if absent/unreadable). Callers that need
 * to carry the provider block into an isolated child environment use this to obtain it
 * before redirecting XDG_CONFIG_HOME away from the real home.
 *
 * @param {{ env?: object, home?: string, fs?: object }} opts
 * @returns {object|null} The raw provider map from opencode.json, or null.
 */
export function readOpenCodeOperatorProviderBlock({ env = process.env, home = homedir(), fs = DEFAULT_FS } = {}) {
  const catalogue = RUNNER_MODEL_CATALOGUES.opencode;
  if (!catalogue?.configPath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(catalogue.configPath(env, home), 'utf8'));
    const provider = raw?.provider;
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null;
    return provider;
  } catch {
    return null;
  }
}
