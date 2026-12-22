// ============================================================================
// Media benchmark B — forward media cost projection (#7252)
// ----------------------------------------------------------------------------
// Sole authority on PRE-LAUNCH media generation cost projection for the
// benchmark spend cap. Sources live rate cards from Image Studio:
//   - /api/video/pricing  — native (non-fal) image/video providers
//   - /api/fal/pricing    — fal-hosted models
// with a short TTL cache so a burst of concurrent launches doesn't hammer
// Image Studio with duplicate requests.
//
// Contract:
//   - A missing/unresolvable rate returns { usd: null, source: 'unavailable' }.
//     It NEVER returns 0 — a $0 projection would be indistinguishable from a
//     free run and would let the spend-cap gate wave it through unchecked.
//   - Network/parse failures are treated the same as a missing rate: unavailable,
//     never fabricated, never a thrown exception (the caller is a launch gate
//     that must degrade to "don't launch under a cap", not crash the scheduler).
//
// Rate card shape (as returned by both Image Studio pricing endpoints):
//   { [modelKey: string]: {
//       usdPerUnit?: number,     // flat price per generated artifact (images,
//                                // or fixed-duration video presets)
//       usdPerSecond?: number,   // per-second video rate (paired with durationSec)
//       resolutionMultiplier?: { [resolutionKey: string]: number },
//   } }
// modelKey lookup tries "<provider>/<model>" first, then "<model>" alone, both
// case-insensitively, so a rate card keyed either way resolves.
// ============================================================================

import { localServiceUrl } from './local-origin.js';
import { BoundedTtlCache } from './bounded-ttl-cache.js';

const IMAGE_STUDIO_PORT = 4854;
const VIDEO_PRICING_PATH = '/api/video/pricing';
const FAL_PRICING_PATH = '/api/fal/pricing';
export const DEFAULT_MEDIA_PRICE_TTL_MS = 5 * 60 * 1000; // short TTL — live rates can change
const FETCH_TIMEOUT_MS = 5_000;

const rateCardCache = new BoundedTtlCache({ maxEntries: 8 });

/** Test/ops hook — force the next lookups to re-fetch. */
export function invalidateMediaPricingCache() {
  rateCardCache.clear();
}

function rateCardSourceFor(mediaKind) {
  return mediaKind === 'image' ? 'fal' : 'video';
}

function rateCardPathFor(source) {
  return source === 'fal' ? FAL_PRICING_PATH : VIDEO_PRICING_PATH;
}

