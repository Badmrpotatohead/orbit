import {
  COST_RATES,
  DEFAULT_MODEL_TIERS,
  getCoordinatorCostEstimateConfig,
} from './config.js';

const MILLION = 1000000;

function normalizeComplexity(value) {
  const v = String(value || '').trim().toLowerCase();
  // #7615 — a `complexity: local` coordinator subtask resolves to its own tier.
  // It never falls back to 'high': a local subtask estimates at $0, and
  // substituting a paid tier would invent a cost the operator never approved.
  if (v === 'local') return 'local';
  return ['low', 'medium', 'high', 'ludicrous'].includes(v) ? v : 'high';
}

function normalizeAuthMode(value) {
  const v = String(value || '').trim().toLowerCase();
  if (['api_key', 'apikey', 'byok'].includes(v)) return 'byok';
  if (['sivants', 'sivants_managed', 'subscription'].includes(v)) return 'sivants';
  return v || 'sivants';
}

function resolveTier(config, complexity) {
  const tiers = config?.modelTiers && typeof config.modelTiers === 'object'
    ? config.modelTiers
    : DEFAULT_MODEL_TIERS;
  return tiers?.[complexity] || DEFAULT_MODEL_TIERS[complexity] || DEFAULT_MODEL_TIERS.high;
}

function resolveModelRate(model, pricing) {
  const key = String(model || '').trim();
  if (!key) return { key: null, rate: null };
  if (pricing?.[key]) return { key, rate: pricing[key] };
  const lower = key.toLowerCase();
  for (const [candidate, rate] of Object.entries(pricing || {})) {
    if (candidate.startsWith('_')) continue;
    if (lower.includes(String(candidate).toLowerCase())) return { key: candidate, rate };
  }
  return { key, rate: null };
}

function modelDisplayName(model) {
  const m = String(model || 'unrouted').trim();
  if (m === 'deepseek-v4-pro') return 'DS Pro';
  if (m === 'deepseek-flash' || m === 'deepseek-v4-flash') return 'DS Flash';
  if (m === 'gemini-3.1-flash-lite') return 'flash-lite';
  if (m === 'gemini-2.5-flash') return 'Gemini Flash';
  if (m === 'claude-opus-4-8') return 'Opus 4.8';
  if (m === 'claude-sonnet-4-6') return 'Sonnet 4.6';
  if (m === 'claude-fable-5-1' || m === 'claude-fable-5.1') return 'Fable 5.1';
  if (m === 'claude-fable-5') return 'Fable 5';
  return m;
}

function formatUsd(value) {
  const n = Number(value) || 0;
  if (n > 0 && n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

export function computeCoordinatorCostProjection({ subtasks, config, pricing = COST_RATES } = {}) {
  const taskList = Array.isArray(subtasks) ? subtasks : [];
  const estimateConfig = getCoordinatorCostEstimateConfig(config || {});
  const inputTokens = estimateConfig.inputTokensPerSubtask;
  const outputTokens = estimateConfig.outputTokensPerSubtask;
  const byModel = new Map();
  const billingModes = new Set();
  let missingRate = false;

  for (const subtask of taskList) {
    const complexity = normalizeComplexity(subtask?.complexity);
    const tier = resolveTier(config, complexity);
    const model = String(subtask?.model || tier?.custom || tier?.model || '').trim();
    const authMode = normalizeAuthMode(subtask?.authMode || tier?.authMode || config?.claudeAuthMode || config?.settings?.claudeAuthMode);
    billingModes.add(authMode === 'byok' ? 'byok' : 'sivants');

    const { key: rateKey, rate } = resolveModelRate(model, pricing);
    if (!rate) missingRate = true;
    const inputCost = rate ? (inputTokens * Number(rate.input || 0)) / MILLION : 0;
    const outputCost = rate ? (outputTokens * Number(rate.output || 0)) / MILLION : 0;
    const mapKey = rateKey || model || `unrouted:${complexity}`;
    const current = byModel.get(mapKey) || {
      model: model || null,
      displayName: modelDisplayName(model || rateKey || complexity),
      rateKey,
      rate: rate ? { input: Number(rate.input || 0), output: Number(rate.output || 0) } : null,
      subtaskCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUSD: 0,
      missingRate: !rate,
    };
    current.subtaskCount += 1;
    current.inputTokens += inputTokens;
    current.outputTokens += outputTokens;
    current.costUSD += inputCost + outputCost;
    current.missingRate = current.missingRate || !rate;
    byModel.set(mapKey, current);
  }

  const perModel = [...byModel.values()].sort((a, b) => b.costUSD - a.costUSD || b.subtaskCount - a.subtaskCount);
  const totalUSD = perModel.reduce((sum, row) => sum + row.costUSD, 0);
  const billingSource = billingModes.size > 1 ? 'mixed' : (billingModes.has('byok') ? 'byok' : 'sivants');
  const billingNote = billingSource === 'byok'
    ? 'Billed to your own provider key if the plan runs.'
    : billingSource === 'mixed'
      ? 'Mixed billing: BYOK subtasks bill to your key; Sivants-routed subtasks count against daily coverage/credits.'
      : 'Sivants-routed estimate; if the plan runs, it counts against daily coverage first and then credits when relevant.';

  return {
    kind: 'projection',
    exact: false,
    label: 'Projected whole-job estimate',
    totalUSD,
    formattedTotal: formatUsd(totalUSD),
    subtaskCount: taskList.length,
    tokenEstimate: {
      inputTokensPerSubtask: inputTokens,
      outputTokensPerSubtask: outputTokens,
      totalTokensPerSubtask: inputTokens + outputTokens,
      totalInputTokens: inputTokens * taskList.length,
      totalOutputTokens: outputTokens * taskList.length,
    },
    perModel,
    breakdownText: perModel.map(row => `${row.subtaskCount} subtask${row.subtaskCount === 1 ? '' : 's'} -> ${row.displayName}`).join(', '),
    billingSource,
    billingNote,
    pricingSource: 'config.js COST_RATES',
    missingRate,
  };
}
