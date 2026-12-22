import { getDb } from './queue.js';

// #7615 — `local` is a tier key like the rest, so a saved profile may carry it.
// `coordinatorReview` is not a routing tier but shares this key space.
const CANONICAL_MODEL_TIER_KEYS = ['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview'];
const STRING_FIELDS = ['provider', 'model', 'effort', 'authMode', 'custom', 'customBaseUrl', 'host', 'fallbackModel', 'harness', 'harnessFallback'];

function _cleanOptionalString(value) {
  if (value === null || value === undefined) return value;
  return String(value).trim();
}

export function _validateModelProfileConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Profile config must be an object.');
  }

  const normalized = {};
  for (const key of CANONICAL_MODEL_TIER_KEYS) {
    const tier = config[key];
    if (!tier || typeof tier !== 'object' || Array.isArray(tier)) continue;

    const row = {};
    for (const field of STRING_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(tier, field)) {
        if (tier[field] != null && typeof tier[field] !== 'string') throw new Error(`Profile tier field ${key}.${field} must be a string.`);
        row[field] = _cleanOptionalString(tier[field]);
      }
    }
    if (Object.prototype.hasOwnProperty.call(tier, 'ultracode')) {
      if (typeof tier.ultracode !== 'boolean') throw new Error(`Profile tier field ${key}.ultracode must be a boolean.`);
      row.ultracode = tier.ultracode;
    }
    if (Object.keys(row).length > 0) normalized[key] = row;
  }

  if (Object.keys(normalized).length === 0) {
    throw new Error('Profile config must include at least one model tier.');
  }
  return normalized;
}

export function _modelProfileRows() {
  return getDb().prepare(`
    SELECT id, name, config, created_at, read_only
    FROM model_profiles
    ORDER BY read_only DESC, lower(name) ASC, id ASC
  `).all();
}

export function _modelProfilePublicRow(row) {
  let parsed = {};
  try {
    parsed = JSON.parse(row.config || '{}');
  } catch {
    parsed = {};
  }

  return {
    id: row.id,
    name: row.name,
    config: parsed,
    created_at: row.created_at || null,
    read_only: row.read_only === 1,
  };
}