async function fetchRateCard(source, { fetchImpl = fetch, baseUrl, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const path = rateCardPathFor(source);
  const url = baseUrl ? new URL(path, baseUrl).toString() : localServiceUrl(IMAGE_STUDIO_PORT, path);
  const res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Image Studio pricing endpoint ${path} returned HTTP ${res.status}`);
  const body = await res.json();
  if (!body || typeof body !== 'object') throw new Error(`Image Studio pricing endpoint ${path} returned a non-object payload`);
  return body;
}

async function getRateCard(source, opts = {}) {
  if (opts.priceTable) return opts.priceTable; // direct override — tests, or a caller with a fresher card
  const cacheKey = `${source}:${opts.baseUrl || 'default'}`;
  return rateCardCache.getOrLoad(
    cacheKey,
    () => fetchRateCard(source, opts),
    { ttlMs: opts.ttlMs ?? DEFAULT_MEDIA_PRICE_TTL_MS },
  );
}

function resolutionKey(resolution) {
  if (resolution == null) return null;
  if (typeof resolution === 'string') return resolution.trim().toLowerCase() || null;
  if (typeof resolution === 'object') {
    const width = Number(resolution.width);
    const height = Number(resolution.height);
    if (Number.isFinite(width) && Number.isFinite(height)) return `${width}x${height}`;
  }
  return null;
}

function describeResolution(resolution) {
  return resolutionKey(resolution) ?? (resolution == null ? 'unspecified' : String(resolution));
}

function findRateEntry(card, { provider, model }) {
  if (!card || typeof card !== 'object') return null;
  const normalizedModel = String(model || '').trim().toLowerCase();
  const qualifiedKey = `${String(provider || '').trim().toLowerCase()}/${normalizedModel}`;
  for (const [key, value] of Object.entries(card)) {
    if (!value || typeof value !== 'object') continue;
    const normalizedKey = String(key).trim().toLowerCase();
    if (normalizedKey === qualifiedKey || normalizedKey === normalizedModel) return value;
  }
  return null;
}

/** Resolves to a multiplier (default 1 when the entry has no resolution table
 *  or the request specified no resolution), or null when the entry DOES define
 *  a resolution table but the requested resolution isn't in it — an explicit
 *  "we don't know how to price this resolution" rather than silently guessing. */
function resolveResolutionMultiplier(entry, resolution) {
  if (!entry.resolutionMultiplier || typeof entry.resolutionMultiplier !== 'object') return 1;
  const key = resolutionKey(resolution);
  if (key == null) return 1;
  const match = Object.entries(entry.resolutionMultiplier)
    .find(([k]) => String(k).trim().toLowerCase() === key);
  return match ? Number(match[1]) : null;
}

const round6 = (n) => Number(Number(n || 0).toFixed(6));

/**
 * Forward, pre-launch media cost projection.
 * @param {{ provider:string, model:string, mediaKind:'image'|'video', durationSec?:number|null, resolution?:string|{width,height}|null }} request
 * @param {{ fetchImpl?:Function, baseUrl?:string, timeoutMs?:number, ttlMs?:number, priceTable?:object }} [opts] test/override hooks
 * @returns {Promise<{ usd: number|null, source: 'rate_card'|'unavailable', detail: string|object }>}
 */
export async function projectMediaCostUSD({ provider, model, mediaKind, durationSec = null, resolution = null } = {}, opts = {}) {
  const providerKey = String(provider || '').trim();
  const modelKey = String(model || '').trim();
  if (!providerKey || !modelKey) {
    return { usd: null, source: 'unavailable', detail: 'provider and model are required' };
  }
  const kind = String(mediaKind || '').trim().toLowerCase();
  if (kind !== 'image' && kind !== 'video') {
    return { usd: null, source: 'unavailable', detail: `unsupported mediaKind '${mediaKind}'` };
  }

  const cardSource = rateCardSourceFor(kind);
  let card;
  try {
    card = await getRateCard(cardSource, opts);
  } catch (err) {
    return { usd: null, source: 'unavailable', detail: `rate card fetch failed: ${err?.message || err}` };
  }

  // Live Image Studio exposes fal prices as rows, while older cached cards
  // and overrides use a model-keyed map. Do not interpret credits as dollars.
  const liveRate = Array.isArray(card.prices) ? card.prices.find((row) =>
    row.provider_key === modelKey || row.engine_key === modelKey || row.endpoint_id === modelKey) : null;
  let entry = findRateEntry(card, { provider: providerKey, model: modelKey });
  if (liveRate) {
    const rate = Number(liveRate.sivants_price ?? liveRate.unit_price);
    if (liveRate.unit === 'images' || liveRate.unit === 'videos') entry = { usdPerUnit: rate };
    else if (liveRate.unit === 'seconds') entry = { usdPerSecond: rate };
    else if (liveRate.unit === 'megapixels') {
      const dims = typeof resolution === 'object' ? resolution : (() => {
        const match = /^(\d+)x(\d+)$/.exec(String(resolution));
        return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
      })();
      if (dims?.width > 0 && dims?.height > 0) entry = { usdPerUnit: rate * Math.ceil(dims.width * dims.height / 1_000_000) };
    }
  }
  if (!entry) {
    return { usd: null, source: 'unavailable', detail: `no rate card entry for ${providerKey}/${modelKey} (${cardSource} card)` };
  }

  const multiplier = resolveResolutionMultiplier(entry, resolution);
  if (multiplier == null) {
    return { usd: null, source: 'unavailable', detail: `no rate for resolution ${describeResolution(resolution)} on ${providerKey}/${modelKey}` };
  }

  let usd;
  if (kind === 'video' && Number.isFinite(Number(entry.usdPerSecond))) {
    const seconds = Number(durationSec);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return { usd: null, source: 'unavailable', detail: `durationSec is required to price ${providerKey}/${modelKey} (per-second rate)` };
    }
    usd = Number(entry.usdPerSecond) * seconds * multiplier;
  } else if (Number.isFinite(Number(entry.usdPerUnit))) {
    usd = Number(entry.usdPerUnit) * multiplier;
  } else {
    return { usd: null, source: 'unavailable', detail: `rate card entry for ${providerKey}/${modelKey} has no usable rate field for mediaKind '${kind}'` };
  }

  if (!Number.isFinite(usd) || usd <= 0) {
    return { usd: null, source: 'unavailable', detail: `computed rate for ${providerKey}/${modelKey} was not a positive finite number` };
  }

  return {
    usd: round6(usd),
    source: 'rate_card',
    detail: { provider: providerKey, model: modelKey, mediaKind: kind, cardSource, durationSec, resolution: describeResolution(resolution) },
  };
}
