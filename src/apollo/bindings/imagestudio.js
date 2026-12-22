// ============================================================
// Orbit — Apollo Image Studio HTTP Bindings (IS Prompt #195)
// ============================================================
// Full Image Studio IPC surface exposed as Apollo bindings. All calls are
// HTTP POST/GET to the IS server at http://localhost:4854. The IS server
// runs locally via PM2 (`image-studio-server`) and is the single source of
// truth for everything Image Studio does (generation, projects, credits,
// world gen, icon gen, etc.).
//
// Namespace collision note:
//   Apollo's native binding registry (src/apollo/registry.js) reserves
//   only the `mcp.*` namespace (registry.js validateBindingMetadata).
//   MCP-sourced `is_*` tools from the Orbit MCP server are registered
//   dynamically via getMCPBindings() under names like
//   `mcp.<server>.<tool_name>` — they live in a separate session-scoped
//   cache (src/apollo/bindings/mcp-registry.js). Therefore Apollo native
//   `is.*` bindings declared here cannot collide with any MCP `is_*`
//   tool, and this file is purely additive to the existing MCP surface.
//   Per IS Prompt #195: existing MCP bindings are NOT modified.
//
// Tier policy:
//   Read    — no side effects, no cost
//   Queue   — immediate idempotent state writes, no cost
//   Operate — anything costing credits, destructive, or irreversible.
//             Apollo MUST confirm with a cost estimate from
//             is.getCostTable BEFORE calling any generation binding.
//
// Idempotency:
//   Every generation binding generates a fresh crypto.randomUUID() and
//   includes it as `idempotencyKey` in the request body. The IS server
//   may or may not honor it yet — the binding emits it regardless so
//   the contract is in place when IS implements de-duplication. Apollo
//   must not retry generation calls (the static registry does not yet
//   carry a `noRetry` flag; tier:Operate routing requires per-call
//   confirmation which makes silent retries impossible regardless).

import crypto from 'node:crypto';
import { ok, failedRecoverable, failedTerminal } from '../envelope.js';
import { assertAllBindingsDeclared } from '../registry.js';
import { withAudit } from '../audit-wrapper.js';
import { localServiceUrl } from '../../local-origin.js';

const IS_BASE = localServiceUrl(4854);

// ── Per-spec timeout schedule ────────────────────────────────────────────
const TIMEOUT_DEFAULT       = 10_000;
const TIMEOUT_HEALTH        = 2_000;
const TIMEOUT_REFINE_UPSCALE = 60_000;
const TIMEOUT_EDITOR        = 60_000;
const TIMEOUT_WORLD_SKYBOX  = 60_000;
const TIMEOUT_IMAGE_GEN     = 120_000;
const TIMEOUT_ICON_BATCH    = 180_000;
const TIMEOUT_VIDEO_GEN     = 300_000;

assertAllBindingsDeclared([
  // Read tier
  'is.getProjects', 'is.getSettings', 'is.getCredits', 'is.getTransactions',
  'is.getCostTable', 'is.getImgPricing', 'is.getVideoPricing',
  'is.listPasses', 'is.listVideos', 'is.listWorlds',
  'is.listIconSessions', 'is.listCharacters',
  'is.health', 'is.getProviderStatus',
  // Queue tier
  'is.saveProjects', 'is.saveIconSession', 'is.setActiveIconSession',
  'is.createCharacter', 'is.updateCharacter',
  'is.savePassMetadata', 'is.saveWinners',
  // Operate tier — generation (costs credits)
  'is.generateImages', 'is.generateVideo', 'is.generateIconBatch',
  'is.refineImage', 'is.upscaleImage',
  'is.worldGenStart', 'is.worldGenExpand', 'is.skyboxGenerate',
  'is.editorKontextEdit', 'is.editorInpaint', 'is.editorOutpaint',
  'is.editorRestorePhoto',
  // Operate tier — destructive / billing
  'is.cancelGeneration', 'is.cancelIconGeneration',
  'is.deletePass', 'is.deleteWorld', 'is.deleteCharacter',
  'is.deleteIconGeneration', 'is.topupCredits',
]);

