import { getCuratedModels, resolveValidatedTierModel } from './config.js';
import { inspectPromptRoutingTags } from './model-routing-truth.js';
import { operatorModelColumn } from './model-column-authority.js';
import { clampModelEffort, isUltracodeCapable, modelEffortOptions, MODEL_REGISTRY, MODEL_REGISTRY_VIEWS } from './model-registry.js';

// Capture the live catalog outside the pure resolver, including for worker
// transport, so a plan depends only on its row/config/execution inputs.
export function promptRoutingConfig(config) {
  return { ...config, curatedModels: config.curatedModels || getCuratedModels(),
    routingEnvironment: config.routingEnvironment || { deepseekRunner: process.env.ORBIT_DEEPSEEK_RUNNER || null } };
}

export function routingMetadata(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
}

const MODEL_BOUND_PROVIDERS = new Set(['anthropic', 'openai', 'google', 'deepseek', 'minimax', 'xai', 'meta']);
export function promptModelProvider(model, config = {}) {
  const id = String(model || '').toLowerCase();
  for (const [provider, models] of Object.entries(config.curatedModels || {})) {
    if (Array.isArray(models) && models.some(value => String(value).toLowerCase() === id)) return provider === 'antigravity' ? 'google' : provider;
  }
  for (const provider of MODEL_BOUND_PROVIDERS) {
    if ((MODEL_REGISTRY[provider] || []).some(row => [row.id, ...row.aliases].some(alias => alias.toLowerCase() === id))) return provider;
  }
  if (/^(claude-|anthropic\/)/.test(id)) return 'anthropic';
  if (/^(gpt-|o3$|o4|openai\/)/.test(id)) return 'openai';
  if (/^(gemini|google\/)/.test(id)) return 'google';
  if (/^deepseek/.test(id)) return 'deepseek';
  if (/^(grok-|xai\/)/.test(id)) return 'xai';
  if (/^(muse-|meta\/)/.test(id)) return 'meta';
  if (/^minimax/.test(id)) return 'minimax';
  return null;
}

export function effectivePromptTiers(row, config) {
  const settings = config.projects?.[row.project]?.settings || {};
  const tiers = { ...(config.modelTiers || {}) };
  if (settings.complexityTierOverride) {
    for (const key of ['low', 'medium']) {
      if (settings[`tierModel_${key}`]) tiers[key] = { ...tiers[key], model: settings[`tierModel_${key}`] };
    }
  }
  return tiers;
}

function automaticHarness(provider, settings, config, authMode) {
  const globalSettings = config.settings || {};
  if (provider === 'opencode-go') return 'opencode';
  if (provider === 'commandcode') return 'commandcode';
  const configured = String(settings.providerHarnesses?.[provider] || globalSettings.providerHarnesses?.[provider] || '').trim().toLowerCase();
  if (configured === 'api-executor') return provider;
  if (configured === 'opencode') return configured;
  if (configured === 'codewhale' && provider === 'deepseek') return configured;
  if (provider === 'google') return authMode === 'apikey' ? 'gemini-api' : 'antigravity';
  if (provider === 'deepseek') {
    const configuredRunner = String(config.routingEnvironment?.deepseekRunner || settings.deepseekCliRunner || globalSettings.deepseekCliRunner || config.deepseekCliRunner || '').trim().toLowerCase();
    return ['api-executor', 'deepseek', 'api'].includes(configuredRunner) ? 'deepseek' : 'codewhale';
  }
  return ({ anthropic: 'claude', openai: 'codex', xai: 'grok', meta: 'muse' })[provider] || provider;
}

