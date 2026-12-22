import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import sharp from 'sharp';
import { openImageStudioWorkspace, waitForImageStudioViewers } from '../image-studio-workspace.js';
import { imageStudioWorkflowHelp, imageStudioLiveNames, imageStudioLiveRequest, liveVideoIsPaid, liveCaptureResult } from './image-studio-live.js';

import { projectMediaCostUSD } from '../benchmark-media-pricing.js';
import { chatOnce } from '../chat.js';
import { pendingApprovalPayload } from '../destructive-op-gate.js';
import { log } from '../logger.js';
import { getProviderApiKey } from '../provider-key-aliases.js';
import { stripeCustomers, stripeRevenue, stripeSummary } from '../stripe.js';
import { getSecret } from '../vault.js';
import { localServiceUrl } from '../local-origin.js';

export const BILLING_TOOL_NAMES = Object.freeze([
  "orbit_chat_send",
  "orbit_image_models",
  "orbit_image_generate",
  ...imageStudioLiveNames,
  "is_health",
  "is_list_projects",
  "is_get_settings",
  "is_get_provider_modes",
  "is_get_transactions",
  "is_get_img_pricing",
  "is_get_video_pricing",
  "is_list_videos",
  "is_list_worlds",
  "is_list_icon_sessions",
  "is_get_provider_status",
  "is_save_projects",
  "is_save_icon_session",
  "is_set_active_icon_session",
  "is_create_character",
  "is_update_character",
  "is_save_pass_metadata",
  "is_save_winners",
  "is_get_balance",
  "is_generate_image",
  "is_generate_video",
  "is_world_gen_start",
  "is_skybox_generate",
  "is_generate_icon_batch",
  "is_pixelart_generate",
  "is_refine_image",
  "is_upscale_image",
  "is_editor_kontext_edit",
  "is_editor_inpaint",
  "is_editor_outpaint",
  "is_editor_restore_photo",
  "is_generate_image_b64",
  "is_generate_preview",
  "is_list_passes",
  "is_get_pass",
  "is_remove_background",
  "is_delete_pass",
  "is_character_list",
  "is_character_get",
  "is_create_recraft_style",
  "is_cancel_generation",
  "is_cancel_icon_generation",
  "is_delete_world",
  "is_delete_character",
  "is_delete_icon_generation",
  "is_topup_credits",
  "orbit_stripe_summary",
  "orbit_stripe_customers",
  "orbit_stripe_revenue"
]);

const IMAGE_REFERENCE_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_DIMENSION_MIN = 64;
const IMAGE_DIMENSION_MAX = 4096;
const STYLE_REFERENCE_MODEL = 'FLUX1.1 [pro]';
const STYLE_REFERENCE_ENDPOINT = '/api/refine';
const STYLE_REFERENCE_MODEL_ALIASES = new Set([
  'flux-pro',
  'flux1.1 [pro]',
  'flux1.1 pro',
  'fal-ai/flux-pro/v1.1',
]);
const STYLE_REFERENCE_PROVIDER_ALIASES = new Set(['fal']);

// #8524 — a top-up moves real money. Amounts above this are refused before any
// approval card: $500.00 is far above any single credit purchase the owner has
// made through Orbit, and it stops a dollars-for-cents slip (2500 meant as
// $2,500) or an extra zero from ever reaching the card.
const TOPUP_MAX_CENTS = 50_000;

// #8524 — paid Image Studio tools and how one call is costed against the shared
// per-session spend cap (the same cap orbit_chat_send and orbit_image_generate
// use). 'image' tools are priced per image: the live Image Studio rate card
// (/api/fal/pricing, via projectMediaCostUSD) when the model is known, else the
// $0.04-per-image estimate orbit_image_generate already records for API image
// providers. Orbit has no price at all for the 'unpriced' tools, so they count
// against a per-session call limit instead of inventing a dollar figure.
const IS_PER_IMAGE_FALLBACK_USD = 0.04;
const SESSION_UNPRICED_CALL_LIMIT = 10;
const _imageCount = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.ceil(Number(value)) : 1);
const _generationProvider = model => {
  const lower = String(model || '').toLowerCase();
  if (lower.includes('recraft')) return 'recraft';
  if (lower.includes('gpt') || lower.includes('openai')) return 'gpt';
  return 'flux';
};
const IS_PAID_TOOL_POLICIES = Object.freeze({
  is_generate_image: { kind: 'image', images: args => _imageCount(args.count), model: args => args.model, provider: args => _generationProvider(args.model) },
  is_generate_image_b64: { kind: 'image', images: args => _imageCount(args.count), model: args => args.model, provider: args => _generationProvider(args.model) },
  is_generate_preview: { kind: 'image', images: () => 1, model: () => 'flux-schnell', provider: () => 'flux' },
  is_refine_image: { kind: 'image', images: args => _imageCount(args.numImages) },
  is_upscale_image: { kind: 'image', images: () => 1 },
  is_editor_kontext_edit: { kind: 'image', images: () => 1 },
  is_editor_inpaint: { kind: 'image', images: () => 1 },
  is_editor_outpaint: { kind: 'image', images: () => 1 },
  is_editor_restore_photo: { kind: 'image', images: () => 1 },
  is_video_control: { kind: 'unpriced' },
  is_generate_video: { kind: 'unpriced' },
  is_world_gen_start: { kind: 'unpriced' },
  is_skybox_generate: { kind: 'unpriced' },
  is_generate_icon_batch: { kind: 'unpriced' },
  is_pixelart_generate: { kind: 'unpriced' },
});
// Results that prove the request never reached a paid Image Studio route; the
// reserved charge is returned. Every other outcome keeps it (a timeout or a
// failed generation may still have been billed).
const IS_UNSENT_RESULT_CODES = new Set(['IS_OFFLINE', 'INVALID_PIXELART_PLAN', 'INVALID_OUTPUT_DIR']);
const PAID_GATE_PASSED = Symbol('orbit.paidImageStudioGatePassed');