// ── HTTP transport ───────────────────────────────────────────────────────
// On HTTP error the helpers return a tagged object so the per-binding
// caller can map it to the right ServiceResult envelope. Tags:
//   _httpError: 'insufficient_credits' | 'rate_limited'
//               | 'is_server_error_<status>' | 'is_client_error_<status>'
//               | 'is_timeout' | 'is_unreachable'

async function isFetch(endpoint, init, timeoutMs) {
  try {
    const res = await fetch(`${IS_BASE}${endpoint}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      const base = { _status: res.status, ...errorBody };
      if (res.status === 402) return { _httpError: 'insufficient_credits', ...base };
      if (res.status === 429) return { _httpError: 'rate_limited', ...base };
      if (res.status >= 500) return { _httpError: `is_server_error_${res.status}`, ...base };
      return { _httpError: `is_client_error_${res.status}`, ...base };
    }
    return res.json();
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { _httpError: 'is_timeout', _timeoutMs: timeoutMs };
    }
    return { _httpError: 'is_unreachable', _reason: err?.message || String(err) };
  }
}

function isGet(endpoint, timeoutMs = TIMEOUT_DEFAULT) {
  return isFetch(endpoint, { method: 'GET' }, timeoutMs);
}

function isPost(endpoint, body = {}, timeoutMs = TIMEOUT_DEFAULT) {
  return isFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, timeoutMs);
}

async function isPostSSE(endpoint, body = {}, timeoutMs = TIMEOUT_IMAGE_GEN) {
  try {
    const res = await fetch(`${IS_BASE}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      const base = { _status: res.status, ...errorBody };
      if (res.status === 402) return { _httpError: 'insufficient_credits', ...base };
      if (res.status === 429) return { _httpError: 'rate_limited', ...base };
      if (res.status >= 500) return { _httpError: `is_server_error_${res.status}`, ...base };
      return { _httpError: `is_client_error_${res.status}`, ...base };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const result = { images: [] };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        try {
          const event = JSON.parse(line.slice(6));
          if (event.passId) result.passId = event.passId;
          if (event.type === 'item-done' && event.filePath) {
            result.images.push({ filePath: event.filePath, fileUri: event.fileUri, variationIndex: event.variationIndex });
          }
          if (event.type === 'item-error') {
            result.lastError = event.error;
          }
        } catch {}
      }
    }
    return result;
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { _httpError: 'is_timeout', _timeoutMs: timeoutMs };
    }
    return { _httpError: 'is_unreachable', _reason: err?.message || String(err) };
  }
}

/**
 * Map a tagged HTTP error result to the correct ServiceResult envelope.
 * Returns null if the result is not an error (caller should treat as data).
 */
function mapHttpError(result, summaryPrefix) {
  if (!result || typeof result !== 'object' || !result._httpError) return null;
  const err = result._httpError;
  if (err === 'insufficient_credits') {
    return failedTerminal(
      result.error || 'Insufficient credits in Sivants Studio account',
      `${summaryPrefix}: insufficient credits`,
    );
  }
  if (err === 'rate_limited') {
    return failedRecoverable(
      result.error || 'Sivants Studio rate limit exceeded',
      `${summaryPrefix}: rate limited — retry shortly`,
    );
  }
  if (err.startsWith('is_server_error_')) {
    return failedRecoverable(
      result.error || err,
      `${summaryPrefix}: Sivants Studio server error (${err}) — retry shortly`,
    );
  }
  if (err.startsWith('is_client_error_')) {
    return failedTerminal(
      result.error || err,
      `${summaryPrefix}: Sivants Studio rejected request (${err})`,
    );
  }
  if (err === 'is_timeout') {
    return failedRecoverable(
      `Request timed out after ${result._timeoutMs}ms`,
      `${summaryPrefix}: timed out (${result._timeoutMs}ms)`,
    );
  }
  if (err === 'is_unreachable') {
    return failedRecoverable(
      result._reason || 'Sivants Studio server unreachable',
      `${summaryPrefix}: Sivants Studio is not running on port 4854`,
    );
  }
  return failedRecoverable(`Unknown HTTP error: ${err}`, `${summaryPrefix}: ${err}`);
}

// ── Validation helpers ───────────────────────────────────────────────────

