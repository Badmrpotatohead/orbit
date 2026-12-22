// What the New chat sheet REMEMBERS, and the difference between remembering and choosing.
//
// RECORDED DECISION, 2026-09-03, Chris Rupp: the sheet must not make him pick the
// folder every time — he works in the same folder for long stretches. It is
// implemented as REMEMBERING, not choosing, because the honesty rule the surface
// rests on ("Orbit never picks this for you", UI-spec v2 §6 rule 3) has to survive:
//
//   - Orbit only ever repeats a folder the user THEMSELVES started a Session from.
//     It never guesses one, never scans for one, never offers a "likely" project.
//   - The pre-filled state SAYS it is remembered, in its own helper line, so the
//     user can see the difference between their own past choice and a suggestion.
//   - With nothing remembered the field is empty and the original line stands.
//
// The record is written at LAUNCH, not at pick: "the last folder he started a
// Session from" is a fact about a Session that ran, not about a dialog he opened
// and cancelled.
//
// Stored in the same place as the recording switch (`config.agentSessions`), so
// there is one settings store for this surface rather than two.

import { loadConfig, mutateConfig } from '../config.js';

function readLastUsed(config) {
  const value = config?.agentSessions?.lastUsed;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function nonEmptyString(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

/**
 * What the sheet should open with. Every field may be null, and null means "nothing
 * is remembered" — never "pick something sensible".
 *
 * @returns {{ workspaceRoot: (string|null), agentId: (string|null), models: Record<string,string> }}
 */
export function lastUsedPreferences({ config = loadConfig() } = {}) {
  const stored = readLastUsed(config);
  const models = stored.models && typeof stored.models === 'object' && !Array.isArray(stored.models)
    ? stored.models
    : {};
  const cleanModels = {};
  for (const [agentId, modelId] of Object.entries(models)) {
    const agent = nonEmptyString(agentId);
    const model = nonEmptyString(modelId);
    if (agent && model) cleanModels[agent] = model;
  }
  const channelModes = stored.channelModes && typeof stored.channelModes === 'object' && !Array.isArray(stored.channelModes)
    ? stored.channelModes
    : {};
  const cleanChannelModes = {};
  for (const [agentId, mode] of Object.entries(channelModes)) {
    const agent = nonEmptyString(agentId);
    // The closed set, enforced on READ as well as on write. A stored value from a newer
    // build, or a hand-edited config, must not become a surface the sheet then offers.
    const value = mode === 'structured' || mode === 'pty' ? mode : null;
    if (agent && value) cleanChannelModes[agent] = value;
  }
  return {
    workspaceRoot: nonEmptyString(stored.workspaceRoot),
    agentId: nonEmptyString(stored.agentId),
    models: cleanModels,
    channelModes: cleanChannelModes,
  };
}

function mutateLastUsed(apply) {
  const { config } = mutateConfig((next) => {
    if (!next.agentSessions || typeof next.agentSessions !== 'object' || Array.isArray(next.agentSessions)) {
      next.agentSessions = {};
    }
    if (!next.agentSessions.lastUsed || typeof next.agentSessions.lastUsed !== 'object' || Array.isArray(next.agentSessions.lastUsed)) {
      next.agentSessions.lastUsed = {};
    }
    apply(next.agentSessions.lastUsed);
  });
  return lastUsedPreferences({ config });
}

/** Remember the folder a Session actually started in. */
export function recordLastUsedWorkspace(workspaceRoot) {
  const value = nonEmptyString(workspaceRoot);
  if (!value) return { ok: false, reason: 'workspace-root-required' };
  return { ok: true, ...mutateLastUsed((lastUsed) => { lastUsed.workspaceRoot = value; }) };
}

/** Remember which coding agent a Session actually started with. */
export function recordLastUsedAgent(agentId) {
  const value = nonEmptyString(agentId);
  if (!value) return { ok: false, reason: 'agent-identity-required' };
  return { ok: true, ...mutateLastUsed((lastUsed) => { lastUsed.agentId = value; }) };
}

/**
 * Remember the model a Session actually started with, PER AGENT. A model chosen for
 * one vendor is not a default for another, so this is keyed rather than global.
 */
export function recordLastUsedModel(agentId, modelId) {
  const agent = nonEmptyString(agentId);
  const model = nonEmptyString(modelId);
  if (!agent) return { ok: false, reason: 'agent-identity-required' };
  if (!model) return { ok: false, reason: 'model-identity-required' };
  return {
    ok: true,
    ...mutateLastUsed((lastUsed) => {
      if (!lastUsed.models || typeof lastUsed.models !== 'object' || Array.isArray(lastUsed.models)) {
        lastUsed.models = {};
      }
      lastUsed.models[agent] = model;
    }),
  };
}

/**
 * Remember which SURFACE a Session actually started on, PER AGENT.
 *
 * #7641. Codex gained a second surface — `codex app-server`, offered as "Conversation"
 * beside the terminal — and the terminal stays its default until the operator chooses
 * otherwise. That choice has to survive the dialog closing, or "the default is the
 * terminal" turns into "you re-pick the conversation every single time".
 *
 * Per agent, not global, for the same reason the model record is: choosing a
 * conversation for Claude Code is not a statement about Codex. Written at LAUNCH like
 * the rest of this module — a dialog opened and cancelled is not a choice.
 */
export function recordLastUsedChannelMode(agentId, channelMode) {
  const agent = nonEmptyString(agentId);
  const mode = channelMode === 'structured' || channelMode === 'pty' ? channelMode : null;
  if (!agent) return { ok: false, reason: 'agent-identity-required' };
  if (!mode) return { ok: false, reason: 'channel-mode-unknown' };
  return {
    ok: true,
    ...mutateLastUsed((lastUsed) => {
      if (!lastUsed.channelModes || typeof lastUsed.channelModes !== 'object' || Array.isArray(lastUsed.channelModes)) {
        lastUsed.channelModes = {};
      }
      lastUsed.channelModes[agent] = mode;
    }),
  };
}

/**
 * The model the sheet should preselect for an agent, and WHY.
 *
 * The order is the whole point, and the last rung is deliberately missing:
 *
 *   1. `last-used`     — what this user last started with for THIS agent.
 *   2. `catalogue-default` — the model Orbit's own catalogue marks as the default
 *                        for that vendor (`isDefault`, or the vendor's declared
 *                        default id).
 *   3. nothing.        — There is deliberately NO "first entry" fallback. The
 *                        operator's screenshot showed `claude-haiku-4-5`
 *                        preselected, which is the ALPHABETICAL first of the
 *                        Anthropic list and the weakest model in it — a sort order
 *                        presented as a recommendation. Where Orbit does not know a
 *                        default it says so and asks, rather than dressing an
 *                        accident of ordering as a choice.
 *
 * @param {object} options
 * @param {string} options.agentId
 * @param {Array<{id:string, provider?:string, isDefault?:boolean}>} options.models  already narrowed to this agent
 * @param {string} [options.vendorDefaultId]  the vendor's declared default, if Orbit has one
 * @param {Record<string,string>} [options.lastUsedModels]
 * @returns {{ modelId: (string|null), source: ('last-used'|'catalogue-default'|'none') }}
 */
export function resolvePreselectedModel({
  agentId, models = [], vendorDefaultId = null, lastUsedModels = {},
} = {}) {
  const list = Array.isArray(models) ? models : [];
  const remembered = nonEmptyString(lastUsedModels?.[nonEmptyString(agentId) || '']);
  if (remembered && list.some((model) => model && model.id === remembered)) {
    return { modelId: remembered, source: 'last-used' };
  }
  const flagged = list.find((model) => model && model.isDefault === true);
  if (flagged) return { modelId: flagged.id, source: 'catalogue-default' };
  const declared = nonEmptyString(vendorDefaultId);
  if (declared && list.some((model) => model && model.id === declared)) {
    return { modelId: declared, source: 'catalogue-default' };
  }
  return { modelId: null, source: 'none' };
}
