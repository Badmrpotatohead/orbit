// Agent review settings (#8479). Every value lives with the other tier settings
// in config.modelTiers:
//   modelTiers.<work tier>.agentReview  boolean, the default for new prompts of that tier
//   modelTiers.agentReview              the reviewer: provider/model/harness like any tier card,
//                                       plus `instructions` and `projectInstructions[slug]`
// The reviewer is never the prompt's own tier and never falls back to a model the
// user did not pick: with no reviewer model, nothing is reviewed and the toggles
// say why.

export const AGENT_REVIEW_TIER_KEY = 'agentReview';
export const AGENT_REVIEW_WORK_TIERS = Object.freeze(['local', 'low', 'medium', 'high', 'ludicrous']);
export const AGENT_REVIEW_SHIPPED_DEFAULTS = Object.freeze({ local: false, low: false, medium: false, high: true, ludicrous: true });
export const AGENT_REVIEW_INSTRUCTIONS_MAX_BYTES = 16384;
export const AGENT_REVIEW_NO_REVIEWER_REASON = 'No reviewer model is set. Choose one in Settings → Model Tiers → Agent Review.';
// Orbit Swarm Phase 1: the toggle source of a "review with another provider" review.
export const CROSS_PROVIDER_REVIEW_TOGGLE_SOURCE = 'cross-provider';

export const DEFAULT_AGENT_REVIEW_INSTRUCTIONS = `Review the work above against its original prompt. You are checking whether it does what was asked, not redesigning it.

1. FAILURE CONDITIONS first. For every failure condition in the original prompt, check the code at the commits listed above and say "met" or "not met", with the evidence (file:line, test output, or command output). One you could not check is a finding, not a pass.
2. "Do these first" items. These are the ones most often skipped. Confirm each was actually done in the diff, not only described in the report.
3. Tests. Read the QA results and the test counts in the completion report; don't re-run the suite. Re-run a test only to check a specific claim you doubt. A test that was weakened, skipped or deleted to make it pass is a finding. Do not run npm install, npm ci or npm start, and do not stop or restart Orbit.
4. Report claims. Check each claim in the completion report against the diff and the test output. A claim with no evidence behind it is a finding.
5. Regressions. For each changed function, look at its callers. Name anything that now behaves differently and wasn't asked for. Run a test only where the QA run didn't cover that caller.
6. Scope. Report only what is wrong, missing or unverified against the original prompt. No style nits, no extra features, no refactors beyond the prompt. If something outside the scope looks broken, mention it in one line under "Outside this card", not as a finding.

Each finding: what is wrong, where (file:line), the evidence, and what the fix must achieve. Plain English, shortest first.

Use green only when every failure condition was checked and met and the QA results show the named tests passing.`;

const json = value => {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '{}')) || {}; } catch { return {}; }
};

export function normalizeReviewTier(value) {
  const tier = String(value || '').trim().toLowerCase();
  return AGENT_REVIEW_WORK_TIERS.includes(tier) ? tier : null;
}

/** The reviewer the user set, or { configured: false } — never a substitute. */
export function reviewerConfig(config) {
  const tier = config?.modelTiers?.[AGENT_REVIEW_TIER_KEY];
  const provider = String(tier?.provider || '').trim().toLowerCase();
  const model = String(tier?.custom || tier?.model || '').trim();
  if (!tier || !provider || !model) return { configured: false, reason: AGENT_REVIEW_NO_REVIEWER_REASON };
  return {
    configured: true, provider, model,
    effort: tier.effort && tier.effort !== 'default' ? String(tier.effort) : null,
    authMode: tier.authMode || 'subscription',
    harness: tier.harness || 'automatic',
    harnessFallback: tier.harnessFallback || null,
    label: `${provider}/${model}`,
  };
}

/** The tier's switch: the stored value, or the shipped default when never set. */
export function tierAgentReviewDefault(config, tier) {
  const key = normalizeReviewTier(tier);
  if (!key) return false;
  const stored = config?.modelTiers?.[key]?.agentReview;
  return typeof stored === 'boolean' ? stored : AGENT_REVIEW_SHIPPED_DEFAULTS[key];
}

export function tierAgentReviewDefaults(config) {
  return Object.fromEntries(AGENT_REVIEW_WORK_TIERS.map(tier => [tier, tierAgentReviewDefault(config, tier)]));
}