function requireString(v, name) {
  if (typeof v !== 'string' || v.trim() === '') return `"${name}" is required`;
  return null;
}
function requirePositiveNumber(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return `"${name}" must be a positive number`;
  return null;
}
function requireInteger(v, name) {
  if (typeof v !== 'number' || !Number.isInteger(v)) return `"${name}" must be an integer`;
  return null;
}
function requireBoolean(v, name) {
  if (typeof v !== 'boolean') return `"${name}" must be a boolean`;
  return null;
}

// ────────────────────────────────────────────────────────────────────────
// READ TIER
// ────────────────────────────────────────────────────────────────────────

export const getProjects = withAudit('is.getProjects', async function getProjects(_config) {
  const r = await isGet('/api/projects');
  const e = mapHttpError(r, 'Could not list Sivants Studio projects'); if (e) return e;
  const count = Array.isArray(r) ? r.length : Array.isArray(r?.projects) ? r.projects.length : 0;
  return ok(r, `${count} Sivants Studio project(s)`);
});

export const getSettings = withAudit('is.getSettings', async function getSettings(_config) {
  const r = await isGet('/api/settings');
  const e = mapHttpError(r, 'Could not load Sivants Studio settings'); if (e) return e;
  return ok(r, 'Loaded Sivants Studio settings');
});

export const getCredits = withAudit('is.getCredits', async function getCredits(_config) {
  const r = await isGet('/api/credits');
  const e = mapHttpError(r, 'Could not check Sivants Studio credits'); if (e) return e;
  const bal = r?.balance ?? r?.credits ?? r?.balance_cents;
  return ok(r, bal !== undefined ? `Sivants Studio credit balance: ${bal}` : 'Loaded Sivants Studio credit balance');
});

export const getTransactions = withAudit('is.getTransactions', async function getTransactions(_config) {
  const r = await isGet('/api/credits/transactions');
  const e = mapHttpError(r, 'Could not load Sivants Studio credit transactions'); if (e) return e;
  const n = Array.isArray(r) ? r.length : Array.isArray(r?.transactions) ? r.transactions.length : 0;
  return ok(r, `${n} Sivants Studio credit transaction(s)`);
});

export const getCostTable = withAudit('is.getCostTable', async function getCostTable(_config) {
  const r = await isGet('/api/credits/cost-table');
  const e = mapHttpError(r, 'Could not load Sivants Studio cost table'); if (e) return e;
  return ok(r, 'Loaded Sivants Studio cost table');
});

export const getImgPricing = withAudit('is.getImgPricing', async function getImgPricing(_config) {
  const r = await isGet('/api/pricing/image');
  const e = mapHttpError(r, 'Could not load image pricing'); if (e) return e;
  return ok(r, 'Loaded Sivants Studio image pricing');
});

export const getVideoPricing = withAudit('is.getVideoPricing', async function getVideoPricing(_config) {
  const r = await isGet('/api/pricing/video');
  const e = mapHttpError(r, 'Could not load video pricing'); if (e) return e;
  return ok(r, 'Loaded Sivants Studio video pricing');
});

export const listPasses = withAudit('is.listPasses', async function listPasses(_config, { projectId, outputDir } = {}) {
  const v = requireString(projectId, 'projectId') ?? requireString(outputDir, 'outputDir');
  if (v) return failedRecoverable(v, 'Cannot list passes: missing parameter');
  const r = await isPost('/api/passes/list', { projectId, outputDir });
  const e = mapHttpError(r, `Could not list passes for ${projectId}`); if (e) return e;
  const n = Array.isArray(r) ? r.length : Array.isArray(r?.passes) ? r.passes.length : 0;
  return ok(r, `${n} pass(es) for ${projectId}`);
});

export const listVideos = withAudit('is.listVideos', async function listVideos(_config, { projectId, outputDir } = {}) {
  const v = requireString(projectId, 'projectId') ?? requireString(outputDir, 'outputDir');
  if (v) return failedRecoverable(v, 'Cannot list videos: missing parameter');
  const r = await isPost('/api/videos/list', { projectId, outputDir });
  const e = mapHttpError(r, `Could not list videos for ${projectId}`); if (e) return e;
  const n = Array.isArray(r) ? r.length : Array.isArray(r?.videos) ? r.videos.length : 0;
  return ok(r, `${n} video(s) for ${projectId}`);
});

