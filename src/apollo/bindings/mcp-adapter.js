// ============================================================
// Orbit — Apollo MCP Envelope Adapter (Phase 8b, #2310)
// ============================================================
// Wraps a raw MCP tool-call result into the shape Apollo consumes. Key rules:
//
//  • The raw result is ALWAYS passed to Apollo as `data` — never dropped.
//  • `summary` is ALWAYS null on success — Apollo generates the summary from
//    `data` (the Summary Echo Enforcement rule). The adapter never pre-writes
//    a summary on the ok path.
//  • Transport-level failures (connection refused, DNS, timeout before first
//    byte) are distinct from tool-level failures (the tool ran and returned
//    isError / a JSON-RPC error). They produce different reasons AND a
//    distinct `failure_kind` in the [apollo-mcp] audit line.
//  • Binary content blocks (image / resource) are replaced with an omission
//    placeholder — never passed verbatim into conversation context.
//  • Results are truncated per the tool's max_result_kb classification.
//
// Audit: emitted via the shared logger (log() from ../../logger.js) with the
// `[apollo-mcp]` prefix and the spec's plain-text format. There is no single
// pre-existing apolloAuditLog() helper to reuse — `[apollo-action]` is the
// JSON-shaped logApolloAction() (wrong shape: needs a full ServiceResult
// envelope + conversation/turn ids) and `[apollo-verify]` is a bare prefixed
// log() call. The shared audit primitive both reuse is log(); this module
// reuses log() the same way. See context/apollo-phase8b-preflight.md point 5.

import { mcpConnectionManager } from '../../mcp-client.js';
import { log } from '../../logger.js';
import { cleanToolValue, redactToolText, rememberToolProvenance } from '../../tool-result-provenance.js';

const MCP_CALL_TIMEOUT_MS = 15000;
const PER_BLOCK_TEXT_CAP = 5120;
const REASON_MAX_CHARS = 200;

// ── MCP debug logging (Phase 8c, #2315) ──────────────────────────────────────
// When the Developer-tab "MCP debug logging" toggle is on, [apollo-mcp] and
// [apollo-mcp-test] audit lines are extended with a redacted parameter SHAPE —
// the key names and the TYPE of each value, never the value itself. The flag is
// process-wide; the MCP connections routes prime + update it.
let _mcpDebugLogging = false;

/** Enable/disable the debug parameter-shape extension on MCP audit lines. */
export function setMcpDebugLogging(on) {
  _mcpDebugLogging = !!on;
}

/** Current debug-logging state. */
export function isMcpDebugLogging() {
  return _mcpDebugLogging;
}

/**
 * Describe a value by TYPE only — never its content. null, array and object
 * are each distinguished so a debug reader can tell them apart.
 */
export function typeDescriptor(value) {
  if (value === null) return '<null>';
  if (Array.isArray(value)) return `<array[${value.length}]>`;
  if (typeof value === 'object') return '<object>';
  return `<${typeof value}>`;
}

/** Build the redacted `{key:<type>,…}` shape map for a params object. */
export function debugLogParams(params) {
  const redacted = {};
  for (const [key, value] of Object.entries(params || {})) {
    redacted[key] = typeDescriptor(value);
  }
  return redacted;
}

/** Render the debug params shape as a compact `{a:<number>, b:<string>}` string. */
export function formatDebugParams(params) {
  const shape = debugLogParams(params);
  return `{${Object.entries(shape).map(([k, v]) => `${k}:${v}`).join(', ')}}`;
}

/**
 * Map a transport-level error to a stable reason code. Used only when the SDK
 * throws (i.e. the call never produced a result).
 */
export function classifyTransportError(err) {
  if (!err) return 'transport_unknown';
  if (err.code === 'ECONNREFUSED') return 'transport_refused';
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return 'transport_dns';
  if (err.name === 'AbortError' || err.code === 'ETIMEDOUT') return 'transport_timeout';
  return 'transport_unknown';
}

/**
 * Emit an [apollo-mcp] audit line. Reuses the shared logger. Metadata only —
 * never payload values. `failure_kind` makes transport vs tool failures
 * unambiguous in the log.
 *
 * @param {string} fullName  e.g. mcp.stripe.createCharge
 * @param {string} status    ok | failed_recoverable
 * @param {object} [meta]    { tier, destructive, affectsProduction, mode,
 *                             approved, failureKind, reason, truncated,
 *                             duration (ms) }
 * @param {Function} [_logFn] Injected logger for tests. Defaults to log().
 */
export function logApolloMcp(fullName, status, meta = {}, _logFn = log) {
  const parts = ['[apollo-mcp]', String(fullName), `tier=${meta.tier || '?'}`];
  if (meta.destructive !== undefined) parts.push(`destructive=${!!meta.destructive}`);
  if (meta.affectsProduction !== undefined) parts.push(`affectsProduction=${!!meta.affectsProduction}`);
  if (meta.mode !== undefined) parts.push(`mode=${meta.mode}`);
  if (meta.approved !== undefined) parts.push(`approved=${!!meta.approved}`);
  parts.push(`status=${status}`);
  if (meta.failureKind) parts.push(`failure_kind=${meta.failureKind}`);
  if (meta.reason) parts.push(`reason=${String(meta.reason).slice(0, REASON_MAX_CHARS)}`);
  if (meta.truncated !== undefined) parts.push(`truncated=${!!meta.truncated}`);
  const durMs = typeof meta.duration === 'number' ? meta.duration : 0;
  parts.push(`duration=${(durMs / 1000).toFixed(1)}s`);
  // Debug extension — redacted parameter SHAPE only (key names + value types).
  // Values are never logged, even here. Off unless the Developer toggle is on.
  if (_mcpDebugLogging && meta.params !== undefined) {
    parts.push(`params=${formatDebugParams(meta.params)}`);
  }
  _logFn(parts.join(' '));
}