export function rowTier(row) {
  const metadata = json(row?.metadata);
  return normalizeReviewTier(row?.complexity || row?.complexity_level || metadata.complexity
    || /^complexity:\s*(\w+)/mi.exec(String(row?.content || '').split('\n').slice(0, 10).join('\n'))?.[1]) || 'medium';
}

/**
 * The toggle for one row, read when the prompt finishes. An explicit per-prompt
 * value wins in both directions; otherwise the tier's switch decides.
 */
export function resolveAgentReviewToggle(row, config) {
  const metadata = json(row?.metadata);
  const tier = rowTier(row);
  if (metadata.crossProviderReview === true && crossProviderReviewEnabled(config) && metadata.agentReview !== false) {
    const reviewer = crossProviderReviewerFor(row, config);
    return {
      tier, explicit: true, requested: true, source: CROSS_PROVIDER_REVIEW_TOGGLE_SOURCE, crossProvider: true,
      reviewerConfigured: reviewer.configured, disabledReason: reviewer.configured ? null : reviewer.reason,
    };
  }
  const explicit = typeof metadata.agentReview === 'boolean' ? metadata.agentReview : null;
  const reviewer = reviewerConfig(config);
  return {
    tier,
    explicit,
    requested: explicit ?? tierAgentReviewDefault(config, tier),
    source: explicit == null ? 'tier' : 'prompt',
    reviewerConfigured: reviewer.configured,
    disabledReason: reviewer.configured ? null : AGENT_REVIEW_NO_REVIEWER_REASON,
  };
}

/** `agent_review` / `agentReview` from a queue request: true, false, or undefined (tier default). */
export function agentReviewRequestValue(body = {}) {
  const cross = crossProviderReviewRequestValue(body);
  if (!cross.ok) return cross;
  for (const key of ['agentReview', 'agent_review']) {
    if (!Object.hasOwn(body || {}, key) || body[key] == null) continue;
    if (typeof body[key] !== 'boolean') return { ok: false, error: `${key} must be true or false.` };
    return { ok: true, value: body[key] };
  }
  return { ok: true, value: undefined };
}

export function agentReviewMetadataPatch(body = {}) {
  const request = agentReviewRequestValue(body);
  const cross = crossProviderReviewRequestValue(body);
  return {
    ...(request.ok && typeof request.value === 'boolean' ? { agentReview: request.value } : {}),
    ...(cross.ok && typeof cross.value === 'boolean' ? { crossProviderReview: cross.value } : {}),
  };
}

// ── Orbit Swarm Phase 1: "review with another provider" ─────────────────────
//
// A queue run may ask for its finished work to be reviewed by a provider other
// than the one that did it. It rides the agent review above (same read-only
// checkout, same card record); only the reviewer choice differs. Gated by
// settings.swarmCrossProviderReview.
export const CROSS_PROVIDER_REVIEW_TIER_ORDER = Object.freeze(['high', 'ludicrous', 'medium', 'low', 'local']);
// Only providers whose CLI has a read-only review mode Orbit can enforce.
const READ_ONLY_REVIEW_PROVIDERS = new Set(['anthropic', 'openai']);
const PROVIDER_ALIASES = Object.freeze({ claude: 'anthropic', 'claude-code': 'anthropic', codex: 'openai', gemini: 'google', antigravity: 'google', grok: 'xai' });

export function crossProviderReviewRequestValue(body = {}) {
  for (const key of ['crossProviderReview', 'review_with_other_provider', 'reviewWithOtherProvider']) {
    if (!Object.hasOwn(body || {}, key) || body[key] == null) continue;
    if (typeof body[key] !== 'boolean') return { ok: false, error: `${key} must be true or false.` };
    return { ok: true, value: body[key] };
  }
  return { ok: true, value: undefined };
}

export function crossProviderReviewEnabled(config) {
  return config?.settings?.swarmCrossProviderReview === true;
}

export function canonicalProvider(value) {
  const id = String(value || '').trim().toLowerCase();
  if (!id) return null;
  return PROVIDER_ALIASES[id] || id;
}