export const listWorlds = withAudit('is.listWorlds', async function listWorlds(_config, { projectId, outputDir } = {}) {
  const v = requireString(projectId, 'projectId') ?? requireString(outputDir, 'outputDir');
  if (v) return failedRecoverable(v, 'Cannot list worlds: missing parameter');
  const r = await isPost('/api/worlds/list', { projectId, outputDir });
  const e = mapHttpError(r, `Could not list worlds for ${projectId}`); if (e) return e;
  const n = Array.isArray(r) ? r.length : Array.isArray(r?.worlds) ? r.worlds.length : 0;
  return ok(r, `${n} world(s) for ${projectId}`);
});

export const listIconSessions = withAudit('is.listIconSessions', async function listIconSessions(_config) {
  const r = await isGet('/api/icon-gen/sessions');
  const e = mapHttpError(r, 'Could not list icon sessions'); if (e) return e;
  const n = Array.isArray(r) ? r.length : Array.isArray(r?.sessions) ? r.sessions.length : 0;
  return ok(r, `${n} icon session(s)`);
});

export const listCharacters = withAudit('is.listCharacters', async function listCharacters(_config) {
  const r = await isGet('/api/characters');
  const e = mapHttpError(r, 'Could not list characters'); if (e) return e;
  const n = Array.isArray(r) ? r.length : Array.isArray(r?.characters) ? r.characters.length : 0;
  return ok(r, `${n} character(s)`);
});

export const health = withAudit('is.health', async function health(_config) {
  const r = await isGet('/api/health', TIMEOUT_HEALTH);
  // Treat unreachable/timeout as a non-failure for the orchestrator's session
  // probe — return a structured { ok: false } payload so isReachable can be
  // computed cleanly without inspecting envelope status.
  if (r?._httpError) {
    return ok({ ok: false, error: r._httpError }, 'Sivants Studio not reachable');
  }
  const isOk = r?.ok === true;
  return ok({ ok: isOk, ...r }, isOk ? 'Sivants Studio reachable' : 'Sivants Studio replied but not ok');
});

// Provider status route resolution — try the dedicated route once per
// session, fall back to deriving from settings on 404, then cache the
// chosen strategy.
let _providerStatusRoute = null; // 'live' | 'derived' | null
const _PROVIDER_KEY_MAP = {
  fal: 'falKey', recraft: 'recraftKey', removebg: 'removebgKey',
  atlas: 'atlasKey', openai: 'openaiKey', google: 'googleKey',
  anthropic: 'anthropicKey', worldLabs: 'worldLabsKey', blockade: 'blockadeKey',
  sivants: 'sivantsToken',
};

function _deriveProviderStatusFromSettings(settings) {
  const out = {};
  for (const [provider, field] of Object.entries(_PROVIDER_KEY_MAP)) {
    const v = settings?.[field];
    out[provider] = !!(typeof v === 'string' && v.trim());
  }
  return out;
}

export const getProviderStatus = withAudit('is.getProviderStatus', async function getProviderStatus(_config) {
  // Cached route: 'derived' fall-through
  if (_providerStatusRoute === 'derived') {
    const s = await isGet('/api/settings');
    const e = mapHttpError(s, 'Could not derive provider status'); if (e) return e;
    return ok(_deriveProviderStatusFromSettings(s), 'Derived provider status from settings (cached)');
  }
  // Cached route: 'live' direct
  if (_providerStatusRoute === 'live') {
    const r = await isGet('/api/provider-status');
    const e = mapHttpError(r, 'Could not load provider status'); if (e) return e;
    return ok(r, 'Loaded provider status');
  }
  // Unknown route — probe /api/provider-status, on 404 fall back.
  const r = await isGet('/api/provider-status');
  if (r?._httpError === 'is_client_error_404') {
    _providerStatusRoute = 'derived';
    const s = await isGet('/api/settings');
    const e = mapHttpError(s, 'Could not derive provider status'); if (e) return e;
    return ok(_deriveProviderStatusFromSettings(s), 'Derived provider status from settings (route resolved)');
  }
  const e = mapHttpError(r, 'Could not load provider status'); if (e) return e;
  _providerStatusRoute = 'live';
  return ok(r, 'Loaded provider status (route resolved)');
});

/** Test-only: reset the cached provider-status route. */
export function _resetProviderStatusRoute() { _providerStatusRoute = null; }

