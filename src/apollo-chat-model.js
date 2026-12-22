// Only the included interactive chat consumes this setting. Review and helpers
// retain their existing tier/default resolution.
export const APOLLO_CHAT_INCLUDED_MODELS = Object.freeze([
  { id: 'claude-haiku-5-5', provider: 'anthropic', displayName: 'Claude Haiku 5.5' },
  { id: 'gpt-6-luna', provider: 'openai', displayName: 'GPT-6 Luna' },
]);

export function resolveIncludedApolloChatModel(config = {}) {
  const selected = APOLLO_CHAT_INCLUDED_MODELS.find(m => m.id === config.settings?.apolloChatIncludedModel)
    || APOLLO_CHAT_INCLUDED_MODELS[0];
  return { ...selected, model: selected.id, source: 'included', ...(selected.provider === 'anthropic' ? { thinking: { type: 'disabled' } } : {}) };
}

const APOLLO_CHAT_QUOTA_PATTERN = /individual quota reached|enable overages|usage limit reached|exhausted your capacity|quota exceeded|out of (?:quota|credits)|insufficient[_ ]?quota|resource[_ ]?exhausted/i;

export function isApolloChatUsageCapResponse(status, body) {
  const detail = typeof body === 'string' ? body : JSON.stringify(body || {});
  return status === 402 || status === 429 || APOLLO_CHAT_QUOTA_PATTERN.test(detail);
}

export function createApolloChatUsageCapError(status, body) {
  const err = new Error('Apollo\u2019s included usage is paused for now. It will resume automatically when your allowance refreshes. You can keep using the rest of Orbit, or add your own API key in Vault.');
  err.name = 'ApolloChatUsageCapError';
  err.code = 'APOLLO_CHAT_ROLLING_CAP';
  err.status = status;
  err.userFacing = true;
  err.paused = true;
  err.proxyDetail = typeof body === 'string' ? body : body?.error;
  return err;
}

export function shouldFallbackIncludedHaiku({ provider, model, included, error, signal }) {
  if (!included || provider !== 'anthropic' || model !== 'claude-haiku-5-5' || signal?.aborted) return false;
  if (error?.name === 'AbortError' || /AUTHORIZATION|CANCEL|REFUSAL|CREDIT|SPEND|SESSION|APOLLO_CHAT_ROLLING_CAP/.test(error?.code || '')) return false;
  if ([401, 402, 403, 429].includes(error?.status)) return false;
  return error?.code === 'APOLLO_PROXY_MALFORMED' || error?.name === 'TimeoutError'
    || error?.name === 'AnthropicProxyError' || error?.retryable === true || error?.status >= 500;
}