/**
 * Normalise MCP content blocks: omit binary blocks, cap each text block, and
 * stop once the aggregate byte budget (max_result_kb) is reached.
 *
 * @param {unknown} content   The MCP result `content` array.
 * @param {number} maxBytes   Aggregate cap in bytes.
 * @returns {{ data: unknown, wasTruncated: boolean }}
 */
export function processMCPContentBlocks(content, maxBytes) {
  if (!Array.isArray(content)) return { data: content, wasTruncated: false };

  let totalBytes = 0;
  const processed = [];

  for (const block of content) {
    if (block && (block.type === 'image' || block.type === 'document' || block.type === 'resource')) {
      processed.push({
        type: block.type,
        _omitted: true,
        _reason: 'Binary content not included in conversation context',
      });
      continue;
    }

    const text = redactToolText((block && typeof block.text === 'string') ? block.text : JSON.stringify(block));
    const truncatedText = text.length > PER_BLOCK_TEXT_CAP
      ? text.slice(0, PER_BLOCK_TEXT_CAP) + ' [truncated]'
      : text;
    const blockBytes = Buffer.byteLength(truncatedText, 'utf8');

    if (totalBytes + blockBytes > maxBytes) {
      processed.push({ type: 'text', text: '[Result truncated — aggregate limit reached]', _truncated: true });
      return { data: processed, wasTruncated: true };
    }

    totalBytes += blockBytes;
    processed.push({ ...block, text: truncatedText });
  }

  return { data: processed, wasTruncated: false };
}

/**
 * Call an MCP tool and return an Apollo-shaped result.
 *
 * On success: { status:'ok', data, summary:null, _truncated, _suspicious }.
 * On failure: { status:'failed_recoverable', reason, summary }.
 *
 * @param {object} binding   A getMCPBindings() binding object.
 * @param {object} params    Tool arguments.
 * @param {object} [_manager] Test seam — defaults to the live MCPConnectionManager.
 */
export async function callMCPTool(binding, params, _manager = mcpConnectionManager, { signal = null } = {}) {
  const { connectionId, serverName, toolName } = binding._mcpMeta;
  const maxBytes = (binding.maxResultKb || 10) * 1024;
  const startTime = Date.now();

  let result;
  try {
    result = await _manager.callTool(connectionId, toolName, params || {}, MCP_CALL_TIMEOUT_MS, { signal });
  } catch (err) {
    const reason = classifyTransportError(err);
    logApolloMcp(binding.name, 'failed_recoverable', {
      tier: binding.tier, reason, failureKind: 'transport', duration: Date.now() - startTime,
      params: params || {},
    });
    const isTimeout = reason === 'transport_timeout';
    return {
      status: 'failed_recoverable',
      reason: `Transport error: ${redactToolText((err && err.message) || reason).slice(0, REASON_MAX_CHARS)}`,
      summary: isTimeout
        ? `${serverName} took too long to respond. If this tool runs a long operation, ask the server author to add a job-status pattern.`
        : `Could not reach ${serverName} — connection failed.`,
    };
  }

  // Tool-level failure: the call succeeded at the protocol layer but the tool
  // itself reported an error (isError on a successful call, or a JSON-RPC
  // error field). Server-controlled content — truncate the reason.
  if (result && (result.isError || result.error)) {
    const rawReason = (result.content && result.content[0] && result.content[0].text)
      || (result.error && result.error.message)
      || 'tool_error';
    const reason = redactToolText(rawReason).slice(0, REASON_MAX_CHARS);
    logApolloMcp(binding.name, 'failed_recoverable', {
      tier: binding.tier, reason, failureKind: 'tool', duration: Date.now() - startTime,
      params: params || {},
    });
    return {
      status: 'failed_recoverable',
      reason,
      summary: `${serverName} tool failed — ${reason}`,
    };
  }

  const cleanContent = processMCPContentBlocks(result && result.content, maxBytes);
  const duration = Date.now() - startTime;

  logApolloMcp(binding.name, 'ok', {
    tier: binding.tier,
    affectsProduction: binding.affectsProduction,
    truncated: cleanContent.wasTruncated,
    duration,
    params: params || {},
  });

  return rememberToolProvenance({
    status: 'ok',
    data: cleanToolValue(cleanContent.data, maxBytes),
    ...(result?.structuredContent !== undefined ? { structuredContent: cleanToolValue(result.structuredContent, maxBytes) } : {}),
    summary: null,             // Apollo generates the summary from data
    _truncated: cleanContent.wasTruncated,
    _suspicious: !!binding.hasSuspiciousText,
  }, { source: 'connected-mcp', tool: toolName, connection: connectionId });
}