// ────────────────────────────────────────────────────────────────────────
// QUEUE TIER — idempotent state writes, no cost
// ────────────────────────────────────────────────────────────────────────

export const saveProjects = withAudit('is.saveProjects', async function saveProjects(_config, { projects } = {}) {
  if (!Array.isArray(projects)) {
    return failedRecoverable('"projects" must be an array', 'Cannot save projects: invalid parameter');
  }
  const r = await isPost('/api/projects/save', { projects });
  const e = mapHttpError(r, 'Could not save Sivants Studio projects'); if (e) return e;
  return ok(r, `Saved ${projects.length} Sivants Studio project(s)`);
});

export const saveIconSession = withAudit('is.saveIconSession', async function saveIconSession(_config, { session } = {}) {
  if (!session || typeof session !== 'object') {
    return failedRecoverable('"session" object is required', 'Cannot save icon session: missing session');
  }
  const r = await isPost('/api/icon-gen/sessions/save', { session });
  const e = mapHttpError(r, 'Could not save icon session'); if (e) return e;
  return ok(r, `Saved icon session ${session.id || ''}`.trim());
});

export const setActiveIconSession = withAudit('is.setActiveIconSession', async function setActiveIconSession(_config, { sessionId } = {}) {
  const v = requireString(sessionId, 'sessionId');
  if (v) return failedRecoverable(v, 'Cannot set active icon session: missing sessionId');
  const r = await isPost('/api/icon-gen/sessions/set-active', { sessionId });
  const e = mapHttpError(r, `Could not set active icon session ${sessionId}`); if (e) return e;
  return ok(r, `Active icon session set to ${sessionId}`);
});

export const createCharacter = withAudit('is.createCharacter', async function createCharacter(_config, { name, description, imageDataUri } = {}) {
  const v = requireString(name, 'name') ?? requireString(description, 'description');
  if (v) return failedRecoverable(v, 'Cannot create character: missing parameter');
  const r = await isPost('/api/characters/create', { name, description, imageDataUri });
  const e = mapHttpError(r, `Could not create character "${name}"`); if (e) return e;
  return ok(r, `Created character "${name}"`);
});

export const updateCharacter = withAudit('is.updateCharacter', async function updateCharacter(_config, { id, name, description, imageDataUri } = {}) {
  const v = requireString(id, 'id');
  if (v) return failedRecoverable(v, 'Cannot update character: missing id');
  const body = { id };
  if (name !== undefined) body.name = name;
  if (description !== undefined) body.description = description;
  if (imageDataUri !== undefined) body.imageDataUri = imageDataUri;
  const r = await isPost('/api/characters/update', body);
  const e = mapHttpError(r, `Could not update character ${id}`); if (e) return e;
  return ok(r, `Updated character ${id}`);
});

export const savePassMetadata = withAudit('is.savePassMetadata', async function savePassMetadata(_config, { projectId, outputDir, metadata } = {}) {
  const v = requireString(projectId, 'projectId') ?? requireString(outputDir, 'outputDir');
  if (v) return failedRecoverable(v, 'Cannot save pass metadata: missing parameter');
  if (!metadata || typeof metadata !== 'object') {
    return failedRecoverable('"metadata" object is required', 'Cannot save pass metadata: missing metadata');
  }
  const r = await isPost('/api/passes/metadata/save', { projectId, outputDir, metadata });
  const e = mapHttpError(r, `Could not save pass metadata for ${projectId}`); if (e) return e;
  return ok(r, `Saved pass metadata for ${projectId}`);
});

export const saveWinners = withAudit('is.saveWinners', async function saveWinners(_config, { projectId, outputDir, winners } = {}) {
  const v = requireString(projectId, 'projectId') ?? requireString(outputDir, 'outputDir');
  if (v) return failedRecoverable(v, 'Cannot save winners: missing parameter');
  if (!Array.isArray(winners) || !winners.every(w => typeof w === 'string')) {
    return failedRecoverable('"winners" must be an array of strings', 'Cannot save winners: invalid winners');
  }
  const r = await isPost('/api/passes/winners/save', { projectId, outputDir, winners });
  const e = mapHttpError(r, `Could not save winners for ${projectId}`); if (e) return e;
  return ok(r, `Saved ${winners.length} winner(s) for ${projectId}`);
});

