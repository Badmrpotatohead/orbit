import { estimateRetainedBytes } from './byte-budget-lru.js';

export const AGENT_METADATA_MAX_BYTES = 64 * 1024;
export const AGENT_PROMPT_REFERENCE_MAX_CHARS = 160;

const TRANSPORT_OR_BUFFER_KEYS = new Set([
  '_child',
  '_codexStreamContext',
  '_codexLiveEventState',
  '_antigravityLiveEventState',
  '_laminarDone',
  '_laminarResolve',
  '_captureProxyCleanup',
]);

export function compactAgentPromptReference(value, fallback = '') {
  const firstLine = String(value || '').split(/\r?\n/, 1)[0].trim();
  const fallbackLine = String(fallback || '').split(/\r?\n/, 1)[0].trim();
  return (firstLine || fallbackLine).slice(0, AGENT_PROMPT_REFERENCE_MAX_CHARS);
}

/** Measure registry-owned metadata without counting PTY/output transport buffers. */
export function measureAgentMetadataBytes(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const metadata = {};
  for (const [key, value] of Object.entries(entry)) {
    if (TRANSPORT_OR_BUFFER_KEYS.has(key) || /(?:timer|callback)$/i.test(key) || typeof value === 'function') continue;
    metadata[key] = value;
  }
  return estimateRetainedBytes(metadata);
}
