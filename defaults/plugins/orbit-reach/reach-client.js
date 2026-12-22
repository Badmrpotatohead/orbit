'use strict';

// Minimal JSON-RPC client for Reach's MCP endpoint (POST <base>/api/mcp).
// Reach authenticates an org API key ("dk_…") as a Bearer token and answers
// tools/call with { result: { structuredContent, content, isError } }.

const { randomUUID } = require('node:crypto');

const DEFAULT_BASE_URL = 'https://www.studioanchor.app';
const REQUEST_TIMEOUT_MS = 20_000;

class ReachError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = 'ReachError';
    this.status = status;
    this.code = code;
  }
}

function normalizeBaseUrl(raw) {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_BASE_URL;
  let url;
  try { url = new URL(value); } catch { throw new ReachError(`Invalid Reach address: ${value}`); }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new ReachError('The Reach address must use https.');
  }
  return url.origin;
}

/** Parse a JSON body, or the last `data:` frame of an SSE body. */
function parseRpcBody(text, contentType) {
  if (String(contentType || '').includes('text/event-stream')) {
    const frames = text.split(/\r?\n/).filter((line) => line.startsWith('data:'));
    const last = frames.length ? frames[frames.length - 1].slice(5).trim() : '';
    return last ? JSON.parse(last) : null;
  }
  return text ? JSON.parse(text) : null;
}

/** Pull the tool's data object out of an MCP tools/call result. */
function unwrapToolResult(result) {
  if (!result || typeof result !== 'object') return result;
  const text = Array.isArray(result.content)
    ? result.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n')
    : '';
  if (result.isError) {
    throw new ReachError(text.replace(/^Error:\s*/, '') || 'Reach reported an error.');
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  try { return JSON.parse(text); } catch { return { text }; }
}

/**
 * Call one Reach MCP tool. Resolves with the tool's data object; rejects with
 * a ReachError carrying a message fit to show an agent or a person.
 */
async function callReachTool({ apiKey, baseUrl, fetchImpl = globalThis.fetch }, name, args = {}) {
  if (!apiKey) throw new ReachError('Reach is not connected. Add a Reach Orbit key in the Reach panel.');
  const origin = normalizeBaseUrl(baseUrl);
  const id = randomUUID();
  let res;
  try {
    res = await fetchImpl(`${origin}/api/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new ReachError(`Reach did not answer within ${REQUEST_TIMEOUT_MS / 1000}s.`);
    }
    throw new ReachError(`Could not reach Reach: ${err && err.message ? err.message : err}`);
  }

  const text = await res.text().catch(() => '');
  if (res.status === 401) {
    throw new ReachError('Reach rejected the API key. In Reach, open Settings → API → Connect Orbit, create a new Orbit key, and reconnect.', { status: 401 });
  }
  let body = null;
  try { body = parseRpcBody(text, res.headers.get('content-type')); } catch { body = null; }
  if (body && body.error) {
    const data = body.error.data || {};
    throw new ReachError(body.error.message || 'Reach returned an error.', { status: res.status, code: data.code || null });
  }
  if (!res.ok) {
    throw new ReachError(`Reach HTTP ${res.status}: ${text.slice(0, 300)}`, { status: res.status });
  }
  if (!body || body.result === undefined) throw new ReachError('Reach returned an empty response.');
  return unwrapToolResult(body.result);
}

module.exports = {
  DEFAULT_BASE_URL,
  ReachError,
  callReachTool,
  normalizeBaseUrl,
  parseRpcBody,
  unwrapToolResult,
};