// Pure routing authority. Actual harness availability/version checks remain at
// invocation; remaps/fallbacks call this again with the final execution identity.
export function resolvePromptRoutingPlan(row = {}, config = {}, execution = {}) {
  const metadata = routingMetadata(row.metadata);
  const tags = inspectPromptRoutingTags(row.content);
  const coordinator = String(row.content || '').split(/\r?\n/).slice(0, 10).some(line => /^coordinator\s*:\s*true\s*$/i.test(line.trim()));
  const tierKey = coordinator ? 'high' : tags.complexity;
  const tiers = effectivePromptTiers(row, config);
  const tier = tiers[tierKey] || {};
  const recovery = metadata.runnerConnectionRecovery?.state === 'resuming' ? metadata.runnerConnectionRecovery.routing : null;
  const columnModel = recovery?.model || operatorModelColumn(row);
  const explicitModel = columnModel || tags.model;
  const missingRequiredTier = !explicitModel && ['high', 'ludicrous'].includes(tierKey) && !(tier.custom || tier.model);
  const validation = missingRequiredTier
    ? { allowed: false, model: null, warning: `No ${tierKey} tier configured — open Settings → Model Tiers and set a model.` }
    : !explicitModel && tierKey ? resolveValidatedTierModel(config, tierKey, tier, config.curatedModels || MODEL_REGISTRY_VIEWS.curatedModels) : null;
  const model = execution.model ?? recovery?.model ?? explicitModel ?? validation?.model ?? tier.custom ?? tier.model ?? null;
  let provider = recovery?.provider || (tags.model && !columnModel ? promptModelProvider(model, config) : validation?.provider || tier.provider) || promptModelProvider(model, config) || 'anthropic';
  const derived = promptModelProvider(model, config);
  if (derived && (!provider || MODEL_BOUND_PROVIDERS.has(provider))) provider = derived;
  provider = execution.provider || provider;
  const settings = config.projects?.[row.project]?.settings || {};
  const authMode = tags.model ? (provider === 'google' ? 'apikey' : null) : tier.authMode || 'subscription';
  const requestedHarness = String(recovery?.runner || tier.harness || 'automatic').trim().toLowerCase();
  const harness = execution.harness || (['opencode-go', 'commandcode'].includes(provider)
    ? automaticHarness(provider, settings, config, authMode)
    : requestedHarness !== 'automatic' ? requestedHarness : automaticHarness(provider, settings, config, authMode));
  const override = metadata.effortOverride || null;
  const tierEffort = tier.effort || null;
  const tierUltracode = tier.ultracode === true;
  const warnings = [];
  const options = modelEffortOptions(provider, model).filter(level => level !== 'ultra' || harness === 'codex');
  const familyOptions = new Set([
    ...modelEffortOptions(provider, model),
    ...(MODEL_REGISTRY[provider] || []).flatMap(entry => entry.supportedEfforts || []),
  ]);
  let effortSource = override?.effort != null ? 'override' : 'tier';
  let requestedEffort = effortSource === 'override' ? override.effort : tierEffort;
  if (effortSource === 'override' && requestedEffort !== 'default' && !familyOptions.has(requestedEffort)) {
    const label = String(requestedEffort).replace(/^./, c => c.toUpperCase());
    warnings.push(`${label} is unavailable on ${provider}; using tier effort ${tierEffort || 'default'}.`);
    effortSource = 'tier';
    requestedEffort = tierEffort;
  }
  const nonCodexUltra = requestedEffort === 'ultra' && harness !== 'codex';
  const effort = clampModelEffort(nonCodexUltra ? 'max' : requestedEffort, { provider, model });
  if (nonCodexUltra) warnings.push(`Ultra is available only on Codex launches; using ${effort.applied || 'default'} on ${harness}.`);
  else if (effort.clampReason) warnings.push(effort.clampReason);
  let ultracodeSource = override?.ultracode != null ? 'override' : 'tier';
  let requestedUltracode = ultracodeSource === 'override' ? override.ultracode : tierUltracode;
  if (ultracodeSource === 'override' && requestedUltracode && provider !== 'anthropic') {
    warnings.push(`Ultracode is unavailable on ${provider}; using tier ultracode ${tierUltracode ? 'on' : 'off'}.`);
    ultracodeSource = 'tier';
    requestedUltracode = tierUltracode;
  }
  const ultracodeCapable = harness === 'claude' && isUltracodeCapable(provider, model);
  const appliedUltracode = requestedUltracode === true && ultracodeCapable;
  if (requestedUltracode && !appliedUltracode) warnings.push('Ultracode skipped: requires the Claude Code harness and an Anthropic model supporting xhigh.');
  const stale = warnings.length > 0;
  const capitalize = value => String(value || 'default').replace(/^./, c => c.toUpperCase());
  const label = effortSource === 'override' ? capitalize(effort.applied) : `Tier (${capitalize(effort.applied)})`;
  const tierAppliedEffort = clampModelEffort(tierEffort === 'ultra' && harness !== 'codex' ? 'max' : tierEffort, { provider, model }).applied;
  const tierLabel = `Tier (${capitalize(tierAppliedEffort)})`;
  return { tierKey, provider, harness, requestedHarness, harnessFallback: recovery ? null : String(tier.harnessFallback || '').trim().toLowerCase() || null,
    model, tierEffort, tierUltracode, override, options, appliedEffort: effort.applied, appliedUltracode,
    requestedEffort, requestedUltracode, effortSource, ultracodeSource, ultracodeCapable, stale, warnings,
    label, tierLabel, staleLabel: stale ? warnings.join(' ') : null, validation, allowed: validation?.allowed !== false,
    unvalidatedTierModel: tier.custom || tier.model || null,
    modelColumnOverride: columnModel, modelOverride: Boolean(explicitModel), rawModelTag: tags.model,
    modelSource: columnModel ? 'structured body' : tags.model ? 'content tag' : tierKey ? 'tier config' : 'default',
    host: tags.model ? null : tier.host || null, customBaseUrl: tags.model ? null : tier.customBaseUrl || null, authMode };
}

const EFFORT_VALUES = new Set(['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export function mergePromptEffortOverride(row, config, patch, { actor = 'operator', setAt = new Date().toISOString() } = {}) {
  config = promptRoutingConfig(config);
  const metadata = routingMetadata(row.metadata);
  if (patch.reset === true) return { ok: true, override: null, plan: resolvePromptRoutingPlan({ ...row, metadata: { ...metadata, effortOverride: null } }, config) };
  const plan = resolvePromptRoutingPlan(row, config);
  if (!Object.hasOwn(patch, 'effort') && !Object.hasOwn(patch, 'ultracode')) return { ok: false, error: 'effort or ultracode is required.' };
  const override = { ...(metadata.effortOverride || {}), setBy: actor, setAt };
  if (Object.hasOwn(patch, 'effort')) {
    const effort = patch.effort;
    if (effort != null && (!EFFORT_VALUES.has(effort) || (effort !== 'default' && !plan.options.includes(effort)))) return { ok: false, error: `Effort ${effort} is unavailable on ${plan.model || plan.provider}.`, plan };
    override.effort = effort;
  }
  if (Object.hasOwn(patch, 'ultracode')) {
    if (patch.ultracode != null && (typeof patch.ultracode !== 'boolean' || (patch.ultracode && !plan.ultracodeCapable))) return { ok: false, error: 'Ultracode requires a capable Claude Code run.', plan };
    override.ultracode = patch.ultracode;
  }
  return { ok: true, override, plan: resolvePromptRoutingPlan({ ...row, metadata: { ...metadata, effortOverride: override } }, config) };
}