// ────────────────────────────────────────────────────────────────────────
// OPERATE TIER — generation (costs real credits)
// ────────────────────────────────────────────────────────────────────────
// All bindings below generate a fresh idempotencyKey per call. Apollo MUST
// confirm with cost estimate (from is.getCostTable) BEFORE invoking.

export const generateImages = withAudit('is.generateImages', async function generateImages(_config, params = {}) {
  const { provider, model, prompt, count, size, style, styleId, referenceImage, projectId, outputDir, characterId } = params;
  const v = requireString(model, 'model')
        ?? requireString(prompt, 'prompt')
        ?? requirePositiveNumber(count, 'count');
  if (v) return failedRecoverable(v, 'Cannot generate images: missing parameter');
  const body = {
    provider, model, prompt, count,
    size, style, styleId, referenceImage, projectId, outputDir, characterId,
    idempotencyKey: crypto.randomUUID(),
  };
  const r = await isPostSSE('/api/generate', body, TIMEOUT_IMAGE_GEN);
  const e = mapHttpError(r, `Could not generate ${count} image(s)`); if (e) return e;
  return ok(r, `Generated ${r.images?.length ?? 0} image(s) via ${model}`);
});

export const generateVideo = withAudit('is.generateVideo', async function generateVideo(_config, params = {}) {
  const { provider, model, prompt, imageUrl, duration, projectId, outputDir, elements } = params;
  const v = requireString(provider, 'provider')
        ?? requireString(model, 'model')
        ?? requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot generate video: missing parameter');
  const body = {
    provider, model, prompt,
    imageUrl, duration, projectId, outputDir, elements,
    idempotencyKey: crypto.randomUUID(),
  };
  const r = await isPost('/api/video/generate', body, TIMEOUT_VIDEO_GEN);
  const e = mapHttpError(r, 'Could not generate video'); if (e) return e;
  return ok(r, `Generated video via ${provider}/${model}`);
});

export const generateIconBatch = withAudit('is.generateIconBatch', async function generateIconBatch(_config, params = {}) {
  const { sessionId, mode, prompt, icons, provider, style } = params;
  const v = requireString(sessionId, 'sessionId')
        ?? requireString(mode, 'mode')
        ?? requireString(prompt, 'prompt')
        ?? requireString(provider, 'provider');
  if (v) return failedRecoverable(v, 'Cannot generate icon batch: missing parameter');
  if (mode !== 'solo' && mode !== 'session') {
    return failedRecoverable('"mode" must be "solo" or "session"', 'Cannot generate icon batch: invalid mode');
  }
  const body = {
    sessionId, mode, prompt, icons, provider, style,
    idempotencyKey: crypto.randomUUID(),
  };
  const r = await isPost('/api/icon-gen/generate', body, TIMEOUT_ICON_BATCH);
  const e = mapHttpError(r, `Could not generate icon batch for session ${sessionId}`); if (e) return e;
  return ok(r, `Generated icon batch (${mode}) for session ${sessionId}`);
});

