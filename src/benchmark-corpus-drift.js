import { getSecret } from './vault.js';

const DEFAULT_API_BASE_URL = 'https://api.sivants.com';
const REQUEST_TIMEOUT_MS = 10_000;

export async function fetchCorpusDrift({
  fetchImpl = globalThis.fetch,
  getSecretFn = getSecret,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let apiKey = null;
  try { apiKey = getSecretFn('sivants-api-key') || null; } catch { /* reported as unavailable */ }
  if (!apiKey || !apiKey.startsWith('sk_')) {
    return { statusCode: 503, body: { error: 'community_trends_unavailable' } };
  }
  const options = { headers: { Authorization: `Bearer ${apiKey}` } };
  if (typeof AbortSignal?.timeout === 'function') options.signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    // include=review opts in to completeness/quality (corpus schema v2).
    response = await fetchImpl(`${apiBaseUrl}/api/benchmark/corpus/drift?include=review`, options);
  } catch {
    return { statusCode: 502, body: { error: 'community_trends_unavailable' } };
  }
  let body = null;
  try { body = await response.json(); } catch { /* quiet protocol failure below */ }
  if (response.status === 403 && body?.error === 'contributor_tier_required') {
    return { statusCode: 403, body: { error: 'contributor_tier_required' } };
  }
  if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body)) {
    return { statusCode: 502, body: { error: 'community_trends_unavailable' } };
  }
  return { statusCode: 200, body };
}