/** Provider implied by a model id, or null when the name does not say. */
export function providerForModelName(model) {
  const id = String(model || '').trim().toLowerCase().replace(/^[a-z0-9-]+\//, '');
  if (!id) return null;
  if (/^claude|^(opus|sonnet|haiku|fable)\b/.test(id)) return 'anthropic';
  if (/^(gpt|o\d|codex|chatgpt)/.test(id)) return 'openai';
  if (/^gemini/.test(id)) return 'google';
  if (/^grok/.test(id)) return 'xai';
  if (/^deepseek/.test(id)) return 'deepseek';
  return null;
}

/** The provider that did a queue row's work: recorded first, then inferred from its model. */
export function workerProviderForRow(row) {
  const metadata = json(row?.metadata);
  return canonicalProvider(metadata.resolvedProvider || metadata.provider)
    || providerForModelName(metadata.resolvedModel || row?.model);
}

function reviewerFromCard(card, source) {
  const provider = canonicalProvider(card?.provider);
  const model = String(card?.custom || card?.model || '').trim();
  if (!provider || !model) return null;
  return {
    configured: true, provider, model, source,
    effort: card.effort && card.effort !== 'default' ? String(card.effort) : null,
    authMode: card.authMode || 'subscription',
    harness: card.harness || 'automatic',
    harnessFallback: card.harnessFallback || null,
    label: `${provider}/${model}`,
  };
}

/**
 * A reviewer from a different provider than the row's worker, or
 * { configured: false, reason }. Order: the Agent Review reviewer, then
 * settings.swarmReviewers, then the work tiers. Never the worker's own provider.
 */
export function crossProviderReviewerFor(row, config) {
  const worker = workerProviderForRow(row);
  if (!worker) {
    return { configured: false, worker: null, reason: 'Orbit could not tell which provider did this work, so it cannot pick a different one to review it.' };
  }
  const candidates = [
    reviewerFromCard(config?.modelTiers?.[AGENT_REVIEW_TIER_KEY], 'agent-review'),
    ...(Array.isArray(config?.settings?.swarmReviewers) ? config.settings.swarmReviewers : []).map((card) => reviewerFromCard(card, 'swarm-reviewers')),
    ...CROSS_PROVIDER_REVIEW_TIER_ORDER.map((tier) => reviewerFromCard(config?.modelTiers?.[tier], `tier:${tier}`)),
  ].filter(Boolean);
  const pick = candidates.find((candidate) => candidate.provider !== worker && READ_ONLY_REVIEW_PROVIDERS.has(candidate.provider));
  if (!pick) {
    return { configured: false, worker, reason: `No reviewer from a provider other than ${worker} is set. Add a Claude or Codex model to Agent Review, a model tier, or settings.swarmReviewers.` };
  }
  return { ...pick, worker };
}

export function reviewInstructionsFor(config, project) {
  const tier = config?.modelTiers?.[AGENT_REVIEW_TIER_KEY] || {};
  const override = typeof tier.projectInstructions?.[project] === 'string' ? tier.projectInstructions[project].trim() : '';
  if (override) return { text: override, source: 'project' };
  const global = typeof tier.instructions === 'string' ? tier.instructions.trim() : '';
  return { text: global || DEFAULT_AGENT_REVIEW_INSTRUCTIONS, source: global ? 'settings' : 'default' };
}

/** Validation for the extra fields the Model Tiers route accepts. Returns an error string or null. */
export function validateAgentReviewTierField(key, field, value) {
  if (field === 'agentReview') {
    if (!AGENT_REVIEW_WORK_TIERS.includes(key)) return `Agent review switch is not available on the "${key}" tier.`;
    return typeof value === 'boolean' ? null : `Model tier field "${key}.agentReview" must be a boolean.`;
  }
  if (field === 'instructions') {
    if (key !== AGENT_REVIEW_TIER_KEY) return `Review instructions belong on the "${AGENT_REVIEW_TIER_KEY}" tier.`;
    if (typeof value !== 'string') return 'Review instructions must be text.';
    return Buffer.byteLength(value, 'utf8') > AGENT_REVIEW_INSTRUCTIONS_MAX_BYTES ? `Review instructions must be at most ${AGENT_REVIEW_INSTRUCTIONS_MAX_BYTES} bytes.` : null;
  }
  if (field === 'projectInstructions') {
    if (key !== AGENT_REVIEW_TIER_KEY) return `Project review instructions belong on the "${AGENT_REVIEW_TIER_KEY}" tier.`;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Project review instructions must be an object of project slug to text.';
    for (const [slug, text] of Object.entries(value)) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(slug)) return `Invalid project slug "${slug}" in project review instructions.`;
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > AGENT_REVIEW_INSTRUCTIONS_MAX_BYTES) return `Project review instructions for "${slug}" must be text of at most ${AGENT_REVIEW_INSTRUCTIONS_MAX_BYTES} bytes.`;
    }
    return null;
  }
  return undefined;
}