export const refineImage = withAudit('is.refineImage', async function refineImage(_config, params = {}) {
  const { imageUrl, prompt, provider, strength } = params;
  const v = requireString(imageUrl, 'imageUrl') ?? requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot refine image: missing parameter');
  const body = { imageUrl, prompt, provider, strength, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/refine', body, TIMEOUT_REFINE_UPSCALE);
  const e = mapHttpError(r, 'Could not refine image'); if (e) return e;
  return ok(r, 'Refined image');
});

export const upscaleImage = withAudit('is.upscaleImage', async function upscaleImage(_config, params = {}) {
  const { imageUrl, provider, scale } = params;
  const v = requireString(imageUrl, 'imageUrl');
  if (v) return failedRecoverable(v, 'Cannot upscale image: missing imageUrl');
  const body = { imageUrl, provider, scale, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/upscale', body, TIMEOUT_REFINE_UPSCALE);
  const e = mapHttpError(r, 'Could not upscale image'); if (e) return e;
  return ok(r, `Upscaled image${scale ? ` (${scale}x)` : ''}`);
});

export const worldGenStart = withAudit('is.worldGenStart', async function worldGenStart(_config, params = {}) {
  const { prompt, projectId } = params;
  const v = requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot start world gen: missing prompt');
  const body = { prompt, projectId, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/world-gen/start', body, TIMEOUT_WORLD_SKYBOX);
  const e = mapHttpError(r, 'Could not start world generation'); if (e) return e;
  const worldId = r?.worldId || r?.id;
  return ok(r, worldId ? `Started world generation (worldId: ${worldId})` : 'Started world generation');
});

export const worldGenExpand = withAudit('is.worldGenExpand', async function worldGenExpand(_config, params = {}) {
  const { worldId, prompt } = params;
  const v = requireString(worldId, 'worldId') ?? requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot expand world: missing parameter');
  const body = { worldId, prompt, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/world-gen/expand', body, TIMEOUT_WORLD_SKYBOX);
  const e = mapHttpError(r, `Could not expand world ${worldId}`); if (e) return e;
  return ok(r, `Expanded world ${worldId}`);
});

export const skyboxGenerate = withAudit('is.skyboxGenerate', async function skyboxGenerate(_config, params = {}) {
  const { prompt, styleId } = params;
  const v = requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot generate skybox: missing prompt');
  const body = { prompt, styleId, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/skybox/generate', body, TIMEOUT_WORLD_SKYBOX);
  const e = mapHttpError(r, 'Could not generate skybox'); if (e) return e;
  return ok(r, 'Generated skybox');
});

// ────────────────────────────────────────────────────────────────────────
// OPERATE TIER — editor actions (costs real credits)
// ────────────────────────────────────────────────────────────────────────

export const editorKontextEdit = withAudit('is.editorKontextEdit', async function editorKontextEdit(_config, params = {}) {
  const { imageUrl, prompt, projectId } = params;
  const v = requireString(imageUrl, 'imageUrl')
        ?? requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot edit image with Kontext: missing parameter');
  const body = { imageUrl, prompt, projectId, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/editor/kontext', body, TIMEOUT_EDITOR);
  const e = mapHttpError(r, 'Could not edit image with Kontext'); if (e) return e;
  return ok(r, 'Edited image with Kontext');
});

export const editorInpaint = withAudit('is.editorInpaint', async function editorInpaint(_config, params = {}) {
  const { imageUrl, maskUrl, prompt } = params;
  const v = requireString(imageUrl, 'imageUrl')
        ?? requireString(maskUrl, 'maskUrl')
        ?? requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot inpaint image: missing parameter');
  const body = { imageUrl, maskUrl, prompt, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/editor/inpaint', body, TIMEOUT_EDITOR);
  const e = mapHttpError(r, 'Could not inpaint image'); if (e) return e;
  return ok(r, 'Inpainted image');
});

export const editorOutpaint = withAudit('is.editorOutpaint', async function editorOutpaint(_config, params = {}) {
  const { imageUrl, expandPx, direction, prompt } = params;
  const v = requireString(imageUrl, 'imageUrl')
        ?? requirePositiveNumber(expandPx, 'expandPx')
        ?? requireString(direction, 'direction')
        ?? requireString(prompt, 'prompt');
  if (v) return failedRecoverable(v, 'Cannot outpaint image: missing parameter');
  if (!['all', 'left', 'right', 'top', 'bottom'].includes(direction)) {
    return failedRecoverable('"direction" must be one of all, left, right, top, bottom', 'Cannot outpaint image: invalid direction');
  }
  const body = { imageUrl, expandPx, direction, prompt, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/editor/outpaint', body, TIMEOUT_EDITOR);
  const e = mapHttpError(r, 'Could not outpaint image'); if (e) return e;
  return ok(r, `Outpainted image (${direction})`);
});

export const editorRestorePhoto = withAudit('is.editorRestorePhoto', async function editorRestorePhoto(_config, params = {}) {
  const { imageUrl, scratch = false, colorize = false, hd = false } = params;
  const v = requireString(imageUrl, 'imageUrl')
        ?? requireBoolean(scratch, 'scratch')
        ?? requireBoolean(colorize, 'colorize')
        ?? requireBoolean(hd, 'hd');
  if (v) return failedRecoverable(v, 'Cannot restore photo: missing or invalid parameter');
  const body = { imageUrl, scratch, colorize, hd, idempotencyKey: crypto.randomUUID() };
  const r = await isPost('/api/editor/restore', body, TIMEOUT_EDITOR);
  const e = mapHttpError(r, 'Could not restore photo'); if (e) return e;
  return ok(r, 'Restored photo');
});

// ────────────────────────────────────────────────────────────────────────
// OPERATE TIER — destructive / billing
// ────────────────────────────────────────────────────────────────────────

export const cancelGeneration = withAudit('is.cancelGeneration', async function cancelGeneration(_config, { generationId } = {}) {
  // IS server's /api/generate/cancel currently ignores the request body
  // (cancel-all). Still emit generationId if supplied so the contract is
  // ready when IS adds per-generation cancellation.
  const body = generationId ? { generationId } : {};
  const r = await isPost('/api/generation/cancel', body);
  const e = mapHttpError(r, 'Could not cancel generation'); if (e) return e;
  return ok(r, generationId ? `Cancelled generation ${generationId}` : 'Cancelled active generation');
});

export const cancelIconGeneration = withAudit('is.cancelIconGeneration', async function cancelIconGeneration(_config) {
  const r = await isPost('/api/icon-gen/cancel', {});
  const e = mapHttpError(r, 'Could not cancel icon generation'); if (e) return e;
  return ok(r, 'Cancelled active icon generation');
});

export const deletePass = withAudit('is.deletePass', async function deletePass(_config, { projectId, outputDir, passNumber } = {}) {
  const v = requireString(projectId, 'projectId')
        ?? requireString(outputDir, 'outputDir')
        ?? requireInteger(passNumber, 'passNumber');
  if (v) return failedRecoverable(v, 'Cannot delete pass: missing parameter');
  const r = await isPost('/api/passes/delete', { projectId, outputDir, passNumber });
  const e = mapHttpError(r, `Could not delete pass ${passNumber}`); if (e) return e;
  return ok(r, `Deleted pass ${passNumber} from ${projectId}`);
});

export const deleteWorld = withAudit('is.deleteWorld', async function deleteWorld(_config, { worldId } = {}) {
  const v = requireString(worldId, 'worldId');
  if (v) return failedRecoverable(v, 'Cannot delete world: missing worldId');
  const r = await isPost('/api/worlds/delete', { worldId });
  const e = mapHttpError(r, `Could not delete world ${worldId}`); if (e) return e;
  return ok(r, `Deleted world ${worldId}`);
});

export const deleteCharacter = withAudit('is.deleteCharacter', async function deleteCharacter(_config, { id } = {}) {
  const v = requireString(id, 'id');
  if (v) return failedRecoverable(v, 'Cannot delete character: missing id');
  const r = await isPost('/api/characters/delete', { id });
  const e = mapHttpError(r, `Could not delete character ${id}`); if (e) return e;
  return ok(r, `Deleted character ${id}`);
});

export const deleteIconGeneration = withAudit('is.deleteIconGeneration', async function deleteIconGeneration(_config, { sessionId, passId } = {}) {
  const v = requireString(sessionId, 'sessionId') ?? requireString(passId, 'passId');
  if (v) return failedRecoverable(v, 'Cannot delete icon generation: missing parameter');
  const r = await isPost('/api/icon-gen/delete', { sessionId, passId });
  const e = mapHttpError(r, `Could not delete icon pass ${passId}`); if (e) return e;
  return ok(r, `Deleted icon pass ${passId} from session ${sessionId}`);
});

export const topupCredits = withAudit('is.topupCredits', async function topupCredits(_config, { amount } = {}) {
  // `amount` is in USD CENTS (integer). e.g. 500 = $5.00. Apollo must
  // confirm "Add $X.XX in credits?" with the user before invoking.
  const v = requireInteger(amount, 'amount');
  if (v) return failedRecoverable(v, 'Cannot top up credits: amount must be an integer (USD cents)');
  if (amount <= 0) return failedRecoverable('"amount" must be a positive integer (USD cents)', 'Cannot top up credits: amount must be > 0');
  const r = await isPost('/api/credits/topup', { amount });
  const e = mapHttpError(r, `Could not top up $${(amount / 100).toFixed(2)}`); if (e) return e;
  return ok(r, `Topped up $${(amount / 100).toFixed(2)} in Sivants Studio credits`);
});