// [UNVERIFIED] Image Studio's response cost field names are not documented in
// Orbit; these are the shapes accepted when one is present.
function _reportedCostUsd(payload) {
  const candidates = [payload?.cost?.usd, payload?.costUsd, payload?.cost_usd, payload?.usd_cost];
  const found = candidates.find(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  return found === undefined ? null : found;
}

function _canonicalImageModel(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return null;
  return STYLE_REFERENCE_MODEL_ALIASES.has(normalized) ? STYLE_REFERENCE_MODEL : normalized;
}

function _canonicalImageProvider(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return null;
  return normalized === 'fal-ai' ? 'fal' : normalized;
}

function _assertStyleReferenceContract(args) {
  const requestedModel = _canonicalImageModel(args.model);
  const requestedProvider = _canonicalImageProvider(args.provider);
  if (requestedModel && requestedModel !== STYLE_REFERENCE_MODEL) {
    throw new Error(`STYLE_REFERENCE_MODEL_UNSUPPORTED: style references run ${STYLE_REFERENCE_MODEL} via ${STYLE_REFERENCE_ENDPOINT}, not ${args.model}. Use structural mode, drop the reference and describe the style in text, or request flux-pro explicitly.`);
  }
  if (requestedProvider && !STYLE_REFERENCE_PROVIDER_ALIASES.has(requestedProvider)) {
    throw new Error(`STYLE_REFERENCE_MODEL_UNSUPPORTED: style references run ${STYLE_REFERENCE_MODEL} through FAL via ${STYLE_REFERENCE_ENDPOINT}, not provider ${args.provider}. Use structural mode, drop the reference and describe the style in text, or request flux-pro explicitly.`);
  }
  if (args.styleId !== undefined) {
    throw new Error('STYLE_REFERENCE_STYLE_UNSUPPORTED: styleId is not supported by the FLUX1.1 [pro] style-reference route. Use structural mode or omit styleId.');
  }
}

function _imageGenerationProvenance(done, { endpoint, fallbackModel, fallbackProvider }) {
  const reportedModel = done?.model ?? done?.modelKey ?? done?.modelId ?? done?.generation?.model;
  const reportedProvider = done?.provider ?? done?.providerKey ?? done?.generation?.provider;
  return {
    model: _canonicalImageModel(reportedModel ?? fallbackModel),
    provider: _canonicalImageProvider(reportedProvider ?? fallbackProvider),
    endpoint: done?.endpoint ?? done?.generation?.endpoint ?? endpoint,
  };
}

function _assertRequestedImageProvenance(args, provenance) {
  const requestedModel = _canonicalImageModel(args.model);
  const requestedProvider = _canonicalImageProvider(args.provider);
  if (requestedModel && requestedModel !== provenance.model) {
    throw new Error(`IS_GENERATION_MODEL_MISMATCH: requested ${requestedModel}, but Image Studio ran ${provenance.model || 'an unreported model'} via ${provenance.endpoint}.`);
  }
  if (requestedProvider && requestedProvider !== provenance.provider) {
    throw new Error(`IS_GENERATION_MODEL_MISMATCH: requested provider ${requestedProvider}, but Image Studio ran provider ${provenance.provider || 'an unreported provider'} with ${provenance.model || 'an unreported model'} via ${provenance.endpoint}.`);
  }
}

function _imageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

function _isPathWithin(candidate, root) {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..\\`) && !rel.startsWith('../'));
}

function _configuredImagePathEntries(config, additionalRoots = []) {
  const projectRoots = Object.values(config?.projects || {})
    .map(project => project?.path)
    .filter(path => typeof path === 'string' && path.trim());
  const configuredAllowlist = config?.imageStudio?.imagePathAllowlist
    ?? config?.settings?.imagePathAllowlist
    ?? [];
  const allowlist = Array.isArray(configuredAllowlist) ? configuredAllowlist : [configuredAllowlist];
  return [...new Set([...projectRoots, ...allowlist, ...additionalRoots]
    .filter(path => typeof path === 'string' && path.trim())
    .map(path => resolve(path)))];
}

function _readApprovedReferenceImage(imagePath, config, additionalRoots = []) {
  if (typeof imagePath !== 'string' || !imagePath.trim() || !isAbsolute(imagePath)) {
    throw new Error('imagePath must be an absolute local file path.');
  }

  const requestedPath = resolve(imagePath);
  const allowedEntries = _configuredImagePathEntries(config, additionalRoots);
  if (!allowedEntries.length) throw new Error('No configured workspace or image-path allowlist is available.');

  let realImagePath;
  try {
    realImagePath = realpathSync(requestedPath);
  } catch {
    throw new Error('The reference image file does not exist or cannot be read.');
  }

  const approved = allowedEntries.some(entry => {
    let realEntry;
    try { realEntry = realpathSync(entry); } catch { return false; }
    try {
      return statSync(realEntry).isFile()
        ? realImagePath === realEntry
        : _isPathWithin(realImagePath, realEntry);
    } catch {
      return false;
    }
  });
  if (!approved) throw new Error('The reference image path is outside the configured workspace and image-path allowlist.');

  const fileStat = statSync(realImagePath);
  if (!fileStat.isFile()) throw new Error('imagePath must reference a regular image file.');
  if (fileStat.size > IMAGE_REFERENCE_MAX_BYTES) throw new Error('The reference image must be 20 MB or smaller.');
  const buffer = readFileSync(realImagePath);
  const mime = _imageMime(buffer);
  if (!mime) throw new Error('The reference image must be a PNG, JPEG, or WEBP file.');
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function _validateExactDimensions(args) {
  const hasWidth = args.width !== undefined;
  const hasHeight = args.height !== undefined;
  if (hasWidth !== hasHeight) throw new Error('width and height must be provided together.');
  if (!hasWidth) return null;
  if (!Number.isInteger(args.width) || !Number.isInteger(args.height)
    || args.width < IMAGE_DIMENSION_MIN || args.width > IMAGE_DIMENSION_MAX
    || args.height < IMAGE_DIMENSION_MIN || args.height > IMAGE_DIMENSION_MAX) {
    throw new Error(`width and height must be integers from ${IMAGE_DIMENSION_MIN} through ${IMAGE_DIMENSION_MAX}.`);
  }
  return { width: args.width, height: args.height };
}

async function _enforceExactImageDimensions(results, dimensions) {
  if (!dimensions) return;
  for (const result of results) {
    if (typeof result?.filePath !== 'string' || !result.filePath) {
      throw new Error('Image Studio did not return a local file for exact-dimension verification.');
    }
    const input = readFileSync(result.filePath);
    const metadata = await sharp(input).metadata();
    if (metadata.width === dimensions.width && metadata.height === dimensions.height) continue;
    const resized = await sharp(input)
      .rotate()
      .resize(dimensions.width, dimensions.height, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer();
    writeFileSync(result.filePath, resized);
    const verified = await sharp(resized).metadata();
    if (verified.width !== dimensions.width || verified.height !== dimensions.height) {
      throw new Error('Generated image could not be materialized at the requested exact dimensions.');
    }
  }
}

export function createBillingToolCategory({
  config,
  chatOnceFn = chatOnce,
  getProviderApiKeyFn = getProviderApiKey,
  getSecretFn = getSecret,
  logFn = log,
  stripeCustomersFn = stripeCustomers,
  stripeRevenueFn = stripeRevenue,
  stripeSummaryFn = stripeSummary,
  // #8057 — raising the session spend cap is the operator's decision. Orbit's
  // MCP server passes its dashboard approval gate and internal-session check.
  requestOperatorApprovalFn = null,
  isInternalSessionFn = () => false,
  // #8524 — live Image Studio rate-card lookup for paid is_* image tools.
  projectMediaCostFn = projectMediaCostUSD,
  broadcastWorkspaceFn = null,
} = {}) {
  // ── Per-session spend tracking (orbit_chat_send + orbit_image_generate + paid is_* tools, #8524) ──
  // Keyed by mcpSessionId. Cleared only on server restart (by design — session-scoped).
  const _sessionSpend = new Map(); // sessionId → { total: number, entries: [] }

  function _getSessionSpend(sessionId) {
    if (!_sessionSpend.has(sessionId)) _sessionSpend.set(sessionId, { total: 0, entries: [] });
    return _sessionSpend.get(sessionId);
  }

  // #8057 — the cap used to lift whenever the caller passed confirm_spend:true,
  // so the agent being capped could lift its own cap. confirm_spend now only
  // asks; the operator approves another SESSION_SPEND_CAP of allowance on the
  // dashboard. Orbit's own internal session keeps the direct override.
  const SESSION_SPEND_CAP = 1.00;
  const _sessionSpendCaps = new Map(); // sessionId → operator-approved cap

  async function _spendCapRefusal(name, args, sessionId) {
    const spend = _getSessionSpend(sessionId);
    const cap = _sessionSpendCaps.get(sessionId) ?? SESSION_SPEND_CAP;
    if (spend.total < cap) return null;
    const refuse = (error, extra = {}) => ({
      content: [{ type: 'text', text: JSON.stringify({ error, session_total: spend.total, cap, ...extra }, null, 2) }],
      isError: true,
    });
    if (!args.confirm_spend) {
      return refuse(`Session spend cap reached ($${spend.total.toFixed(4)} accumulated). Pass confirm_spend: true to ask the operator to allow another $${SESSION_SPEND_CAP.toFixed(2)}.`);
    }
    const nextCap = Math.round((spend.total + SESSION_SPEND_CAP) * 10000) / 10000;
    if (!isInternalSessionFn(sessionId)) {
      if (typeof requestOperatorApprovalFn !== 'function') {
        return refuse('Raising the session spend cap needs operator approval, which is unavailable here.', { reason: 'operator_approval_required' });
      }
      const outcome = await requestOperatorApprovalFn({
        operation: 'raise_session_spend_cap',
        description: `Allow ${name} to spend another $${SESSION_SPEND_CAP.toFixed(2)} this session ($${spend.total.toFixed(4)} spent so far)`,
        details: { tool: name, sessionTotal: spend.total, currentCap: cap, newCap: nextCap },
        source: { mcpSessionId: sessionId, project: '(global)', callerName: name },
      });
      // #8474 — the card is still up; not a refusal. The operator's later
      // approval is kept for an identical call. Success-shaped, no isError.
      if (outcome.pending) {
        return { content: [{ type: 'text', text: JSON.stringify(pendingApprovalPayload(outcome), null, 2) }] };
      }
      const { approved, reason } = outcome;
      if (!approved) {
        return refuse(`The operator did not approve more spend this session (${reason || 'not_approved'}).`, { reason: reason || 'not_approved' });
      }
    }
    _sessionSpendCaps.set(sessionId, nextCap);
    logFn(`[spend-cap] ${name} session ${String(sessionId).slice(0, 8)} cap raised to $${nextCap.toFixed(4)}`);
    return null;
  }

  function _recordSpend(sessionId, tool, provider, model, estimatedCost, details = '') {
    const s = _getSessionSpend(sessionId);
    s.total = Math.round((s.total + estimatedCost) * 10000) / 10000;
    s.entries.push({ ts: new Date().toISOString(), tool, provider, model, cost: estimatedCost, details });
    // Append to spend log (best-effort, non-blocking)
    try {
      // Find any project that has a context/audits dir, or use the first project dir
      const projectPaths = Object.values(config.projects).filter(p => p.path).map(p => p.path);
      if (projectPaths.length > 0) {
        const auditDir = join(projectPaths[0], 'context', 'audits');
        mkdirSync(auditDir, { recursive: true });
        const logPath = join(auditDir, 'tool-spend-log.md');
        const line = `| ${new Date().toISOString()} | ${tool} | ${provider} | ${model || '(default)'} | $${estimatedCost.toFixed(4)} | ${details || '-'} | session:${sessionId.slice(0, 8)} |\n`;
        if (!existsSync(logPath)) {
          writeFileSync(logPath, '# Tool Spend Log\n\nAuto-generated by Orbit. Tracks orbit_chat_send and orbit_image_generate API costs.\n\n| Timestamp | Tool | Provider | Model | Est. Cost | Details | Session |\n|-----------|------|----------|-------|-----------|---------|---------|----\n', 'utf8');
        }
        appendFileSync(logPath, line, 'utf8');
      }
    } catch { /* non-fatal */ }
  }

  // ── IS HTTP relay helpers (shared by is_* MCP tools, Phase 1B / #1743) ──
  // Wrappers relay each MCP call to localhost:4854/api/* and pass IS's
  // wrapped response shape ({ ok, data } / { ok: false, error, code })
  // through unchanged. Health-check guard is cached for 10s to avoid
  // hammering IS; cache is invalidated on the first failed actual call
  // and refreshed on each successful call.
  const _IS_HEALTH_CACHE_MS = 10_000;
  const _IS_DEFAULT_TIMEOUT_MS = 60_000;
  const _IS_PIXELART_TIMEOUT_MS = 600_000;
  const _IS_PIXELART_POLL_MS = 1_500;
  let _isHealthCache = { ok: false, ts: 0 };
  const _activePixelartControllers = new Set();
  function _isPort() { return config.imageStudio?.port || 4854; }

  function _isOfflineResp() {
    return {
      content: [{ type: 'text', text: JSON.stringify({
        ok: false,
        error: "Sivants Studio isn't running — open it from the Orbit sidebar first.",
        code: 'IS_OFFLINE',
      }, null, 2) }],
      isError: true,
    };
  }

  function _isTimeoutResp(timeoutMs) {
    const secs = Math.round(timeoutMs / 1000);
    return {
      content: [{ type: 'text', text: JSON.stringify({
        ok: false,
        error: `IS request timed out after ${secs}s`,
        code: 'IS_TIMEOUT',
      }, null, 2) }],
      isError: true,
    };
  }

  function _isCancelledResp() {
    return {
      content: [{ type: 'text', text: JSON.stringify({
        ok: false,
        error: 'Pixel Art generation was cancelled.',
        code: 'IS_CANCELLED',
      }, null, 2) }],
      isError: true,
    };
  }

  async function _isProbeReachable() {
    const now = Date.now();
    if (_isHealthCache.ok && (now - _isHealthCache.ts) < _IS_HEALTH_CACHE_MS) return true;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    try {
      const r = await fetch(localServiceUrl(_isPort(), '/api/health'), { signal: ctrl.signal });
      clearTimeout(timer);
      const ok = r.ok;
      _isHealthCache = { ok, ts: now };
      return ok;
    } catch {
      clearTimeout(timer);
      _isHealthCache = { ok: false, ts: now };
      return false;
    }
  }

  // Relay one IS HTTP call. Returns the MCP tool response shape
  // ({ content: [...], isError? }). Pass-through of IS's wrapped response —
  // Endpoint errors and unsuccessful generation/deletion results are MCP errors.
  async function _isRelay({ method = 'GET', path, body, query, timeoutMs = _IS_DEFAULT_TIMEOUT_MS, signal: externalSignal }) {
    if (!(await _isProbeReachable())) return _isOfflineResp();

    let url = localServiceUrl(_isPort(), path);
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) qs.append(k, String(v));
      }
      const qStr = qs.toString();
      if (qStr) url += `?${qStr}`;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const relaySignal = externalSignal ? AbortSignal.any([ctrl.signal, externalSignal]) : ctrl.signal;
    try {
      const init = { method, headers: { 'Content-Type': 'application/json' }, signal: relaySignal };
      if (body !== undefined && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
        init.body = JSON.stringify(body);
      }
      const r = await fetch(url, init);
      const text = await r.text();
      clearTimeout(timer);
      if (String(r.headers.get('content-type') || '').includes('text/event-stream')) {
        const events = _isParseSseEvents(text);
        const terminal = events.find(event => event.type === 'done' || event.type === 'batch-done');
        const errors = events.filter(event => ['error', 'item-error', 'icon-error', 'cancelled', 'batch-cancelled'].includes(event.type));
        if (!r.ok || !terminal || errors.length || (terminal.type === 'batch-done' && !(terminal.completedIcons > 0))) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'IS_GENERATION_FAILED', error: 'Generation did not complete successfully.', terminal, errors }) }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(terminal, null, 2) }] };
      }
      let parsed;
      try { parsed = JSON.parse(text); } catch {
        return {
          content: [{ type: 'text', text: JSON.stringify({
            ok: false,
            error: `IS returned non-JSON (HTTP ${r.status}): ${text.slice(0, 200)}`,
            code: 'IS_BAD_RESPONSE',
          }, null, 2) }],
          isError: true,
        };
      }
      if (!r.ok || parsed?.ok === false || parsed?.error || parsed?.deleted === false) {
        if (r.status >= 500) _isHealthCache = { ok: false, ts: Date.now() };
        return { content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }], isError: true };
      }
      // Success refreshes the cache — this call proved IS is reachable.
      _isHealthCache = { ok: true, ts: Date.now() };
      return { content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }] };
    } catch (e) {
      clearTimeout(timer);
      if (externalSignal?.aborted) return _isCancelledResp();
      _isHealthCache = { ok: false, ts: Date.now() };
      if (e && e.name === 'AbortError') return _isTimeoutResp(timeoutMs);
      return _isOfflineResp();
    }
  }

  function _isParseSseEvents(text) {
    return String(text || '')
      .split(/\r?\n/)
      .filter(line => line.startsWith('data: '))
      .map(line => {
        try { return JSON.parse(line.slice(6)); } catch { return null; }
      })
      .filter(Boolean);
  }

  async function _isRelaySse({ path, body, timeoutMs = _IS_DEFAULT_TIMEOUT_MS, diagnosticLabel = 'is_generate_image' }) {
    if (!(await _isProbeReachable())) return _isOfflineResp();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const url = localServiceUrl(_isPort(), path);

    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: ctrl.signal,
      });

      if (!r.ok) {
        clearTimeout(timer);
        const text = await r.text();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        if (parsed && typeof parsed === 'object') {
          return { content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }], isError: true };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({
            ok: false,
            error: `IS returned HTTP ${r.status}: ${text.slice(0, 200)}`,
            code: 'IS_BAD_RESPONSE',
          }, null, 2) }],
          isError: true,
        };
      }

      const contentType = String(r.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json')) {
        clearTimeout(timer);
        const parsed = await r.json();
        _isHealthCache = { ok: true, ts: Date.now() };
        return { content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }] };
      }

      const reader = r.body?.getReader?.();
      if (!reader) {
        clearTimeout(timer);
        const text = await r.text();
        const events = _isParseSseEvents(text);
        const done = events.find(e => e.type === 'done');
        if (!done) {
          return {
            content: [{ type: 'text', text: JSON.stringify({
              ok: false,
              error: 'IS SSE stream completed without a done event.',
              code: 'IS_BAD_RESPONSE',
            }, null, 2) }],
            isError: true,
          };
        }
        _isHealthCache = { ok: true, ts: Date.now() };
        if (process.env.ORBIT_IS_SSE_DIAGNOSTIC === '1') {
          console.log(`[mcp:${diagnosticLabel}] done event received; stream closed cleanly`);
        }
        return { content: [{ type: 'text', text: JSON.stringify(done, null, 2) }] };
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let doneEvent = null;
      const itemErrors = [];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          let evt = null;
          try { evt = JSON.parse(line.slice(6)); } catch { continue; }
          if (evt?.type === 'item-error') {
            itemErrors.push({ variationIndex: evt.variationIndex, error: evt.error });
          }
          if (evt?.type === 'done') {
            doneEvent = evt;
            if (process.env.ORBIT_IS_SSE_DIAGNOSTIC === '1') {
              console.log(`[mcp:${diagnosticLabel}] done event received; aborting stream`);
            }
            try { await reader.cancel(); } catch {}
            ctrl.abort();
            break;
          }
        }
        if (doneEvent) break;
      }
      clearTimeout(timer);
      _isHealthCache = { ok: true, ts: Date.now() };
      if (!doneEvent) {
        return {
          content: [{ type: 'text', text: JSON.stringify({
            ok: false,
            error: 'IS SSE stream ended without a done event.',
            code: 'IS_BAD_RESPONSE',
          }, null, 2) }],
          isError: true,
        };
      }
      if (process.env.ORBIT_IS_SSE_DIAGNOSTIC === '1') {
        console.log(`[mcp:${diagnosticLabel}] SSE reader closed after done`);
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ...doneEvent, itemErrors }, null, 2) }] };
    } catch (e) {
      clearTimeout(timer);
      _isHealthCache = { ok: false, ts: Date.now() };
      if (e && e.name === 'AbortError') return _isTimeoutResp(timeoutMs);
      return _isOfflineResp();
    }
  }

  const _pixelartSpecs = Object.freeze({
    'tileset-topdown': {
      path: '/api/pixellab/create-tileset',
      resultPath: 'tileset',
      required: ['lower_description', 'upper_description', 'transition_description', 'tile_size', 'outline', 'shading', 'detail', 'text_guidance_scale', 'tile_strength', 'tileset_adherence', 'tileset_adherence_freedom', 'transition_size', 'seed'],
    },
    'tileset-sidescroller': {
      path: '/api/pixellab/create-tileset-sidescroller',
      resultPath: 'tileset',
      required: ['lower_description', 'lower_base_tile_id', 'transition_description', 'tile_size', 'outline', 'shading', 'detail', 'text_guidance_scale', 'tile_strength', 'tileset_adherence', 'tileset_adherence_freedom', 'transition_size', 'seed'],
    },
    'tileset-isometric': {
      path: '/api/pixellab/create-isometric-tile',
      resultPath: 'isometric-tile',
      required: ['description', 'image_size', 'isometric_tile_shape', 'text_guidance_scale', 'outline', 'shading', 'detail', 'isometric_tile_size', 'seed', 'init_image_strength'],
    },
    'map-objects': {
      path: '/api/pixellab/map-objects',
      resultPath: 'map-object',
      required: ['description', 'image_size', 'view', 'outline', 'shading', 'detail', 'text_guidance_scale', 'seed'],
    },
    'object-1dir': {
      path: '/api/pixellab/create-1-direction-object',
      required: ['description', 'view', 'size'],
    },
    'object-8dir': {
      path: '/api/pixellab/create-8-direction-object',
      resultPath: '8-direction-object',
      required: ['description'],
    },
    'object-states': {
      path: ({ sourceObjectId }) => `/api/pixellab/objects/${encodeURIComponent(sourceObjectId)}/states`,
      resultPath: 'object-state',
      required: ['sourceObjectId', 'edit_description'],
      optional: ['seed'],
      omit: ['sourceObjectId'],
    },
    'object-animation': {
      path: ({ sourceObjectId }) => `/api/pixellab/objects/${encodeURIComponent(sourceObjectId)}/animations`,
      resultPath: 'object-animation',
      required: ['sourceObjectId', 'animation_description', 'directions'],
      optional: ['frame_count'],
      omit: ['sourceObjectId'],
    },
    sprites: {
      path: '/api/pixellab/generate',
      required: ['prompt', 'size'],
    },
  });

  function _pixelartShapeError(tool, params) {
    const spec = _pixelartSpecs[tool];
    if (!spec) return `Unknown Pixel Art tool: ${tool || '(missing)'}.`;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return 'params must be a tool-scoped object.';
    const allowed = new Set([...spec.required, ...(spec.optional || [])]);
    const unexpected = Object.keys(params).filter(key => !allowed.has(key));
    if (unexpected.length) return `Unexpected ${tool} params: ${unexpected.join(', ')}.`;
    const missing = spec.required.filter(key => !Object.hasOwn(params, key));
    if (missing.length) return `Missing ${tool} params: ${missing.join(', ')}.`;
    if (['tileset-isometric', 'map-objects'].includes(tool)) {
      const imageSize = params.image_size;
      if (!imageSize || typeof imageSize !== 'object' || Array.isArray(imageSize)
        || Object.keys(imageSize).sort().join(',') !== 'height,width') {
        return `${tool} params.image_size must contain exactly width and height.`;
      }
    }
    return '';
  }

  function _parseToolJson(result) {
    try { return JSON.parse(result?.content?.[0]?.text || 'null'); }
    catch { return null; }
  }

  function _materializePixelartResult(tool, operationId, outputDir, result) {
    let imageIndex = 0;
    const filePaths = [];
    const safeTool = String(tool).replace(/[^a-z0-9-]+/gi, '-');
    const safeOperation = String(operationId || 'result').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 80);
    mkdirSync(outputDir, { recursive: true });
    const visit = value => {
      if (Array.isArray(value)) return value.map(visit);
      if (!value || typeof value !== 'object') return value;
      const copy = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
      if (typeof value.base64 !== 'string' || !value.base64.trim()) return copy;
      const clean = value.base64.replace(/^data:[^;]+;base64,/, '');
      const format = String(value.format || value.mimeType || 'png').toLowerCase();
      const extension = format.includes('jpeg') || format.includes('jpg') ? 'jpg'
        : format.includes('webp') ? 'webp' : 'png';
      const filePath = join(outputDir, `${safeTool}-${safeOperation}-${++imageIndex}.${extension}`);
      const bytes = Buffer.from(clean, 'base64');
      writeFileSync(filePath, bytes);
      filePaths.push(filePath);
      delete copy.base64;
      return { ...copy, filePath, byteLength: bytes.length };
    };
    const materialized = visit(result);
    const serialized = JSON.stringify(materialized);
    if (serialized.length <= 6_000) return { result: materialized, filesWritten: imageIndex };
    const manifestPath = join(outputDir, `${safeTool}-${safeOperation}-manifest.json`);
    writeFileSync(manifestPath, JSON.stringify(materialized, null, 2), 'utf8');
    return {
      result: {
        operationId: materialized?.operationId || operationId || null,
        status: materialized?.status || null,
        billable: materialized?.billable ?? null,
        objectId: materialized?.object?.id || materialized?.result_object_id || materialized?.source_object_id || null,
        filePaths,
      },
      filesWritten: imageIndex,
      manifestPath,
    };
  }

  function _pixelartResponse(payload, isError = false) {
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      ...(isError ? { isError: true } : {}),
    };
  }

  async function _waitForPixelartPoll(signal) {
    await new Promise(resolve => {
      if (signal.aborted) return resolve();
      let onAbort;
      const finish = () => {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const timer = setTimeout(finish, _IS_PIXELART_POLL_MS);
      onAbort = () => { clearTimeout(timer); finish(); };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function _generatePixelart(args) {
    const tool = String(args.tool || '');
    const params = args.params;
    const shapeError = _pixelartShapeError(tool, params);
    if (shapeError) return _pixelartResponse({ ok: false, code: 'INVALID_PIXELART_PLAN', error: shapeError }, true);
    if (typeof args.outputDir !== 'string' || !args.outputDir.trim() || !isAbsolute(args.outputDir)) {
      return _pixelartResponse({ ok: false, code: 'INVALID_OUTPUT_DIR', error: 'outputDir must be an absolute directory.' }, true);
    }

    const spec = _pixelartSpecs[tool];
    const controller = new AbortController();
    _activePixelartControllers.add(controller);
    try {
      const body = tool === 'sprites'
        ? { prompt: params.prompt, model: 'bitforge', width: params.size, height: params.size, variations: 1 }
        : Object.fromEntries(Object.entries(params).filter(([key]) => !(spec.omit || []).includes(key)));
      const startResult = await _isRelay({
        method: 'POST',
        path: typeof spec.path === 'function' ? spec.path(params) : spec.path,
        body,
        timeoutMs: _IS_PIXELART_TIMEOUT_MS,
        signal: controller.signal,
      });
      if (startResult.isError) return startResult;
      const start = _parseToolJson(startResult);
      if (!start || typeof start !== 'object') {
        return _pixelartResponse({ ok: false, code: 'IS_BAD_RESPONSE', error: 'Image Studio returned an invalid Pixel Art response.' }, true);
      }

      if (tool === 'sprites') {
        if (!Array.isArray(start.images) || !start.images.length) {
          return _pixelartResponse({ ok: false, code: 'IS_GENERATION_FAILED', error: 'PixelLab returned no base sprite.', result: start }, true);
        }
        const materialized = _materializePixelartResult(tool, 'base', args.outputDir, start);
        return _pixelartResponse({ ok: true, tool, status: 'completed', outputDir: args.outputDir, ...materialized });
      }

      if (tool === 'object-1dir') {
        const reviewRequired = ['review', 'review_required'].includes(String(start.status || '').toLowerCase());
        const materialized = _materializePixelartResult(tool, start.operationId, args.outputDir, start);
        return _pixelartResponse({
          ok: true,
          tool,
          status: start.status,
          outputDir: args.outputDir,
          ...(reviewRequired ? { code: 'REVIEW_REQUIRED', gate: 'candidate-review-before-reference' } : {}),
          ...materialized,
        });
      }

      const operationId = String(start.operationId || '');
      if (!operationId) {
        return _pixelartResponse({ ok: false, code: 'IS_BAD_RESPONSE', error: 'PixelLab returned no operation id.', result: start }, true);
      }
      let status = String(start.status || 'processing').toLowerCase();
      const deadline = Date.now() + _IS_PIXELART_TIMEOUT_MS;
      while (!['completed', 'failed', 'cancelled'].includes(status) && Date.now() < deadline) {
        await _waitForPixelartPoll(controller.signal);
        if (controller.signal.aborted) return _isCancelledResp();
        const polledResult = await _isRelay({
          path: `/api/pixellab/operations/${encodeURIComponent(operationId)}/status`,
          timeoutMs: _IS_DEFAULT_TIMEOUT_MS,
          signal: controller.signal,
        });
        if (polledResult.isError) return polledResult;
        const polled = _parseToolJson(polledResult);
        status = String(polled?.status || 'processing').toLowerCase();
        if (status === 'failed' || status === 'cancelled') {
          return _pixelartResponse({ ok: false, code: status === 'cancelled' ? 'IS_CANCELLED' : 'IS_GENERATION_FAILED', error: polled?.error || `PixelLab ${tool} generation ${status}.`, operationId, result: polled }, true);
        }
      }
      if (status !== 'completed') return _isTimeoutResp(_IS_PIXELART_TIMEOUT_MS);

      const finalResult = await _isRelay({
        path: `/api/pixellab/operations/${encodeURIComponent(operationId)}/${spec.resultPath}`,
        timeoutMs: _IS_DEFAULT_TIMEOUT_MS,
        signal: controller.signal,
      });
      if (finalResult.isError) return finalResult;
      const materialized = _materializePixelartResult(tool, operationId, args.outputDir, _parseToolJson(finalResult));
      return _pixelartResponse({
        ok: true,
        tool,
        operationId,
        status: 'completed',
        outputDir: args.outputDir,
        pricing: start.pricing || null,
        ...materialized,
      });
    } finally {
      _activePixelartControllers.delete(controller);
    }
  }


  // ── #8524 paid Image Studio gates ──
  // Same keying and lifetime as _sessionSpend: per MCP session, until restart.
  const _sessionUnpricedCalls = new Map();  // sessionId → paid calls Orbit cannot price
  const _sessionUnpricedLimits = new Map(); // sessionId → operator-approved call limit
  const _topupsInFlight = new Set();        // sessionId:amount of a top-up being sent

  async function _unpricedCallRefusal(name, args, sessionId) {
    const calls = _sessionUnpricedCalls.get(sessionId) || 0;
    const limit = _sessionUnpricedLimits.get(sessionId) ?? SESSION_UNPRICED_CALL_LIMIT;
    if (calls < limit) return null;
    const refuse = (error, extra = {}) => ({
      content: [{ type: 'text', text: JSON.stringify({ error, session_unpriced_calls: calls, limit, ...extra }, null, 2) }],
      isError: true,
    });
    if (!args.confirm_spend) {
      return refuse(`Session limit of ${limit} unpriced paid Image Studio calls reached. Orbit has no price for ${name}, so it counts calls instead of dollars. Pass confirm_spend: true to ask the operator to allow ${SESSION_UNPRICED_CALL_LIMIT} more.`);
    }
    const nextLimit = calls + SESSION_UNPRICED_CALL_LIMIT;
    if (!isInternalSessionFn(sessionId)) {
      if (typeof requestOperatorApprovalFn !== 'function') {
        return refuse('Raising the session limit needs operator approval, which is unavailable here.', { reason: 'operator_approval_required' });
      }
      const outcome = await requestOperatorApprovalFn({
        operation: 'raise_session_spend_cap',
        description: `Allow ${SESSION_UNPRICED_CALL_LIMIT} more unpriced paid Image Studio calls this session (${calls} made so far; this one is ${name})`,
        details: { tool: name, kind: 'unpriced_call_count', callsSoFar: calls, currentLimit: limit, newLimit: nextLimit },
        source: { mcpSessionId: sessionId, project: '(global)', callerName: name },
      });
      if (outcome.pending) {
        return { content: [{ type: 'text', text: JSON.stringify(pendingApprovalPayload(outcome), null, 2) }] };
      }
      if (!outcome.approved) {
        const reason = outcome.reason || 'not_approved';
        return refuse(`The operator did not approve more paid calls this session (${reason}).`, { reason });
      }
    }
    _sessionUnpricedLimits.set(sessionId, nextLimit);
    logFn(`[spend-cap] ${name} session ${String(sessionId).slice(0, 8)} unpriced call limit raised to ${nextLimit}`);
    return null;
  }

  async function _estimatePaidImageCost(args, policy) {
    const images = policy.images(args);
    const model = policy.model ? String(policy.model(args) || '').trim() : '';
    if (model) {
      try {
        const projected = await projectMediaCostFn(
          { provider: policy.provider(args), model, mediaKind: 'image' },
          { baseUrl: localServiceUrl(_isPort(), '/') },
        );
        if (typeof projected?.usd === 'number' && Number.isFinite(projected.usd) && projected.usd > 0) {
          return { usd: projected.usd * images, source: 'image_studio_rate_card', model };
        }
      } catch { /* an unpriceable model falls back to Orbit's per-image estimate */ }
    }
    return { usd: IS_PER_IMAGE_FALLBACK_USD * images, source: 'orbit_per_image_estimate', model: model || '-' };
  }

  // Cap first (no network), then cost, then the unchanged handler. Under the
  // cap the unpriced path stays synchronous up to the handler, so a Pixel Art
  // run registers its cancel controller as early as it did before the gate.
  async function _runPaidImageStudioCall(name, args, sessionId, run) {
    const policy = IS_PAID_TOOL_POLICIES[name];
    const capReached = _getSessionSpend(sessionId).total >= (_sessionSpendCaps.get(sessionId) ?? SESSION_SPEND_CAP);
    if (capReached) {
      const capRefusal = await _spendCapRefusal(name, args, sessionId);
      if (capRefusal) return capRefusal;
    }
    let charge = null;
    if (policy.kind === 'unpriced') {
      const limitReached = (_sessionUnpricedCalls.get(sessionId) || 0) >= (_sessionUnpricedLimits.get(sessionId) ?? SESSION_UNPRICED_CALL_LIMIT);
      if (limitReached) {
        const limitRefusal = await _unpricedCallRefusal(name, args, sessionId);
        if (limitRefusal) return limitRefusal;
      }
      _sessionUnpricedCalls.set(sessionId, (_sessionUnpricedCalls.get(sessionId) || 0) + 1);
    } else {
      charge = await _estimatePaidImageCost(args, policy);
      _recordSpend(sessionId, name, 'image-studio', charge.model, charge.usd, `reserved before call (${charge.source})`);
    }
    const result = await run();
    const payload = _parseToolJson(result);
    if (result?.isError && IS_UNSENT_RESULT_CODES.has(payload?.code)) {
      if (charge) _recordSpend(sessionId, name, 'image-studio', charge.model, -charge.usd, 'returned: request never reached a paid route');
      else _sessionUnpricedCalls.set(sessionId, Math.max(0, (_sessionUnpricedCalls.get(sessionId) || 1) - 1));
      return result;
    }
    const reported = _reportedCostUsd(payload);
    if (reported !== null && charge && reported !== charge.usd) {
      _recordSpend(sessionId, name, 'image-studio', charge.model, reported - charge.usd, 'reconciled to Image Studio reported cost');
    } else if (reported !== null && !charge) {
      _recordSpend(sessionId, name, 'image-studio', '-', reported, 'Image Studio reported cost');
    }
    return result;
  }

  function _topupAuthorityRefusal(context, sessionId) {
    const authorization = context.options?.authorization || null;
    if (authorization?.authority === 'operator' || isInternalSessionFn(sessionId)) return null;
    const readOnly = ['self-referential-read-only', 'loopback-anonymous', 'unauthenticated'].includes(authorization?.authority)
      || authorization?.credentialKind === 'project-token-readonly';
    const text = readOnly
      ? 'is_topup_credits is not available in read-only MCP sessions.'
      : authorization?.authority === 'project-agent'
        ? 'is_topup_credits is reserved for the node operator. Project-scoped agent sessions cannot top up credits; ask the operator.'
        : 'is_topup_credits needs an operator MCP session, and this session could not be confirmed as one.';
    return { content: [{ type: 'text', text }], isError: true };
  }

  const billingCategory = {
    category: 'billing',
    toolNames: BILLING_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      const mcpSessionId = context.mcpSessionId || 'local';
      if (imageStudioLiveNames.includes(name)) {
        try {
          const request=imageStudioLiveRequest(name,args);
          if (name === 'is_workflow_help') return {content:[{type:'text',text:JSON.stringify(imageStudioWorkflowHelp(args.tool))}]};
          if (name === 'is_workspace_open') {
            const workspace = await openImageStudioWorkspace(broadcastWorkspaceFn);
            if (!workspace.workspaceReady) return {isError:true,content:[{type:'text',text:JSON.stringify(workspace)}]};
            const viewers = await waitForImageStudioViewers(() => _isRelay({path:'/api/live-review/clients'}));
            if (viewers.isError) return viewers;
            const data = JSON.parse(viewers.content[0].text);
            return {content:[{type:'text',text:JSON.stringify({...workspace,...data,next:'Select an explicit viewer and call is_video_control state. If clients is empty, call is_review_viewers again; the live connection may still be starting. Do not guess clientId or generate.'})}]};
          }
          if(name==='is_video_control'&&['load','replace'].includes(args.operation))_readApprovedReferenceImage(args.settings?.path,config);
          const run=async()=>liveCaptureResult(await _isRelay(request));
          return name==='is_video_control'&&liveVideoIsPaid(args)
            ? await _runPaidImageStudioCall(name,args,mcpSessionId,run) : await run();
        } catch(error) {return {content:[{type:'text',text:JSON.stringify({error:error.message,help:imageStudioWorkflowHelp(name)})}],isError:true};}
      }
      // Fail explicitly when older callers supply parameters the endpoint ignores.
      const unsupported = {
        is_generate_image: ['negativePrompt', 'transparentBackground'],
        is_generate_image_b64: ['negativePrompt', 'transparentBackground'],
        is_generate_video: ['model', 'elements', 'imageUrl'],
        is_world_gen_start: ['prompt'],
        is_generate_icon_batch: ['mode', 'prompt'],
        is_refine_image: ['provider', 'strength'],
        is_upscale_image: ['provider'],
        is_editor_kontext_edit: ['imageUrl', 'projectId'],
        is_editor_inpaint: ['imageUrl', 'maskUrl'],
        is_editor_outpaint: ['imageUrl'],
        is_editor_restore_photo: ['imageUrl', 'hd'],
        is_list_passes: ['limit', 'offset'],
        is_save_pass_metadata: ['projectId'],
        is_create_character: ['description', 'imageDataUri'],
        is_update_character: ['description', 'imageDataUri'],
        is_remove_background: ['imagePath'],
        is_delete_icon_generation: ['sessionId', 'passId'],
        is_cancel_generation: ['generationId'],
        is_topup_credits: ['amount'],
      };
      const invalidFields = [...(unsupported[name] || []), ...(name.startsWith('is_') ? ['idempotencyKey'] : [])]
        .filter(field => args[field] !== undefined);
      if (invalidFields.length) {
        return { content: [{ type: 'text', text: `Unsupported input: ${invalidFields.join(', ')}. Consult this tool's input schema for the endpoint contract.` }], isError: true };
      }
      const dataFields = name.startsWith('is_editor_') ? ['imageDataUri', ...(name === 'is_editor_inpaint' ? ['maskDataUri'] : [])]
        : name === 'is_generate_video' && args.imageToVideo !== undefined ? ['imageToVideo'] : [];
      for (const field of dataFields) {
        if (typeof args[field] !== 'string' || !/^data:image\//.test(args[field])) {
          return { content: [{ type: 'text', text: `${field} must be an image data URI.` }], isError: true };
        }
      }
      if (name === 'is_delete_pass' && !(typeof args.outputDir === 'string' && args.outputDir.trim())) {
        return { content: [{ type: 'text', text: 'outputDir is required to scope pass deletion.' }], isError: true };
      }
      if (name === 'is_save_projects' && !Array.isArray(args.projects)) {
        return { content: [{ type: 'text', text: 'projects must be an array.' }], isError: true };
      }
      if (name === 'is_save_icon_session' && (!args.session || typeof args.session !== 'object' || Array.isArray(args.session))) {
        return { content: [{ type: 'text', text: 'session must be an object.' }], isError: true };
      }
      let imageGenerationInput = null;
      if (name === 'is_generate_image' || name === 'is_generate_image_b64') {
        try {
          const dimensions = _validateExactDimensions(args);
          const hasReference = args.imagePath !== undefined;
          const referenceMode = args.referenceMode === undefined ? 'structural' : args.referenceMode;
          if (!['structural', 'style'].includes(referenceMode)) {
            throw new Error('referenceMode must be structural or style.');
          }
          if (args.strength !== undefined && !hasReference) {
            throw new Error('strength requires imagePath.');
          }
          if (args.strength !== undefined && referenceMode !== 'structural') {
            throw new Error('strength applies only to structural reference mode.');
          }
          if (args.strength !== undefined && (typeof args.strength !== 'number' || !Number.isFinite(args.strength) || args.strength < 0 || args.strength > 1)) {
            throw new Error('strength must be a number from 0 through 1.');
          }
          if (hasReference && referenceMode === 'style') _assertStyleReferenceContract(args);
          const referenceDataUri = hasReference
            ? _readApprovedReferenceImage(args.imagePath, config, [context.workingSessionWorkspaceRoot])
            : null;
          imageGenerationInput = { dimensions, referenceMode, referenceDataUri };
        } catch (err) {
          return { content: [{ type: 'text', text: String(err?.message || 'Invalid image generation input.') }], isError: true };
        }
      }
      // #8524 — paid Image Studio tools pass the shared session spend gate once,
      // then run their unchanged handler below (re-entered with the gate marked).
      if (Object.hasOwn(IS_PAID_TOOL_POLICIES, name) && context[PAID_GATE_PASSED] !== true) {
        return await _runPaidImageStudioCall(name, args, mcpSessionId,
          () => billingCategory.execute(name, args, { ...context, [PAID_GATE_PASSED]: true }));
      }
      // ── orbit_chat_send ──
      if (name === 'orbit_chat_send') {
        if (!args.message) return { content: [{ type: 'text', text: '"message" parameter is required.' }], isError: true };

        // Guard: detect misrouted Claude Code prompts
        if (/^\[.+\]\s+PROMPT\s+#\d+/i.test(args.message)) {
          return {
            content: [{ type: 'text', text: 'This looks like a Claude Code prompt. Use orbit_queue_prompt instead — orbit_chat_send only sends to the Orbit chat UI and won\'t execute any code.' }],
            isError: true,
          };
        }

        const _capRefusal = await _spendCapRefusal(name, args, mcpSessionId);
        if (_capRefusal) return _capRefusal;

        const provider = args.provider || 'anthropic';

        // Block accidental Opus auto-review calls (cost protection)
        if (provider === 'anthropic') {
          const modelLower = (args.model || '').toLowerCase();
          if (modelLower.includes('opus')) {
            const allowFlag = getSecretFn('allow_opus_auto_review');
            if (allowFlag !== 'true') {
              const sessionId = mcpSessionId || 'unknown';
              logFn(`[orbit_chat_send] Blocked Opus auto-review attempt (model=${args.model || '(default)'}, project=${args.project || 'none'}, source=${sessionId})`);
              return {
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    error: 'opus_auto_review_blocked',
                    message: 'Opus auto-review is blocked to prevent unintended API costs. Per workflow rules, Opus reviews must be drafted for manual paste into Claude Max. To override for this session, set vault entry `allow_opus_auto_review` to `true`.',
                    hint: 'Draft the review content and tell the user to review it manually instead.',
                  }, null, 2),
                }],
                isError: true,
              };
            }
          }
        }

        // Respect project scoping: unscoped keys (projects:[]) are always accessible;
        // scoped keys only return when the project slug matches.
        const projectSlug = args.project || null;
        let apiKey;
        if (provider === 'local') {
          // Local Ollama — no vault key needed. Use host from tier config (passed as apiKey for routing).
          const _localTiers = config.modelTiers || {};
          const _localTier = Object.values(_localTiers).find(t => t?.provider === 'local');
          apiKey = _localTier?.host || 'http://localhost:11434';
        } else {
          try {
            apiKey = getProviderApiKeyFn(getSecretFn, provider, projectSlug);
          } catch (err) {
            return { content: [{ type: 'text', text: `Vault error: ${err.message}` }], isError: true };
          }
          if (!apiKey) {
            return { content: [{ type: 'text', text: `No API key for "${provider}" in vault${projectSlug ? ` for project "${projectSlug}"` : ''}. Add one with: orbit vault set ${provider} --label "..."` }], isError: true };
          }
        }
        try {
          const messages = [{ role: 'user', content: args.message }];
          const { text, usage } = await chatOnceFn({
            messages,
            provider,
            model: args.model || undefined,
            apiKey,
            systemPrompt: 'You are a helpful assistant.',
          });
          // Estimate cost: rough per-provider rates ($/MTok input × in_tokens + $/MTok output × out_tokens)
          const _rates = { anthropic: [0.003, 0.015], openai: [0.005, 0.015], google: [0.00025, 0.00075], local: [0, 0] };
          const [inRate, outRate] = _rates[provider] || [0.003, 0.015];
          const estimatedCost = ((usage?.input || 0) * inRate + (usage?.output || 0) * outRate) / 1000;
          _recordSpend(mcpSessionId, 'orbit_chat_send', provider, args.model || '(default)', estimatedCost, `in:${usage?.input || 0} out:${usage?.output || 0}`);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ response: text, usage, provider, model: args.model || '(default)', session_spend: _getSessionSpend(mcpSessionId).total }, null, 2),
            }],
          };
        } catch (err) {
          return { content: [{ type: 'text', text: `Chat error: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_image_models ──
      if (name === 'orbit_image_models') {
        const isPort = config.imageStudio?.port || 4854;
        try {
          const r = await fetch(localServiceUrl(isPort, '/api/models'));
          const data = await r.json();
          return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        } catch {
          return { content: [{ type: 'text', text: 'Image Studio server is not running. Configure it in the canonical Orbit config file: {"image_studio":{"port":4854,"path":"/path/to/image-studio"}}' }], isError: true };
        }
      }

      // ── orbit_image_generate ──
      if (name === 'orbit_image_generate') {
        if (!args.prompt) return { content: [{ type: 'text', text: '"prompt" parameter is required.' }], isError: true };

        const _capRefusal = await _spendCapRefusal(name, args, mcpSessionId);
        if (_capRefusal) return _capRefusal;

        const isPort = config.imageStudio?.port || 4854;
        const imgProvider = args.provider || 'flux';
        const proj   = args.project;
        const outputDir = args.output_path ||
          (proj && config.projects[proj]?.path ? `${config.projects[proj].path}/assets/images` : undefined);
        try {
          const body = {
            prompt: args.prompt,
            provider: imgProvider,
            variationCount: 1,
            projectId: proj || 'orbit',
            outputDir,
            ...(args.model   ? { model:   args.model   } : {}),
            ...(args.quality ? { quality: args.quality } : {}),
            ...(args.size    ? { size:    args.size    } : {}),
            ...(args.style   ? { style:   args.style   } : {}),
          };
          const r    = await fetch(localServiceUrl(isPort, '/api/generate'), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          });
          const text   = await r.text();

          if (!r.ok) {
            let errMsg = `IS server returned ${r.status}`;
            try { const j = JSON.parse(text); errMsg = j.error || errMsg; } catch {}
            return { content: [{ type: 'text', text: `Image generation failed: ${errMsg}` }], isError: true };
          }

          const events = text.split('\n').filter(l => l.startsWith('data: ')).map(l => { try { return JSON.parse(l.slice(6)); } catch { return null; } }).filter(Boolean);
          const done   = events.find(e => e.type === 'done');
          const err    = events.find(e => e.type === 'error' || e.error);
          if (err)  return { content: [{ type: 'text', text: `Image generation failed: ${err.message || err.error}` }], isError: true };
          if (done) {
            // Estimate cost: local providers = free, API providers = ~$0.04
            const apiProviders = ['dalle', 'gpt', 'recraft'];
            const estimatedCost = apiProviders.some(p => imgProvider.toLowerCase().includes(p)) ? 0.04 : 0.00;
            _recordSpend(mcpSessionId, 'orbit_image_generate', imgProvider, '-', estimatedCost, `prompt: ${args.prompt.slice(0, 60)}`);
            const result = done.results?.[0];
            return { content: [{ type: 'text', text: JSON.stringify({ ok: true, filePath: result?.filePath, fileUri: result?.fileUri, passNumber: done.passNumber, outputDir: done.outputDir, session_spend: _getSessionSpend(mcpSessionId).total }, null, 2) }] };
          }
          return { content: [{ type: 'text', text: 'Generation did not complete.' }], isError: true };
        } catch (e) {
          return { content: [{ type: 'text', text: `Sivants Studio error: ${e.message}` }], isError: true };
        }
      }

      // ── IS Shared API (Phase 1B / #1743) — wrappers that relay to
      // Image Studio HTTP endpoints. Most are pure transport; handlers add
      // explicit contract validation or legacy response adapters where noted.
      // See _isRelay() above for transport details.

      // ── is_health ──
      if (name === 'is_health') {
        return await _isRelay({ method: 'GET', path: '/api/health' });
      }

      // ── is_list_projects ──
      if (name === 'is_list_projects') {
        return await _isRelay({ method: 'GET', path: '/api/projects' });
      }

      // ── is_get_settings ──
      if (name === 'is_get_settings') {
        return await _isRelay({ method: 'GET', path: '/api/settings' });
      }

      // ── is_get_provider_modes ──
      if (name === 'is_get_provider_modes') {
        return await _isRelay({ method: 'GET', path: '/api/providers/modes' });
      }

      // ── is_get_transactions ──
      if (name === 'is_get_transactions') {
        return await _isRelay({ method: 'GET', path: '/api/credits/transactions' });
      }

      // ── is_get_img_pricing ──
      if (name === 'is_get_img_pricing') {
        return await _isRelay({ method: 'GET', path: '/api/fal/pricing' });
      }

      // ── is_get_video_pricing ──
      if (name === 'is_get_video_pricing') {
        return await _isRelay({ method: 'GET', path: '/api/video/pricing' });
      }

      // ── is_list_videos ──
      if (name === 'is_list_videos') {
        return await _isRelay({ method: 'POST', path: '/api/videos/list', body: { projectId: args.projectId, outputDir: args.outputDir } });
      }

      // ── is_list_worlds ──
      if (name === 'is_list_worlds') {
        return await _isRelay({ method: 'GET', path: '/api/world-gen/list', query: { projectId: args.projectId, outputDir: args.outputDir } });
      }

      // ── is_list_icon_sessions ──
      if (name === 'is_list_icon_sessions') {
        return await _isRelay({ method: 'GET', path: '/api/icon-sessions' });
      }

      // ── is_get_provider_status ──
      if (name === 'is_get_provider_status') {
        return await _isRelay({ method: 'GET', path: '/api/providers/modes' });
      }

      // ── is_save_projects ──
      if (name === 'is_save_projects') {
        return await _isRelay({ method: 'POST', path: '/api/projects', body: args.projects });
      }

      // ── is_save_icon_session ──
      if (name === 'is_save_icon_session') {
        return await _isRelay({ method: 'POST', path: '/api/icon-sessions', body: args.session });
      }

      // ── is_set_active_icon_session ──
      if (name === 'is_set_active_icon_session') {
        return await _isRelay({ method: 'POST', path: '/api/icon-sessions/active', body: { sessionId: args.sessionId } });
      }

      // ── is_create_character ──
      if (name === 'is_create_character') {
        return await _isRelay({ method: 'POST', path: '/api/characters', body: { name: args.name, notes: args.notes, reference_images: args.reference_images } });
      }

      // ── is_update_character ──
      if (name === 'is_update_character') {
        return await _isRelay({ method: 'PUT', path: `/api/characters/${encodeURIComponent(args.id || '')}`, body: { name: args.name, notes: args.notes, reference_images: args.reference_images } });
      }

      // ── is_save_pass_metadata ──
      if (name === 'is_save_pass_metadata') {
        return await _isRelay({ method: 'POST', path: '/api/passes/metadata', body: { outputDir: args.outputDir, metadata: args.metadata } });
      }

      // ── is_save_winners ──
      if (name === 'is_save_winners') {
        return await _isRelay({ method: 'POST', path: '/api/passes/winners', body: { projectId: args.projectId, outputDir: args.outputDir, winners: args.winners } });
      }

      // ── is_get_balance ──
      if (name === 'is_get_balance') {
        const relayed = await _isRelay({ method: 'GET', path: '/api/credits' });
        if (relayed.isError) return relayed;
        let parsed = null;
        try { parsed = JSON.parse(relayed.content?.[0]?.text || 'null'); } catch {}
        const balance = parsed?.balance ?? parsed?.credits ?? null;
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              credits: typeof balance === 'number' ? balance : null,
              usd: null,
              applicableTo: [],
            }, null, 2),
          }],
        };
      }

      // ── is_generate_image ──
      if (name === 'is_generate_image') {
        const provider = (() => {
          const model = String(args.model || '').toLowerCase();
          if (model.includes('recraft')) return 'recraft';
          if (model.includes('gpt') || model.includes('openai')) return 'gpt';
          return 'flux';
        })();
        const generationBody = {
            outputDir: args.outputDir,
            prompt: args.prompt,
            provider,
            model: args.model,
            aspectRatio: args.aspectRatio,
            ...(imageGenerationInput.dimensions || {}),
            variationCount: args.count !== undefined ? args.count : 1,
            projectId: args.projectId || 'orbit',
            ...(args.styleId !== undefined ? { styleId: args.styleId } : {}),
            ...(imageGenerationInput.referenceDataUri && imageGenerationInput.referenceMode === 'structural'
              ? {
                  img2imgImage: imageGenerationInput.referenceDataUri,
                  img2imgStrength: args.strength !== undefined ? args.strength : 0.75,
                }
              : {}),
        };
        const relayed = imageGenerationInput.referenceDataUri && imageGenerationInput.referenceMode === 'style'
          ? await _isRelay({
              method: 'POST',
              path: '/api/refine',
              body: {
                outputDir: args.outputDir,
                imageUrl: imageGenerationInput.referenceDataUri,
                prompt: args.prompt,
                mode: 'style',
                numImages: args.count !== undefined ? args.count : 1,
                projectId: args.projectId || 'orbit',
                aspectRatio: args.aspectRatio,
                ...(imageGenerationInput.dimensions || {}),
              },
              timeoutMs: 300_000,
            })
          : await _isRelaySse({
              path: '/api/generate',
              body: generationBody,
              timeoutMs: 300_000,
              diagnosticLabel: 'is_generate_image',
            });
        if (relayed.isError) return relayed;
        let done = null;
        try { done = JSON.parse(relayed.content?.[0]?.text || 'null'); } catch {}
        if (!Array.isArray(done?.results) || !done.results.length || done.itemErrors?.length) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'IS_GENERATION_FAILED', error: 'Image generation did not complete successfully.', result: done }) }], isError: true };
        }
        const provenance = _imageGenerationProvenance(done, imageGenerationInput.referenceDataUri && imageGenerationInput.referenceMode === 'style'
          ? { endpoint: STYLE_REFERENCE_ENDPOINT, fallbackModel: STYLE_REFERENCE_MODEL, fallbackProvider: 'fal' }
          : { endpoint: '/api/generate', fallbackModel: args.model, fallbackProvider: provider });
        try {
          _assertRequestedImageProvenance(args, provenance);
        } catch (err) {
          return { content: [{ type: 'text', text: String(err?.message || 'Image Studio model provenance verification failed.') }], isError: true };
        }
        try {
          await _enforceExactImageDimensions(done.results, imageGenerationInput.dimensions);
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'IS_EXACT_DIMENSIONS_FAILED', error: String(err?.message || 'Exact-dimension output verification failed.') }) }], isError: true };
        }
        const images = Array.isArray(done?.results)
          ? done.results.map(r => ({ path: r.filePath, url: r.fileUri }))
          : [];
        const passId = `${args.projectId || 'orbit'}__pass${done?.passNumber || 1}__${Date.now()}`;
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              passId,
              images,
              model: provenance.model,
              endpoint: provenance.endpoint,
              ...(imageGenerationInput.dimensions ? { dimensions: imageGenerationInput.dimensions } : {}),
              cost: { credits: null, usd: null },
              timestamp: new Date().toISOString(),
            }, null, 2),
          }],
        };
      }

      // ── is_generate_video ──
      if (name === 'is_generate_video') {
        return await _isRelay({
          method: 'POST',
          path: '/api/generate-video',
          body: {
            provider: args.provider,
            prompt: args.prompt,
            imageToVideo: args.imageToVideo,
            duration: args.duration,
            projectId: args.projectId,
            outputDir: args.outputDir,
          },
          timeoutMs: 300_000,
        });
      }

      // ── is_world_gen_start ──
      if (name === 'is_world_gen_start') {
        return await _isRelay({
          method: 'POST',
          path: '/api/world-gen/start',
          body: {
            outputDir: args.outputDir,
            textPrompt: args.textPrompt,
            projectId: args.projectId,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_skybox_generate ──
      if (name === 'is_skybox_generate') {
        return await _isRelay({
          method: 'POST',
          path: '/api/skybox/generate',
          body: {
            outputDir: args.outputDir,
            prompt: args.prompt,
            styleId: args.styleId,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_generate_icon_batch ──
      if (name === 'is_generate_icon_batch') {
        return await _isRelay({
          method: 'POST',
          path: '/api/icon-gen/generate',
          body: {
            outputDir: args.outputDir,
            sessionId: args.sessionId,
            icons: args.icons,
            provider: args.provider,
            style: args.style,
          },
          timeoutMs: 180_000,
        });
      }

      // ── is_pixelart_generate ──
      if (name === 'is_pixelart_generate') {
        return await _generatePixelart(args);
      }

      // ── is_refine_image ──
      if (name === 'is_refine_image') {
        return await _isRelay({
          method: 'POST',
          path: '/api/refine',
          body: {
            outputDir: args.outputDir,
            imageUrl: args.imageUrl,
            prompt: args.prompt,
            mode: args.mode,
            numImages: args.numImages,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_upscale_image ──
      if (name === 'is_upscale_image') {
        return await _isRelay({
          method: 'POST',
          path: '/api/upscale',
          body: {
            outputDir: args.outputDir,
            imageUrl: args.imageUrl,
            scale: args.scale,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_editor_kontext_edit ──
      if (name === 'is_editor_kontext_edit') {
        return await _isRelay({
          method: 'POST',
          path: '/api/editor/kontext',
          body: {
            imageDataUri: args.imageDataUri,
            prompt: args.prompt,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_editor_inpaint ──
      if (name === 'is_editor_inpaint') {
        return await _isRelay({
          method: 'POST',
          path: '/api/editor/inpaint',
          body: {
            imageDataUri: args.imageDataUri,
            maskDataUri: args.maskDataUri,
            prompt: args.prompt,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_editor_outpaint ──
      if (name === 'is_editor_outpaint') {
        return await _isRelay({
          method: 'POST',
          path: '/api/editor/outpaint',
          body: {
            imageDataUri: args.imageDataUri,
            expandPx: args.expandPx,
            direction: args.direction,
            prompt: args.prompt,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_editor_restore_photo ──
      if (name === 'is_editor_restore_photo') {
        return await _isRelay({
          method: 'POST',
          path: '/api/editor/restore',
          body: {
            imageDataUri: args.imageDataUri,
            scratch: args.scratch !== undefined ? args.scratch : false,
            colorize: args.colorize !== undefined ? args.colorize : false,
          },
          timeoutMs: 60_000,
        });
      }

      // ── is_generate_image_b64 ──
      if (name === 'is_generate_image_b64') {
        const provider = (() => {
          const model = String(args.model || '').toLowerCase();
          if (model.includes('recraft')) return 'recraft';
          if (model.includes('gpt') || model.includes('openai')) return 'gpt';
          return 'flux';
        })();
        const generationBody = {
            outputDir: args.outputDir,
            prompt: args.prompt,
            provider,
            model: args.model,
            aspectRatio: args.aspectRatio,
            ...(imageGenerationInput.dimensions || {}),
            variationCount: args.count !== undefined ? args.count : 1,
            projectId: args.projectId || 'orbit',
            ...(args.styleId !== undefined ? { styleId: args.styleId } : {}),
            ...(imageGenerationInput.referenceDataUri && imageGenerationInput.referenceMode === 'structural'
              ? {
                  img2imgImage: imageGenerationInput.referenceDataUri,
                  img2imgStrength: args.strength !== undefined ? args.strength : 0.75,
                }
              : {}),
        };
        const relayed = imageGenerationInput.referenceDataUri && imageGenerationInput.referenceMode === 'style'
          ? await _isRelay({
              method: 'POST',
              path: '/api/refine',
              body: {
                outputDir: args.outputDir,
                imageUrl: imageGenerationInput.referenceDataUri,
                prompt: args.prompt,
                mode: 'style',
                numImages: args.count !== undefined ? args.count : 1,
                projectId: args.projectId || 'orbit',
                aspectRatio: args.aspectRatio,
                ...(imageGenerationInput.dimensions || {}),
              },
              timeoutMs: 300_000,
            })
          : await _isRelaySse({
              path: '/api/generate',
              body: generationBody,
              timeoutMs: 300_000,
              diagnosticLabel: 'is_generate_image_b64',
            });
        if (relayed.isError) return relayed;
        let done = null;
        try { done = JSON.parse(relayed.content?.[0]?.text || 'null'); } catch {}
        if (!Array.isArray(done?.results) || !done.results.length || done.itemErrors?.length) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'IS_GENERATION_FAILED', error: 'Image generation did not complete successfully.', result: done }) }], isError: true };
        }
        const provenance = _imageGenerationProvenance(done, imageGenerationInput.referenceDataUri && imageGenerationInput.referenceMode === 'style'
          ? { endpoint: STYLE_REFERENCE_ENDPOINT, fallbackModel: STYLE_REFERENCE_MODEL, fallbackProvider: 'fal' }
          : { endpoint: '/api/generate', fallbackModel: args.model, fallbackProvider: provider });
        try {
          _assertRequestedImageProvenance(args, provenance);
        } catch (err) {
          return { content: [{ type: 'text', text: String(err?.message || 'Image Studio model provenance verification failed.') }], isError: true };
        }
        try {
          await _enforceExactImageDimensions(done.results, imageGenerationInput.dimensions);
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'IS_EXACT_DIMENSIONS_FAILED', error: String(err?.message || 'Exact-dimension output verification failed.') }) }], isError: true };
        }
        const images = Array.isArray(done?.results)
          ? done.results.map(r => ({ path: r.filePath, url: r.fileUri }))
          : [];
        const passId = `${args.projectId || 'orbit'}__pass${done?.passNumber || 1}__${Date.now()}`;

        // Inline the FIRST image as a base64 MCP image content block.
        const SIZE_LIMIT = 5 * 1024 * 1024; // 5MB
        const jsonBlock = {
          passId,
          images,
          model: provenance.model,
          endpoint: provenance.endpoint,
          ...(imageGenerationInput.dimensions ? { dimensions: imageGenerationInput.dimensions } : {}),
          cost: { credits: null, usd: null },
          timestamp: new Date().toISOString(),
        };
        let imageData = null;
        let mimeType = 'image/png';
        const firstPath = images[0]?.path || null;
        if (firstPath) {
          const ext = extname(firstPath).toLowerCase();
          mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
            : ext === '.webp' ? 'image/webp'
            : ext === '.png' ? 'image/png'
            : 'image/png';
          try {
            let fileSize = 0;
            try { fileSize = statSync(firstPath).size; } catch { /* ignore */ }
            if (fileSize > SIZE_LIMIT) {
              jsonBlock.imageTooLargeForInline = true;
            } else {
              imageData = readFileSync(firstPath).toString('base64');
            }
          } catch (err) {
            imageData = null;
            jsonBlock.imageInlineError = true;
            jsonBlock.imageInlineErrorReason = String(err?.message || err).slice(0, 300);
          }
        }
        const content = [{ type: 'text', text: JSON.stringify(jsonBlock, null, 2) }];
        if (imageData) content.push({ type: 'image', data: imageData, mimeType });
        return { content };
      }

      // ── is_generate_preview ──
      if (name === 'is_generate_preview') {
        const relayed = await _isRelaySse({
          path: '/api/generate',
          body: {
            outputDir: args.outputDir,
            prompt: args.prompt,
            provider: 'flux',
            model: 'flux-schnell',
            aspectRatio: args.aspectRatio || 'square',
            variationCount: 1,
            projectId: args.projectId || 'orbit',
          },
          timeoutMs: 300_000,
          diagnosticLabel: 'is_generate_preview',
        });
        if (relayed.isError) return relayed;
        let done = null;
        try { done = JSON.parse(relayed.content?.[0]?.text || 'null'); } catch {}
        if (!Array.isArray(done?.results) || !done.results.length || done.itemErrors?.length) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'IS_GENERATION_FAILED', error: 'Image generation did not complete successfully.', result: done }) }], isError: true };
        }
        const images = Array.isArray(done?.results)
          ? done.results.map(r => ({ path: r.filePath, url: r.fileUri }))
          : [];
        const passId = `${args.projectId || 'orbit'}__preview__${done?.passNumber || 1}__${Date.now()}`;
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              passId,
              images,
              model: 'flux-schnell',
              cost: { credits: null, usd: null },
              timestamp: new Date().toISOString(),
            }, null, 2),
          }],
        };
      }

      // ── is_list_passes ──
      if (name === 'is_list_passes') {
        const pid = encodeURIComponent(args.projectId || '');
        const relayed = await _isRelay({
          method: 'GET',
          path: `/api/passes/${pid}`,
          query: {
            ...(args.outputDir !== undefined ? { outputDir: args.outputDir } : {}),
          },
        });
        if (relayed.isError) return relayed;
        let parsed = [];
        try { parsed = JSON.parse(relayed.content?.[0]?.text || '[]'); } catch {}
        const passes = Array.isArray(parsed)
          ? parsed.map(p => ({
              id: `pass-${p.pass}`,
              prompt: '',
              model: '',
              images: Array.isArray(p.files) ? p.files.map(f => ({ path: f.filePath, url: f.fileUri })) : [],
              timestamp: '',
            }))
          : [];
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ passes, total: passes.length }, null, 2),
          }],
        };
      }

      // ── is_get_pass ──
      if (name === 'is_get_pass') {
        const passId = String(args.passId || '').trim();
        if (!passId) return { content: [{ type: 'text', text: '"passId" parameter is required.' }], isError: true };
        const match = passId.match(/^(.*)-pass(\d+)(?:-v\d+)?(?:\.png)?$/i);
        const projectId = match?.[1] || passId.split(/[\\/]/).pop()?.split('-pass')[0] || passId;
        const listResp = await _isRelay({
          method: 'GET',
          path: `/api/passes/${encodeURIComponent(projectId)}`,
          query: { outputDir: args.outputDir },
        });
        if (listResp.isError) return listResp;
        let parsed = null;
        try { parsed = JSON.parse(listResp.content?.[0]?.text || 'null'); } catch {}
        const passes = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.passes) ? parsed.passes : [];
        const targetPassNum = match ? Number(match[2]) : null;
        const found = passes.find(p => {
          if (targetPassNum != null) return Number(p.pass) === targetPassNum;
          return String(p.passId || p.id || '').includes(passId) || JSON.stringify(p).includes(passId);
        });
        if (!found) {
          return { content: [{ type: 'text', text: `Pass '${passId}' not found for project '${projectId}'.` }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ pass: found }, null, 2) }] };
      }

      // ── is_remove_background ──
      if (name === 'is_remove_background') {
        return await _isRelay({
          method: 'POST',
          path: '/api/remove-bg',
          body: { filePath: args.filePath },
          timeoutMs: 300_000,
        });
      }

      // ── is_delete_pass ──
      if (name === 'is_delete_pass') {
        const passId = String(args.passId || '').trim();
        if (!passId) return { content: [{ type: 'text', text: '"passId" parameter is required.' }], isError: true };
        const match = passId.match(/^(.*)-pass(\d+)(?:-v\d+)?(?:\.png)?$/i);
        const projectId = match?.[1];
        const passNumber = match ? Number(match[2]) : null;
        if (!projectId || !passNumber) {
          return { content: [{ type: 'text', text: `Unable to resolve projectId/passNumber from passId '${passId}'. Expected values like 'orbit-pass1-v1.png'.` }], isError: true };
        }
        const relayed = await _isRelay({
          method: 'POST',
          path: '/api/passes/delete',
          body: { projectId, passNumber, outputDir: args.outputDir },
        });
        if (relayed.isError) return relayed;
        let parsed = null;
        try { parsed = JSON.parse(relayed.content?.[0]?.text || 'null'); } catch {}
        if (!(Number.isInteger(parsed?.deleted) && parsed.deleted > 0)) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'IS_NOT_DELETED', error: 'No pass files were deleted. Check passId and outputDir.', deleted: false, filesRemoved: 0 }) }], isError: true };
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              deleted: (parsed?.deleted ?? 0) > 0,
              filesRemoved: parsed?.deleted ?? 0,
            }, null, 2),
          }],
        };
      }

      // ── is_character_list ──
      if (name === 'is_character_list') {
        return await _isRelay({ method: 'GET', path: '/api/characters' });
      }

      // ── is_character_get ──
      if (name === 'is_character_get') {
        const cid = encodeURIComponent(args.characterId || '');
        return await _isRelay({ method: 'GET', path: `/api/characters/${cid}` });
      }

      // ── is_create_recraft_style ──
      if (name === 'is_create_recraft_style') {
        return await _isRelay({
          method: 'POST',
          path: '/api/recraft/create-style',
          body: {
            imagePath: args.imagePath,
            imageUrl: args.imageUrl,
            imageDataUri: args.imageDataUri
          }
        });
      }

      // ── is_cancel_generation ──
      if (name === 'is_cancel_generation') {
        for (const controller of _activePixelartControllers) controller.abort();
        return await _isRelay({
          method: 'POST',
          path: '/api/generate/cancel',
          body: {},
        });
      }

      // ── is_cancel_icon_generation ──
      if (name === 'is_cancel_icon_generation') {
        return await _isRelay({ method: 'POST', path: '/api/icon-gen/cancel', body: {} });
      }

      // ── is_delete_world ──
      if (name === 'is_delete_world') {
        return await _isRelay({ method: 'DELETE', path: `/api/world-gen/${encodeURIComponent(args.worldId || '')}`, query: { projectId: args.projectId, outputDir: args.outputDir } });
      }

      // ── is_delete_character ──
      if (name === 'is_delete_character') {
        return await _isRelay({ method: 'DELETE', path: `/api/characters/${encodeURIComponent(args.id || '')}` });
      }

      // ── is_delete_icon_generation ──
      if (name === 'is_delete_icon_generation') {
        return await _isRelay({
          method: 'POST',
          path: '/api/icon-passes/delete',
          body: { outputDir: args.outputDir, projectId: args.projectId, filePath: args.filePath, fileName: args.fileName },
        });
      }

      // ── is_topup_credits ──
      if (name === 'is_topup_credits') {
        // #8524 — operator sessions only, valid amount, then the operator's card,
        // and only then the unchanged request. Nothing reaches the network first.
        const authorityRefusal = _topupAuthorityRefusal(context, mcpSessionId);
        if (authorityRefusal) return authorityRefusal;
        if (!Number.isInteger(args.amount_cents) || args.amount_cents <= 0) {
          return {
            content: [{ type: 'text', text: '"amount_cents" must be a positive integer in US cents.' }],
            isError: true,
          };
        }
        if (args.amount_cents > TOPUP_MAX_CENTS) {
          return {
            content: [{ type: 'text', text: `"amount_cents" may be at most ${TOPUP_MAX_CENTS} ($${(TOPUP_MAX_CENTS / 100).toFixed(2)}) per top-up.` }],
            isError: true,
          };
        }
        const amountText = `$${(args.amount_cents / 100).toFixed(2)}`;
        if (typeof requestOperatorApprovalFn !== 'function') {
          return { content: [{ type: 'text', text: 'Topping up credits needs operator approval, which is unavailable here.' }], isError: true };
        }
        const inFlightKey = `${mcpSessionId}:${args.amount_cents}`;
        if (_topupsInFlight.has(inFlightKey)) {
          return { content: [{ type: 'text', text: `A ${amountText} top-up from this session is already being sent; wait for its result.` }], isError: true };
        }
        const imageStudioTarget = `the Sivants Studio account signed in to the local Image Studio (port ${_isPort()})`;
        const outcome = await requestOperatorApprovalFn({
          operation: 'is_topup_credits',
          description: `Add ${amountText} of Sivants Studio credits to ${imageStudioTarget}. This can charge a real payment method.`,
          details: { amount: amountText, amount_cents: args.amount_cents, appliesTo: imageStudioTarget, mcpSessionId },
          source: { mcpSessionId, project: '(global)', callerName: name },
        });
        if (outcome.pending) {
          return { content: [{ type: 'text', text: JSON.stringify(pendingApprovalPayload(outcome), null, 2) }] };
        }
        if (!outcome.approved) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `The operator did not approve the ${amountText} top-up (${outcome.reason || 'not_approved'}).`, reason: outcome.reason || 'not_approved' }, null, 2) }], isError: true };
        }
        if (_topupsInFlight.has(inFlightKey)) {
          return { content: [{ type: 'text', text: `A ${amountText} top-up from this session is already being sent; wait for its result.` }], isError: true };
        }
        _topupsInFlight.add(inFlightKey);
        try {
          return await _isRelay({
            method: 'POST',
            path: '/api/credits/topup',
            body: { amount_cents: args.amount_cents },
          });
        } finally {
          _topupsInFlight.delete(inFlightKey);
        }
      }

      // ── Stripe billing tools (read-only) ──
      if (name === 'orbit_stripe_summary') {
        try {
          const result = await stripeSummaryFn(args.project);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_stripe_customers') {
        try {
          const result = await stripeCustomersFn(args.project, args.limit);
          return { content: [{ type: 'text', text: JSON.stringify({ customers: result }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_stripe_revenue') {
        try {
          const result = await stripeRevenueFn(args.project, args.period);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }


      return undefined;
    },
  };
  return billingCategory;
}
