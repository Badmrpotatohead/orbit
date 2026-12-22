// Community leaderboards and launch reports (sivants-api /boards, /launch).
//
// Unlike score and drift, these are not gated on sharing: the overall board
// and launch reports are the baseline tier any signed-in account can read.
// Category/language slices are contributor-tier; the server enforces that and
// answers 403 contributor_tier_required, which is passed through so the UI
// can explain the lock instead of reporting an outage.

import { resolveCorpusSivantsApiKey } from './benchmark-corpus-delivery.js';
import { CORPUS_LANGUAGES, CORPUS_PROMPT_CATEGORIES, EVERYDAY_SOURCES } from './benchmark-corpus-schema.js';

const DEFAULT_API_BASE_URL = 'https://api.sivants.com';
const REQUEST_TIMEOUT_MS = 10_000;

// `source` filters the board by where the rows came from (#8587): benchmark runs,
// everyday runs, or both. Left undefined it is not sent, so a call that does not
// ask for a source is byte-for-byte the request it was before.
export function corpusBoardQuery({ category = 'all', language = 'all', source } = {}) {
  const params = new URLSearchParams();
  if (source !== undefined) {
    if (!EVERYDAY_SOURCES.includes(source)) throw new TypeError('source is not a corpus source');
    params.set('source', source);
  }
  if (category !== 'all') {
    if (!CORPUS_PROMPT_CATEGORIES.includes(category)) throw new TypeError('category is not a corpus category');
    params.set('category', category);
  }
  if (language !== 'all') {
    if (!CORPUS_LANGUAGES.includes(language)) throw new TypeError('language is not a corpus language');
    params.set('language', language);
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

async function authenticatedGet(path, { fetchImpl, getApiKey, apiBaseUrl, timeoutMs, unavailable }) {
  let apiKey = null;
  try { apiKey = await getApiKey(); } catch { /* reported as unavailable */ }
  if (!apiKey || !apiKey.startsWith('sk_')) return { statusCode: 503, body: { error: unavailable } };
  const options = { headers: { Authorization: `Bearer ${apiKey}` } };
  if (typeof AbortSignal?.timeout === 'function') options.signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${apiBaseUrl}${path}`, options);
  } catch {
    return { statusCode: 502, body: { error: unavailable } };
  }
  let body = null;
  try { body = await response.json(); } catch { /* quiet protocol failure below */ }
  if (response.status === 403 && body?.error === 'contributor_tier_required') {
    return { statusCode: 403, body: { error: 'contributor_tier_required' } };
  }
  if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body)) {
    return { statusCode: 502, body: { error: unavailable } };
  }
  return { statusCode: 200, body };
}

export function fetchCorpusBoard({
  category = 'all',
  language = 'all',
  source,
  fetchImpl = globalThis.fetch,
  getApiKey = () => resolveCorpusSivantsApiKey({ fetchImpl }),
  apiBaseUrl = DEFAULT_API_BASE_URL,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const query = corpusBoardQuery({ category, language, source });
  return authenticatedGet(`/api/benchmark/corpus/boards${query}`, {
    fetchImpl, getApiKey, apiBaseUrl, timeoutMs, unavailable: 'community_boards_unavailable',
  });
}

export function fetchCorpusLaunch({
  fetchImpl = globalThis.fetch,
  getApiKey = () => resolveCorpusSivantsApiKey({ fetchImpl }),
  apiBaseUrl = DEFAULT_API_BASE_URL,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  return authenticatedGet('/api/benchmark/corpus/launch', {
    fetchImpl, getApiKey, apiBaseUrl, timeoutMs, unavailable: 'community_launch_unavailable',
  });
}
