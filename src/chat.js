// ============================================================
// Orbit — AI Provider Adapter Layer + POST /chat SSE endpoint
// ============================================================
// Supports 4 providers: anthropic, openai, google, local
// Agentic tool loop: AI can call any Orbit tool mid-conversation

import { buildSystemPrompt, appendMemoryItems } from './context-builder.js';
import { formatToolsForProvider, createToolExecutor } from './tools.js';
import { addExternalTurnTools, resolveTurnToolCalls, resolveApolloRequestedProject, APOLLO_EXECUTION_INSTRUCTIONS } from './apollo/turn-tools.js';
import { APOLLO_TOOL_DISPATCH_TIMEOUT_MS } from './apollo/agent-tool-defs.js';
import { APOLLO_MODEL_FACING_TOOL_NAMES } from './apollo/apollo-tool-schema.js';
import { apolloPromptBreakdown } from './apollo/prompt-metrics.js';
import {
  hasXmlToolCallMarkup,
  normalizeAnthropicToolCalls,
  normalizeApolloToolCalls,
  normalizeGeminiToolCalls,
  normalizeOpenAiToolCalls,
  normalizeXmlToolCalls,
} from './apollo/tool-call-normalizer.js';
import { canSendMessage, calculateCost, deductCredits, getBalance, isByok } from './credits.js';
import { queuePrompt } from './prompt.js';
import { loadConfig, saveConfig, getSivantsModel, ORBIT_LUNA_MODEL } from './config.js';
import { resolveOrbitPort } from './orbit-port.js';
import { isGuidedOnboardingEngaged } from './apollo/onboarding-state.js';
import { latestApolloUserAnswerText } from './apollo/guided-answer-input.js';
import { resolveGuidedOnboardingChatRoute, buildOnboardingTurnFailureCopy } from './apollo/onboarding-model-routing.js';
import { resolveApiUsageBillingSource } from './api-usage-recorder.js';
import { mcpConnectionManager } from './mcp-client.js';
import { getMCPBindings } from './apollo/bindings/mcp-registry.js';
import { getProviderApiKey } from './provider-key-aliases.js';
import { AI_ACCESS_REQUIRED, getAiAccessGate } from './ai-access-gate.js';
import { buildProviderRequestBody, convertProviderMessages } from './provider-message-format.js';
import { cleanToolValue, getToolProvenance, modelToolText, nativeToolBlocks, normalizeToolHistory, redactToolText, rememberToolProvenance, toolData, toolProvenance, toolResultTextValue, toolTextContent } from './tool-result-provenance.js';
import { GOOGLE_BYOK_MODELS } from './apollo-model-catalog.js';
import { canonicalModelId as canonicalRegistryModelId, isRetiredModel, retiredModelNotice } from './model-registry.js';
import { resolveIncludedApolloChatModel, shouldFallbackIncludedHaiku } from './apollo-chat-model.js';
import {
  finalizeLiveApolloOnboardingTurnTrace,
  updateLiveApolloOnboardingSseTrace,
} from './apollo/onboarding-live-trace.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

// Thrown when a bounded network read exceeds its time budget. `.name` is
// 'TimeoutError' so streaming adapters route it through their existing catch
// to onError (never onDone), and classifyToolFailure tags it crashed_timed_out.
// Node here is v24 (>= 20.3) — AbortSignal.timeout / AbortSignal.any used directly.
class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

// ── Constants ─────────────────────────────────────────────────

export const CHAT_SSE_WATCHDOG_TIMEOUT_MS = 90_000;
export const CHAT_MODEL_HARD_TIMEOUT_MS = 5 * 60_000;

export function chatWatchdogReason({ now = Date.now(), lastSendAt, modelRequestStartedAt = null }) {
  if (modelRequestStartedAt != null) {
    return now - modelRequestStartedAt >= CHAT_MODEL_HARD_TIMEOUT_MS ? 'hard_ceiling' : null;
  }
  return now - lastSendAt >= CHAT_SSE_WATCHDOG_TIMEOUT_MS ? 'stall' : null;
}
// Legacy fallback only. The apollo_chat DeepSeek dispatch model is resolved per
// request from the tier resolution (see resolveApolloChatDeepseekDispatch); this
// constant is used only when no resolved model is available.
const DEEPSEEK_CHAT_MODEL = 'deepseek-v4-pro';
// Models that route through the Sivants-managed DeepSeek proxy. Used to decide
// whether an apollo_chat turn should dispatch to DeepSeek at all — a Gemini
// tier model (e.g. gemini-3.1-flash-lite) must NOT be hijacked to DeepSeek.
const DEEPSEEK_CHAT_MODELS = Object.freeze([
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
  'deepseek-v4-pro',
  'deepseek-chat',
  'deepseek-reasoner',
]);
export function isDeepseekModel(model) {
  return DEEPSEEK_CHAT_MODELS.includes(String(model || '').trim());
}

function canonicalDeepseekChatModel(model) {
  const requested = String(model || '').trim();
  return isDeepseekModel(requested) ? canonicalRegistryModelId('deepseek', requested) : requested;
}

// #4732 — Decide whether an apollo_chat turn dispatches through the Sivants
// DeepSeek proxy, and with which model. The bug this fixes: apollo_chat's tier
// resolution (model_resolution log) can correctly resolve to Flash-Lite, but the
// old code forced every dispatcher-enabled turn to DEEPSEEK_CHAT_MODEL
// (deepseek-v4-pro) regardless. The dispatch model must MATCH the resolved tier.
//
// Two legitimate DeepSeek paths:
//   1. deepseekSivantsManaged — the user explicitly picked a DeepSeek model in
//      the Apollo model selector. Honor their exact pick.
//   2. dispatcher-enabled default — only route to DeepSeek when the resolved
//      apollo_chat model is itself a DeepSeek model. When the resolved tier is a
//      Gemini model, stay on the Gemini path so the outbound call matches.
export function resolveApolloChatDeepseekDispatch({
  apollo = false,
  provider = null,
  deepseekSivantsManaged = false,
  dispatcherEnabled = false,
  resolvedApolloChatModel = null,
  requestedModel = null,
} = {}) {
  if (deepseekSivantsManaged) {
    const requested = String(requestedModel || '').trim();
    const model = isDeepseekModel(requested)
      ? canonicalDeepseekChatModel(requested)
      : (isDeepseekModel(resolvedApolloChatModel) ? canonicalDeepseekChatModel(resolvedApolloChatModel) : DEEPSEEK_CHAT_MODEL);
    return { useDeepseek: true, deepseekModel: model };
  }
  if (apollo && provider === 'google' && dispatcherEnabled && isDeepseekModel(resolvedApolloChatModel)) {
    return { useDeepseek: true, deepseekModel: canonicalDeepseekChatModel(resolvedApolloChatModel) };
  }
  return { useDeepseek: false, deepseekModel: null };
}
// ── Sivants-covered OpenAI transport (#6987) ────────────────────────────────
// GPT-5.6 Luna is Sivants' own covered model and APOLLO_DEFAULT_MODEL. Until now
// this file carried covered transport for exactly two providers — 'google' (JWT ->
// /flash/proxy) and Sivants-managed 'deepseek' — so an 'openai' turn fell straight
// through to getProviderApiKey() and a keyless user was told to put an "openai"
// secret in the Vault for the model the picker had just labelled "Included in
// Sivants subscription". The transport for it already existed (server.js
// callOpenAiSivants -> api.sivants.com/ai/llm-proxy, with the spend gate and usage
// settlement already inside it); it had simply never been wired to this route.
//
// Membership here means "Sivants carries this OpenAI model", NOT "this model is
// supported". A model absent from this set keeps its existing BYOK behaviour
// untouched — a user on gpt-4o with their own key never enters the covered path.
const SIVANTS_COVERED_OPENAI_MODELS = new Set(['gpt-6-luna', 'gpt-5.6-luna']);
export function isSivantsCoveredOpenAiModel(model) {
  return SIVANTS_COVERED_OPENAI_MODELS.has(String(model || '').trim());
}

/**
 * Decide how one Apollo 'openai' turn is carried.
 *
 * Mirrors the google adapter exactly: a present Sivants JWT wins and the turn goes
 * to the covered proxy; with no JWT the turn keeps whatever BYOK behaviour it had.
 * `applies:false` means this turn is none of our business — a non-Apollo caller, a
 * non-openai provider, or an OpenAI model Sivants does not carry — and the caller
 * must leave its existing key resolution completely alone.
 */
export function resolveCoveredOpenAiRoute({
  apollo = false,
  provider = null,
  model = null,
  hasSivantsSession = false,
  hasByokKey = false,
} = {}) {
  const isOpenAi = String(provider || '').trim().toLowerCase() === 'openai';
  if (apollo !== true || !isOpenAi || !isSivantsCoveredOpenAiModel(model)) {
    return { applies: false, covered: false, needsKey: false, reason: 'not-covered-openai-turn' };
  }
  if (hasSivantsSession) {
    return { applies: true, covered: true, needsKey: false, reason: 'sivants-covered' };
  }
  // No session: this is the ordinary BYOK path, unchanged. needsKey only reports
  // that there is nothing left to run the turn with.
  return { applies: true, covered: false, needsKey: !hasByokKey, reason: hasByokKey ? 'byok' : 'no-session-no-key' };
}

/**
 * Whether Apollo's [ACTION:...] tool surface is live for this turn.
 *
 * The predicate is coveredness, NOT Google. Written as `provider === 'google'` it
 * silently switched Apollo's entire tool surface off for any turn that was not
 * literally Gemini — which is what made "queue a prompt" produce a reply and no
 * action on the covered Luna default. BYOK Google keeps its actions (it always had
 * them); the DeepSeek dispatch opts out because it runs its own loop.
 */
export function resolveApolloActionsEnabled({
  apollo = false,
  coveredSivantsTurn = false,
  provider = null,
  deepseekChatEnabled = false,
  guidedQuestionRail = false,
} = {}) {
  if (apollo !== true) return false;
  if (deepseekChatEnabled || guidedQuestionRail) return false;
  return coveredSivantsTurn === true || String(provider || '').trim().toLowerCase() === 'google';
}

// One covered-OpenAI turn, shaped exactly like callGoogleOnce's proxy return so
// every downstream caller (tool execution, appendToolMessages, the action stream)
// cannot tell the two covered transports apart.
//
// The spend gate is NOT re-asserted here and usage is NOT recorded here. Both
// already have exactly one owner: spendGate.assertSivantsSpendAllowed + gate.settle
// live inside the injected callOpenAiSivants, and the /chat agentic loop's existing
// _recordApiUsage call (which already handles provider 'openai') writes the
// api_usage row. Duplicating either would double-charge a credits product.
async function callOpenAiSivantsOnce({ callOpenAiSivantsFn, messages, tools, model, systemPrompt, signal, callType = 'apollo_chat', toolChoice = 'auto', continuation = null }) {
  if (typeof callOpenAiSivantsFn !== 'function') {
    throw new Error('The Sivants-covered OpenAI transport is unavailable.');
  }
  const geminiBody = {
    contents: messages,
    ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
    generationConfig: { maxOutputTokens: 8192 },
    ...(tools?.length ? { tools, toolConfig: { functionCallingConfig: { mode: toolChoice === 'required' ? 'ANY' : 'AUTO' } } } : {}),
  };
  console.log(`[apollo] proxy request path=/ai/llm-proxy provider=${model.startsWith('claude') ? 'anthropic' : 'openai'} stream=false model=${model} tools=${tools?.[0]?.functionDeclarations?.length || 0}`);
  const data = await callOpenAiSivantsFn(model, geminiBody, { signal, callType, continuation });
  const rawContent = data?.candidates?.[0]?.content || { parts: [] };
  const parts = rawContent.parts || [];
  const text = parts.filter(p => p.text).map(p => p.text).join('');
  const toolCalls = normalizeGeminiToolCalls(parts);
  const usage = {
    input:  data?.usageMetadata?.promptTokenCount     || 0,
    output: data?.usageMetadata?.candidatesTokenCount || 0,
    cached: data?.usageMetadata?.cachedContentTokenCount || 0,
    cacheCreation: data?.usageMetadata?.cacheCreationInputTokens || 0,
  };
  return { text, toolCalls, usage, continuation: data?.continuation, covered: data?.covered === true, modelUsed: data?.modelUsed, malformed: data?.malformed === true, _raw: { content: rawContent } };
}

const FAKE_STREAM_CHUNK_MS = 20;

export const EXTRACTION_MODELS = {
  anthropic: 'claude-haiku-5-5',
  openai:    'gpt-4o-mini',
  google:    GOOGLE_BYOK_MODELS[0].id,
  local:     null,
};

// Default model per provider used when no model is specified in the request.
export const PROVIDER_DEFAULTS = {
  anthropic: 'claude-sonnet-5',
  openai:    'gpt-4o',
  google:    GOOGLE_BYOK_MODELS[0].id,
  local:     'llama3',
};

// ── External MCP tool injection (prompt #2591, audit #2586) ──
// Cap total external MCP declarations per Apollo Gemini session. Audit-1476
// showed Gemini's function-calling reliability degrades past ~50 tools.
const MAX_EXTERNAL_MCP_TOOLS = 50;
const MCP_DISCOVERY_TIMEOUT_MS = 5_000;
const APOLLO_TOOL_LIFECYCLE_LOG = join(process.cwd(), '.orbit', 'apollo-tool-lifecycle.jsonl');
const APOLLO_TOOL_LIFECYCLE_MAX_BYTES = 5 * 1024 * 1024;
const APOLLO_TOOL_LIFECYCLE_KEEP_BYTES = 2 * 1024 * 1024;

// Minimal local mirror of sanitizeSchemaForGemini from tools.js. Kept here so
// chat.js can sanitise external MCP schemas without modifying tools.js
// (prompt #2591 §7 — sanitiser is not exported from tools.js).
function _sanitizeMcpSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(_sanitizeMcpSchemaForGemini);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && Array.isArray(value)) {
      out[key] = value.find((t) => t !== 'null') ?? 'string';
    } else if (value && typeof value === 'object') {
      out[key] = _sanitizeMcpSchemaForGemini(value);
    } else {
      out[key] = value;
    }
  }
  if (out.type === 'array') {
    const items = out.items;
    const hasTypeInfo = items && typeof items === 'object' &&
      ('type' in items || 'anyOf' in items || 'oneOf' in items || '$ref' in items);
    if (!hasTypeInfo) out.items = { type: 'string' };
  }
  return out;
}

/**
 * Enumerate enabled external MCP tools for the current Apollo Gemini session
 * and return Gemini functionDeclaration objects using the canonical
 * mcp.<server>.<tool> namespace.
 *
 * Policy gates rely on getMCPBindings()'s JOIN: it already requires enabled=1,
 * classified=1, status='connected', not-deleted, and scope match (global or
 * project). Dispatch still goes through /api/apollo/tool-call so destructive,
 * production, and unclassified tools cannot bypass confirmation.
 */
export async function _enumerateExternalMcpTools({ projectSlug, sessionId, signal }, { getBindings = getMCPBindings, manager = mcpConnectionManager } = {}) {
  let bindings = [];
  try {
    bindings = getBindings(projectSlug || null, sessionId || null);
  } catch (err) {
    console.warn('[apollo:mcp-inject] getMCPBindings failed:', err.message);
    return [];
  }
  if (!Array.isArray(bindings) || bindings.length === 0) return [];

  // Group by connection so we probe each live connection at most once.
  const connectionIds = new Set();
  for (const b of bindings) {
    const cid = b._mcpMeta?.connectionId;
    if (cid) connectionIds.add(cid);
  }

  // Per-connection liveness probe with a 5s budget. The DB status column can
  // drift from in-memory manager state; getStatus() is authoritative.
  // discoverTools() is called as a responsiveness check — its return value is
  // discarded because the tool schemas come from the persisted mcp_tools table
  // (populated by prior discoveries) joined through getMCPBindings.
  const liveConnectionIds = new Set();
  await Promise.allSettled(
    [...connectionIds].map(async (cid) => {
      let timeout;
      try {
        const status = manager.getStatus(cid);
        if (status?.status !== 'connected') return;
        const probePromise = manager.discoverTools(cid);
        const timeoutPromise = new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`discoverTools timed out after ${MCP_DISCOVERY_TIMEOUT_MS}ms`)),
            MCP_DISCOVERY_TIMEOUT_MS,
          );
        });
        await Promise.race([probePromise, timeoutPromise]);
        liveConnectionIds.add(cid);
      } catch (err) {
        console.warn(`[apollo:mcp-inject] connection ${cid} skipped: ${err.message}`);
      } finally {
        clearTimeout(timeout);
      }
    }),
  );

  const eligible = bindings.filter((b) => liveConnectionIds.has(b._mcpMeta?.connectionId));
  // Stable ordering by server name so the 50-tool cap drops the same tail
  // across sessions until activity-based prioritisation is added.
  eligible.sort((a, b) => {
    const an = String(a._mcpMeta?.serverName || '');
    const bn = String(b._mcpMeta?.serverName || '');
    if (an !== bn) return an.localeCompare(bn);
    return String(a._mcpMeta?.toolName || '').localeCompare(String(b._mcpMeta?.toolName || ''));
  });

  const declarations = [];
  const usedNames = new Set();

  for (const b of eligible) {
    if (signal?.aborted) break;
    if (declarations.length >= MAX_EXTERNAL_MCP_TOOLS) {
      console.warn(`[apollo:mcp-inject] cap hit at ${MAX_EXTERNAL_MCP_TOOLS} external MCP tools — dropping remainder`);
      break;
    }
    const meta = b._mcpMeta || {};
    const geminiName = b.name;
    if (!geminiName || usedNames.has(geminiName)) continue;
    usedNames.add(geminiName);

    let parameters = {};
    try {
      const raw = b.parameterSchema && typeof b.parameterSchema === 'object' ? b.parameterSchema : {};
      parameters = _sanitizeMcpSchemaForGemini(raw) || {};
    } catch (err) {
      console.warn(`[apollo:mcp-inject] schema sanitisation failed for ${geminiName}: ${err.message}`);
      parameters = {};
    }
    if (!parameters || typeof parameters !== 'object') parameters = {};
    if (!parameters.type) parameters.type = 'object';
    if (parameters.type === 'object' && !parameters.properties) parameters.properties = {};

    const description = String(b.description || `${meta.serverName || ''} MCP tool ${meta.toolName || ''}`).slice(0, 1024);

    declarations.push(rememberToolProvenance({
      name: geminiName,
      description,
      parameters,
    }, { source: 'connected-mcp', tool: b.name, connection: meta.connectionId == null ? undefined : String(meta.connectionId) }));
  }

  return declarations;
}

const MEMORY_EXTRACTION_PROMPT = `You are a memory extractor. Given a conversation, extract concise facts worth remembering for future sessions.

Rules:
- Only extract facts that are DURABLE — user preferences, decisions, constraints, technology choices, project goals
- Do NOT extract ephemeral details (current error states, debugging steps, code snippets)
- Format as a bullet list starting with "- "
- If nothing worth saving, respond with exactly: NONE
- Maximum 5 bullets per response

Conversation to analyze:`;

const MAX_TOOL_ITERATIONS = 25;
const MAX_ACTION_BUFFER = 1000;

function hasVisibleAssistantOutput(text) {
  return /\S/u.test(String(text || ''));
}

const APOLLO_ACTION_ANNOUNCEMENT = /\b(?:i(?:'|’)ll|i will|let me|checking|looking)(?:\s+\w+){0,5}\s+(?:check|look|inspect|verify|pull|fetch|find)\b/i;
const APOLLO_LIVE_STATE_QUESTION = /\b(?:deploy(?:ment)?s?|builds?|errors?|logs?|queue|running|status|sentry|vercel|railway|github|relay)\b/i;

export function shouldRequireApolloToolCall({ apollo = false, userText = '', responseText = '', toolCalls = [], alreadyRequired = false } = {}) {
  if (!apollo || alreadyRequired || (Array.isArray(toolCalls) && toolCalls.length > 0)) return false;
  return APOLLO_ACTION_ANNOUNCEMENT.test(String(responseText || ''))
    || (/[?]/.test(String(userText || '')) && APOLLO_LIVE_STATE_QUESTION.test(String(userText || '')));
}

function createApolloChatTrace({ conversationId, project, provider, model }) {
  return {
    turnId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    conversationId: conversationId || project || 'apollo',
    project: project || null,
    provider,
    model: model || null,
    toolCount: 0,
    chunkCount: 0,
    toolUseCount: 0,
    hasVisibleAssistantOutput: false,
    state: 'running',
  };
}

function updateApolloChatTrace(trace, evt) {
  if (!trace || !evt) return;
  if (evt.type === 'chunk') {
    trace.chunkCount += 1;
    if (hasVisibleAssistantOutput(evt.text)) trace.hasVisibleAssistantOutput = true;
  } else if (evt.type === 'tool_use' || evt.type === 'mcp_tool_use') {
    trace.toolUseCount += 1;
  } else if (evt.type === 'done') {
    trace.state = 'done';
  } else if (evt.type === 'error') {
    trace.state = 'error';
  }
}

function _stringifyForPrompt(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function classifyToolFailure(result, { responseStatus = null } = {}) {
  const confirmationGate = isToolConfirmationGate(result);
  const rawText = _stringifyForPrompt(result || {});
  const nested = result && typeof result.result === 'object' && result.result !== null ? result.result : null;
  const statusText = typeof result?.status === 'string' ? result.status : null;
  const nestedStatusText = typeof nested?.status === 'string' ? nested.status : null;
  const messageText = [
    result?.summary,
    result?.message,
    result?.reason,
    result?.error,
    nested?.summary,
    nested?.message,
    nested?.reason,
    nested?.error,
    rawText,
  ].filter(Boolean).join(' ');

  const authRejected = !!(
    responseStatus === 401 ||
    responseStatus === 403 ||
    result?.authorization_required === true ||
    result?.auth_required === true ||
    nested?.authorization_required === true ||
    nested?.auth_required === true ||
    /\b(?:unauthori[sz]ed|forbidden|permission denied|auth(?:entication)? required|sign in|required to sign in|login required)\b/i.test(messageText)
  );

  const failedRecoverable = !!(
    statusText === 'failed_recoverable' ||
    nestedStatusText === 'failed_recoverable' ||
    result?.recoverable === true ||
    result?.blocked === true ||
    nested?.recoverable === true ||
    nested?.blocked === true ||
    result?.ok === false ||
    nested?.ok === false ||
    result?.error === true ||
    nested?.error === true ||
    (typeof result?.error === 'string' && !confirmationGate && !authRejected)
  );

  const crashedOrTimedOut = !!(
    responseStatus === 408 ||
    responseStatus === 504 ||
    /\b(?:timed? out|timeout|AbortError|ETIMEDOUT|ECONNRESET|socket hang up|network error|connection reset)\b/i.test(messageText)
  );

  const kind = confirmationGate
    ? 'confirmation_gate'
    : authRejected
      ? 'authorization_required'
      : crashedOrTimedOut
        ? 'crashed_timed_out'
        : failedRecoverable
          ? 'failed_recoverable'
          : null;

  if (!kind) return null;

  const guidance = kind === 'confirmation_gate'
    ? 'Do not retry this action. Wait for confirmation or choose a non-blocked alternative.'
    : kind === 'authorization_required'
      ? 'Do not retry this action. Ask the user to re-authenticate or choose a different path.'
      : 'Do not retry the same blocked call. Switch to an alternative step and explain the limitation.';

  return {
    kind,
    retryable: false,
    message: (result?.summary || result?.message || result?.reason || result?.error || nested?.summary || nested?.message || nested?.reason || nested?.error || rawText || 'Tool call failed.'),
    guidance,
    rawText,
  };
}

export function isToolConfirmationGate(result) {
  const nested = result && typeof result.result === 'object' && result.result !== null ? result.result : null;
  const statusText = typeof result?.status === 'string' ? result.status : null;
  const nestedStatusText = typeof nested?.status === 'string' ? nested.status : null;
  return !!(
    result?.confirmation_required === true ||
    result?.user_confirmation_required === true ||
    result?.approvalId ||
    result?.deferred === true ||
    statusText === 'pending_approval' ||
    nested?.confirmation_required === true ||
    nested?.user_confirmation_required === true ||
    nested?.approvalId ||
    nested?.deferred === true ||
    nestedStatusText === 'pending_approval'
  );
}

function _formatToolResultForModel(result, failure) {
  if (!failure) return _stringifyForPrompt(cleanToolValue(result));
  return JSON.stringify({
    ok: false,
    status: failure.kind,
    retryable: false,
    message: cleanToolValue(failure.message),
    guidance: failure.guidance,
    result: cleanToolValue(result),
  }, null, 2);
}

function _safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ unserializable: true });
  }
}

function _byteCount(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : _safeJsonStringify(value), 'utf8');
}

function _redactToolText(text, limit = 4000) {
  const redacted = redactToolText(text);
  return redacted.length > limit ? `${redacted.slice(0, limit)}...[truncated]` : redacted;
}

function _boundedToolFailurePayload({ toolName, toolCallId, errorKind, message, result = null }) {
  const safeMessage = _redactToolText(message || 'Tool call failed.', 800);
  const payload = {
    ok: false,
    toolName,
    toolCallId,
    errorKind,
    message: safeMessage,
    userMessage: `I tried to inspect ${toolName}, but the tool ${errorKind === 'timed_out' ? 'timed out' : 'failed'}. I do not have that result.`,
  };
  if (result !== null && result !== undefined) {
    payload.result = _redactToolText(_stringifyForPrompt(toolResultTextValue(result)), 1600);
  }
  return payload;
}

function _trimApolloToolLifecycleLog() {
  try {
    const size = statSync(APOLLO_TOOL_LIFECYCLE_LOG).size;
    if (size <= APOLLO_TOOL_LIFECYCLE_MAX_BYTES) return;
    const raw = readFileSync(APOLLO_TOOL_LIFECYCLE_LOG, 'utf8');
    writeFileSync(APOLLO_TOOL_LIFECYCLE_LOG, raw.slice(-APOLLO_TOOL_LIFECYCLE_KEEP_BYTES), 'utf8');
  } catch {
    // Best-effort retention only; lifecycle writes should never break chat.
  }
}

function _recordApolloToolLifecycle(record, state, patch = {}) {
  if (!record) return;
  const now = new Date().toISOString();
  Object.assign(record, patch, { terminalState: state, updatedAt: now });
  if (!record.timestamps) record.timestamps = {};
  record.timestamps[state] = now;
  const event = {
    type: 'apollo_tool_lifecycle',
    state,
    ...record,
  };
  try {
    mkdirSync(resolve(process.cwd(), '.orbit'), { recursive: true });
    _trimApolloToolLifecycleLog();
    appendFileSync(APOLLO_TOOL_LIFECYCLE_LOG, `${_safeJsonStringify(event)}\n`, 'utf8');
  } catch (err) {
    console.warn('[apollo:tool-lifecycle] write failed:', err?.message || err);
  }
  console.log('[apollo:tool-lifecycle]', _safeJsonStringify({
    state,
    conversationId: record.conversationId,
    assistantTurnId: record.assistantTurnId,
    toolCallId: record.toolCallId,
    toolName: record.toolName,
    dispatchId: record.dispatchId,
    provider: record.provider,
    model: record.model,
    terminalState: record.terminalState,
  }));
}

function _createApolloToolLifecycleRecord({ conversationId, assistantTurnId, toolCall, provider, model }) {
  const now = new Date().toISOString();
  return {
    conversationId: conversationId || 'apollo',
    assistantTurnId: assistantTurnId || null,
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    dispatchId: `${assistantTurnId || 'turn'}:${toolCall.id}:${Math.random().toString(36).slice(2, 8)}`,
    provider,
    model,
    normalizedCallFormat: {
      id: toolCall.id,
      name: toolCall.name,
      input: toolCall.input || {},
    },
    timestamps: { requested: now },
    byteCounts: {
      input: _byteCount(toolCall.input || {}),
      result: 0,
    },
    truncationStatus: {
      input: false,
      result: false,
    },
    terminalState: 'requested',
    createdAt: now,
    updatedAt: now,
  };
}

function _stateForToolFailure(failure) {
  if (!failure) return 'failure_captured';
  if (failure.kind === 'crashed_timed_out') return 'timed_out';
  if (failure.kind === 'authorization_required') return 'blocked';
  return 'failure_captured';
}

function _pushProviderMessage(messages, provider, text) {
  if (!text) return messages;
  if (provider === 'anthropic') {
    return [...messages, { role: 'user', content: [{ type: 'text', text }] }];
  }
  if (provider === 'google') {
    return [...messages, { role: 'user', parts: [{ text }] }];
  }
  return [...messages, { role: 'user', content: text }];
}

export async function executeApolloToolCallsAllSettled({
  toolCalls,
  send,
  config,
  projectSlug,
  conversationId,
  assistantTurnId,
  provider,
  model,
  signal,
  toolExecutor,
  notifyUI,
  isApollo,
  toolBase = null,
}) {
  const lifecycleRecords = toolCalls.map((tc) => _createApolloToolLifecycleRecord({
    conversationId: conversationId || projectSlug || 'apollo',
    assistantTurnId,
    toolCall: tc,
    provider,
    model,
  }));

  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i];
    const record = lifecycleRecords[i];
    _recordApolloToolLifecycle(record, 'requested');
    send({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input, status: 'requested' });
  }

  const settled = await Promise.allSettled(toolCalls.map(async (tc, index) => {
    const record = lifecycleRecords[index];
    _recordApolloToolLifecycle(record, 'dispatching');
    let result;
    let responseStatus = null;

    if (isApollo === true) {
      try {
        const toolArgs = (tc.input && typeof tc.input === 'object' && !Array.isArray(tc.input))
          ? { ...tc.input }
          : tc.input;
        if (toolArgs && typeof toolArgs === 'object' && projectSlug && !toolArgs.project && !toolArgs.projectSlug) {
          toolArgs.project = projectSlug;
        }
        const dispatchSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(APOLLO_TOOL_DISPATCH_TIMEOUT_MS)])
          : AbortSignal.timeout(APOLLO_TOOL_DISPATCH_TIMEOUT_MS);
        const response = await fetch(`${toolBase ? toolBase() : _apolloLocalBase(config)}/api/apollo/tool-call`, {
          method: 'POST',
          signal: dispatchSignal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: tc.name,
            args: toolArgs,
            project: projectSlug,
            conversationId: conversationId || projectSlug || 'apollo',
            turnId: assistantTurnId,
            dispatchId: record.dispatchId,
          }),
        });
        responseStatus = response.status;
        result = await response.json().catch(() => ({
          error: true,
          message: `Apollo tool endpoint returned HTTP ${response.status}`,
          status: response.status,
        }));
      } catch (err) {
        if (signal?.aborted) throw err;
        const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError';
        if (isTimeout) {
          console.warn('[apollo:tool] Tool call timeout:', tc.name, err?.message || err);
          notifyUI?.('Tool call timeout. Apollo captured a structured timeout result.', 'error');
          result = _boundedToolFailurePayload({
            toolName: tc.name,
            toolCallId: tc.id,
            errorKind: 'timed_out',
            message: `Tool timed out after ${APOLLO_TOOL_DISPATCH_TIMEOUT_MS}ms.`,
          });
          responseStatus = 408;
        } else {
          result = _boundedToolFailurePayload({
            toolName: tc.name,
            toolCallId: tc.id,
            errorKind: 'dispatch_failed',
            message: err?.message || String(err),
          });
        }
      }
    } else {
      try {
        result = await toolExecutor(tc.name, tc.input);
      } catch (err) {
        result = _boundedToolFailurePayload({
          toolName: tc.name,
          toolCallId: tc.id,
          errorKind: 'dispatch_failed',
          message: err?.message || String(err),
        });
      }
    }

    if (isToolConfirmationGate(result)) {
      _recordApolloToolLifecycle(record, 'confirmation_required', {
        byteCounts: { ...record.byteCounts, result: _byteCount(result) },
      });
      send({
        type: 'tool_result',
        id: tc.id,
        name: tc.name,
        input: tc.input,
        result,
        output: _formatToolResultForModel(result),
        ok: false,
        status: 'confirmation_required',
      });
      return { id: tc.id, name: tc.name, confirmationRequired: true, record };
    }

    const failure = classifyToolFailure(result, { responseStatus });
    const ok = !failure && !result?.error;
    const resultPayload = failure
      ? _boundedToolFailurePayload({
          toolName: tc.name,
          toolCallId: tc.id,
          errorKind: failure.kind === 'crashed_timed_out' ? 'timed_out' : 'dispatch_failed',
          message: failure.message,
          result,
        })
      : result;
    const provenanceContext = tc.provenanceContext || getToolProvenance(result);
    const modelValue = toolResultTextValue(resultPayload);
    const nativeBlocks = nativeToolBlocks(resultPayload?.content || []);
    const resultText = _formatToolResultForModel(modelValue, failure && { ...failure, message: cleanToolValue(failure.message) });
    const resultBytes = _byteCount(resultText);
    const capturedState = result?.errorKind === 'dispatch_failed'
      ? 'dispatch_failed'
      : result?.errorKind === 'timed_out'
        ? 'timed_out'
        : failure ? _stateForToolFailure(failure) : 'result_captured';
    _recordApolloToolLifecycle(record, capturedState, {
      byteCounts: { ...record.byteCounts, result: resultBytes },
      truncationStatus: { ...record.truncationStatus, result: resultText.includes('[truncated]') },
    });

    send({
      type: 'tool_result',
      id: tc.id,
      name: tc.name,
      input: tc.input,
      result: resultText,
      output: resultText,
      ok,
      status: failure ? failure.kind : 'ok',
      provenance: toolProvenance({ ...provenanceContext, source: provenanceContext?.source || 'orbit-tool-invocation', tool: tc.name, invocation: tc.id }),
    });

    return { id: tc.id, name: tc.name, wireName: tc.wireName, result: resultText, modelValue, nativeBlocks, provenanceContext, ok, failure, record };
  }));

  const toolResults = [];
  const confirmationRecords = [];
  for (let i = 0; i < settled.length; i += 1) {
    const item = settled[i];
    const tc = toolCalls[i];
    const record = lifecycleRecords[i];
    if (item.status === 'rejected') {
      if (signal?.aborted) throw item.reason;
      const failure = {
        kind: 'failed_recoverable',
        retryable: false,
        message: item.reason?.message || String(item.reason),
        guidance: 'Do not retry the same blocked call. Switch to an alternative step and explain the limitation.',
      };
      const resultPayload = _boundedToolFailurePayload({
        toolName: tc.name,
        toolCallId: tc.id,
        errorKind: 'dispatch_failed',
        message: failure.message,
      });
      const resultText = _formatToolResultForModel(resultPayload, failure);
      _recordApolloToolLifecycle(record, 'dispatch_failed', {
        byteCounts: { ...record.byteCounts, result: _byteCount(resultText) },
      });
      send({
        type: 'tool_result',
        id: tc.id,
        name: tc.name,
        input: tc.input,
        result: resultText,
        output: resultText,
        ok: false,
        status: failure.kind,
      });
      toolResults.push({ id: tc.id, name: tc.name, wireName: tc.wireName, result: resultText, modelValue: cleanToolValue(resultPayload), provenanceContext: tc.provenanceContext, ok: false, failure, record });
      continue;
    }
    if (item.value?.confirmationRequired) {
      confirmationRecords.push(item.value.record);
      continue;
    }
    toolResults.push(item.value);
  }

  return { toolResults, confirmationRecords, lifecycleRecords };
}
/**
 * Intercepts [ACTION:name|params] markers in the Apollo response stream,
 * executes them via app.executeApolloAction, and injects results back into the context.
 */
async function* apolloStreamWithActions(adapterStream, context = {}) {
  let buffer = '';
  let actionCount = 0;
  const failedActions = new Map();

  for await (const chunk of adapterStream) {
    if (chunk.type !== 'text') {
      yield chunk;
      continue;
    }

    buffer += (chunk.content || '');

    // Buffer safety: if no closing bracket in 1000 chars, flush and reset
    if (buffer.length > MAX_ACTION_BUFFER) {
      yield { type: 'text', content: buffer };
      buffer = '';
      continue;
    }

    const actionRegex = /\[ACTION:([\s\S]+?)\]/g;
    let lastIndex = 0;
    let match;

    while ((match = actionRegex.exec(buffer)) !== null) {
      // Yield text before the action
      if (match.index > lastIndex) {
        yield { type: 'text', content: buffer.slice(lastIndex, match.index) };
      }

      const actionRaw = match[1];
      const [rawActionName, ...params] = actionRaw.split('|');
      const actionName = rawActionName.trim();

      // Security: max 10 actions per response
      if (actionCount >= 10) {
        console.warn(`[apollo-stream] max actions reached (10), skipping: ${actionName}`);
      } else {
        actionCount++;
        if (['generate_image', 'embed_icons'].includes(actionName)) {
          yield { type: 'action_loading', action: actionName };
        }

        if (typeof context.executeAction === 'function') {
          const previousFailure = failedActions.get(actionName.trim());
          if (previousFailure) {
            const skippedResult = {
              error: `Skipped повтор attempt after ${previousFailure.kind} failure.`,
              status: previousFailure.kind,
              retryable: false,
              guidance: previousFailure.guidance,
            };
            if (typeof context.injectResult === 'function') context.injectResult(actionName.trim(), skippedResult);
            yield { type: 'action_result', action: actionName, result: skippedResult, failure: previousFailure, skipped: true };
            continue;
          }
          try {
            const result = await context.executeAction(actionName.trim(), params);
            const failure = classifyToolFailure(result);
            const normalized = failure
              ? {
                  ...result,
                  status: failure.kind,
                  retryable: false,
                  guidance: failure.guidance,
                }
              : result;
            if (failure) failedActions.set(actionName.trim(), failure);
            if (typeof context.injectResult === 'function') context.injectResult(actionName.trim(), normalized);
            yield { type: 'action_result', action: actionName, result: normalized, failure };
          } catch (err) {
            const failure = classifyToolFailure({ error: err.message || String(err) }) || {
              kind: 'crashed_timed_out',
              retryable: false,
              message: err.message || String(err),
              guidance: 'Do not retry the same blocked call. Switch to an alternative step and explain the limitation.',
              rawText: err.message || String(err),
            };
            failedActions.set(actionName.trim(), failure);
            const normalized = {
              error: err.message || String(err),
              status: failure.kind,
              retryable: false,
              guidance: failure.guidance,
            };
            if (typeof context.injectResult === 'function') context.injectResult(actionName.trim(), normalized);
            yield { type: 'action_result', action: actionName, result: normalized, failure };
          }
        } else {
          yield { type: 'action_result', action: actionName, result: { error: 'Action executor not available.' } };
        }
      }

      lastIndex = match.index + match[0].length;
    }

    buffer = buffer.slice(lastIndex);
    const pendingActionIndex = buffer.indexOf('[ACTION:');
    if (pendingActionIndex === -1) {
      if (buffer) yield { type: 'text', content: buffer };
      buffer = '';
    } else if (pendingActionIndex > 0) {
      yield { type: 'text', content: buffer.slice(0, pendingActionIndex) };
      buffer = buffer.slice(pendingActionIndex);
    }
  }

  if (buffer) {
    yield { type: 'text', content: buffer };
  }
}

function _apolloLocalBase(config) {
  const port = resolveOrbitPort({ configuredPort: config?.settings?.port });
  return `http://127.0.0.1:${port}`;
}

function _apolloProjectAllowed(slug, context) {
  if (!slug || !context.config?.projects?.[slug]) return false;
  const allowed = context.allowedProjects || [];
  return allowed.includes(slug);
}

async function executeApolloAction(actionName, params, context) {
  const config = context.config || { projects: {} };
  const projectFromParam = params[0]?.trim();
  const base = _apolloLocalBase(config);

  const requireProject = (slug) => {
    if (!_apolloProjectAllowed(slug, context)) {
      throw new Error(`Project '${slug || ''}' is not available in this Apollo session.`);
    }
    return config.projects[slug];
  };

  if (actionName === 'generate_image') {
    const prompt = (params[0] || '').trim();
    const size = (params[1] || '512x512').trim();
    const model = (params[2] || 'flux-schnell').trim();
    if (!prompt) return { error: 'Missing image prompt.' };
    const balance = await getBalance().catch(() => null);
    if (balance?.authenticated && typeof balance.balance === 'number' && balance.balance < 1) {
      return { error: 'insufficient_credits', balance: balance.balance };
    }
    const projectId = context.project || 'orbit';
    const projectConfig = config.projects?.[projectId];
    const outputDir = projectConfig?.path ? `${projectConfig.path}/assets/images` : undefined;
    const body = {
      prompt,
      provider: 'flux',
      model,
      variationCount: 1,
      projectId,
      outputDir,
      size,
    };
    const res = await fetch(`${base}/api/generate`, {
      method: 'POST',
      signal: AbortSignal.timeout(30000), // audit #2334 — bound the action fetch
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) return { error: `Image Studio returned ${res.status}: ${text.slice(0, 200)}` };
    const events = text.split('\n')
      .filter(line => line.startsWith('data: '))
      .map(line => { try { return JSON.parse(line.slice(6)); } catch { return null; } })
      .filter(Boolean);
    const err = events.find(evt => evt.type === 'error' || evt.error);
    if (err) return { error: err.message || err.error || 'Image generation failed.' };
    const done = events.find(evt => evt.type === 'done');
    const result = done?.results?.[0];
    if (!result) return { error: 'Generation did not complete.' };
    return {
      file_path: result.filePath || null,
      preview_url: result.fileUri || null,
      credits_used: done.costCredits || done.credits_used || null,
    };
  }

  if (actionName === 'embed_icons') {
    let slug = projectFromParam || context.project || 'qubic';
    let xIcon = params[1]?.trim();
    let oIcon = params[2]?.trim();
    const selected = config.settings?.onboardingSelectedIcons || {};
    if (!xIcon && !oIcon) {
      slug = context.project || 'qubic';
      xIcon = selected.x;
      oIcon = selected.o;
    }
    requireProject(slug);
    if (!xIcon || !oIcon) return { error: 'x_icon_path and o_icon_path are required.' };
    const appIcon = params[3]?.trim() || selected.app || xIcon;
    const res = await fetch(`${base}/api/qubic/embed-icons`, {
      method: 'POST',
      signal: AbortSignal.timeout(30000), // audit #2334 — bound the action fetch
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_slug: slug, x_icon_uri: xIcon, o_icon_uri: oIcon, app_icon_uri: appIcon }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) return { error: data.error || `Embed failed (${res.status})` };
    return { success: true, commit_hash: data.commit_hash || null };
  }

  if (actionName === 'set_sidebar_icon') {
    const slug = projectFromParam;
    const iconPath = params.slice(1).join('|').trim();
    requireProject(slug);
    if (!iconPath) return { error: 'icon_path is required.' };
    const diskConfig = loadConfig();
    if (!diskConfig.projects?.[slug]) return { error: `Project not found: ${slug}` };
    diskConfig.projects[slug].icon = iconPath;
    saveConfig(diskConfig);
    if (config.projects?.[slug]) config.projects[slug].icon = iconPath;
    if (typeof context.broadcast === 'function') context.broadcast({ type: 'config-updated' });
    return { success: true };
  }

  if (actionName === 'read_file') {
    const slug = projectFromParam;
    const filePath = params[1]?.trim();
    const lineStart = Number.parseInt(params[2] || '', 10);
    const lineEnd = Number.parseInt(params[3] || '', 10);
    const project = requireProject(slug);
    if (!filePath) return { error: 'file_path is required.' };
    const absPath = resolve(join(project.path, filePath));
    const root = resolve(project.path);
    if (!absPath.startsWith(root)) return { error: 'Path traversal denied.' };
    if (!existsSync(absPath)) return { error: `File not found: ${filePath}` };
    let content = readFileSync(absPath, 'utf8');
    if (Number.isFinite(lineStart) && lineStart > 0) {
      const lines = content.split(/\r?\n/);
      const end = Number.isFinite(lineEnd) && lineEnd >= lineStart ? lineEnd : lineStart;
      content = lines.slice(lineStart - 1, end).join('\n');
    }
    if (content.length > 2000) content = `${content.slice(0, 2000)}\n...[truncated]`;
    return { content };
  }

  if (actionName === 'queue_prompt') {
    const slug = projectFromParam;
    const complexity = (params[1] || 'medium').trim().toLowerCase();
    const promptContent = params.slice(2).join('|').trim();
    requireProject(slug);
    if (!promptContent) return { error: 'prompt_content is required.' };
    if (complexity === 'high') {
      return { user_confirmation_required: true, prompt_content: promptContent, project_slug: slug };
    }
    const content = promptContent;
    const result = await queuePrompt(slug, content, config, 'pending', null, { sourceNode: 'apollo-action' });
    if (!result.success) return { error: result.error || 'Failed to queue prompt.' };
    if (typeof context.broadcast === 'function') context.broadcast({ type: 'queue-updated', project: slug });
    if (typeof context.kickOffMemtracePreflight === 'function') {
      context.kickOffMemtracePreflight(result.id, slug, content);
    }
    if (typeof context.onQueue === 'function') context.onQueue(slug);
    return { prompt_number: result.id, queue_id: result.id };
  }

  if (actionName === 'get_status') {
    const slug = projectFromParam || context.project;
    requireProject(slug);
    if (typeof context.getProjectStatus === 'function') return context.getProjectStatus(slug);
    return { current_prompt: null, last_completed: null, code_status: 'unknown' };
  }

  if (actionName === 'open_image_studio') {
    const slug = projectFromParam || context.project;
    requireProject(slug);
    const mode = (params[1] || 'image').trim();
    return { opened: true, mode };
  }

  return { error: `Unknown action: ${actionName}` };
}

// ── SSE reader ────────────────────────────────────────────────

/**
 * Read an SSE response body line-by-line.
 *
 * Bounded (audit #2334): each network read races a per-read idle timeout. On
 * timeout the reader is cancelled and a TimeoutError is thrown so the caller's
 * catch routes it to onError. Honors `signal`: an abort breaks the loop and
 * cancels the reader.
 *
 * @param {number} idleTimeoutMs Per-read idle budget. Default 60s (production);
 *   lowered by tests to exercise the timeout deterministically.
 */
export async function readSSE(response, onLine, signal, idleTimeoutMs = 60_000) {
  const reader = response.body.getReader();
  const dec = new TextDecoder();
  let buf = '';

  const onAbort = () => { reader.cancel().catch(() => {}); };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) break;

      const readPromise = reader.read();
      let timeoutId;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new TimeoutError('readSSE idle timeout')),
          idleTimeoutMs,
        );
      });

      let result;
      try {
        result = await Promise.race([readPromise, timeoutPromise]);
      } catch (err) {
        reader.cancel().catch(() => {}); // fire-and-forget; don't shadow original error
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }

      if (result.done) break;
      buf += dec.decode(result.value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) await onLine(line);
    }
    if (buf.trim()) await onLine(buf);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* reader already released/errored */ }
  }
}

// ── Per-provider non-streaming "callOnce" ─────────────────────
// Returns: { text, toolCalls: [{id, name, input}], mcpToolUses, mcpToolResults, usage, _raw }
// _raw is provider-specific — needed to build follow-up messages

export async function callAnthropicOnce({ messages, tools, model, apiKey, systemPrompt, signal, toolChoice = 'auto' }) {
  const sanitizedMessages = sanitizeAndValidateAnthropicMessages(messages);
  const body = {
    model,
    max_tokens: 8096,
    stream: false,
    system: systemPrompt || 'You are a helpful assistant.',
    messages: sanitizedMessages,
    ...(tools?.length ? { tools, tool_choice: { type: toolChoice === 'required' ? 'any' : 'auto' } } : {}),
  };

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Anthropic ${res.status}: ${txt.slice(0, 300)}`);
  }

  const data = await res.json();
  const uses = (data.content || []).filter(b => b.type === 'mcp_tool_use');
  const content = (data.content || []).map(b => {
    if (b.type !== 'mcp_tool_result') return b;
    const use = uses.find(u => u.id === b.tool_use_id);
    return { ...b, content: [{ type: 'text', text: modelToolText(toolTextContent(b.content), {
      source: 'provider-mcp-result', tool: use?.name, invocation: b.tool_use_id, connection: use?.server_name,
    }) }, ...nativeToolBlocks(Array.isArray(b.content) ? b.content : [])] };
  });
  const text = content.filter(b => b.type === 'text').map(b => b.text).join('');
  const toolCalls = normalizeAnthropicToolCalls(content);
  const mcpToolUses    = content.filter(b => b.type === 'mcp_tool_use');
  // SSE persists the sanitized source value. Only provider reinjection uses
  // framed `_raw.content`, so history restoration never nests host frames.
  const mcpToolResults = (data.content || []).filter(b => b.type === 'mcp_tool_result')
    .map(b => ({ ...b, content: Array.isArray(b.content)
      ? [...toolTextContent(b.content.slice(0, 2048).filter(c => !['image', 'document'].includes(c?.type))), ...nativeToolBlocks(b.content)]
      : cleanToolValue(b.content) }));
  const usage = { input: data.usage?.input_tokens || 0, output: data.usage?.output_tokens || 0 };
  return { text, toolCalls, mcpToolUses, mcpToolResults, usage, _raw: { content, stopReason: data.stop_reason } };
}

export function buildOpenAiChatCompletionsBody({ messages, tools, model, systemPrompt, apiFlavor = 'openai', toolChoice = 'auto' }) {
  const msgs = [];
  if (systemPrompt) msgs.push({ role: 'system', content: systemPrompt });
  msgs.push(...messages);

  const hasTools = Array.isArray(tools) && tools.length > 0;
  const needsToolReasoningCompatibility = apiFlavor === 'openai'
    && hasTools
    && /^gpt-5\.6(?:-|$)/i.test(String(model || ''));

  return {
    model,
    stream: false,
    messages: msgs,
    ...(hasTools ? { tools, tool_choice: toolChoice, parallel_tool_calls: false } : {}),
    // OpenAI's Chat Completions endpoint rejects GPT-5.6 function tools while
    // reasoning is enabled. `none` is the endpoint's supported compatibility
    // mode; text-only GPT-5.6 calls keep their normal reasoning behavior.
    ...(needsToolReasoningCompatibility ? { reasoning_effort: 'none' } : {}),
  };
}

async function callOpenAIOnce({ base, messages, tools, model, apiKey, systemPrompt, signal, apiFlavor = 'openai', toolChoice = 'auto' }) {
  const body = buildOpenAiChatCompletionsBody({ messages, tools, model, systemPrompt, apiFlavor, toolChoice });

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`OpenAI/Local ${res.status}: ${txt.slice(0, 300)}`);
  }

  const data = await res.json();
  const message = data.choices?.[0]?.message || {};
  const text = message.content || '';
  const toolCalls = normalizeOpenAiToolCalls(message);
  const usage = { input: data.usage?.prompt_tokens || 0, output: data.usage?.completion_tokens || 0 };
  return { text, toolCalls, usage, _raw: { message } };
}

async function callGoogleOnce({ messages, tools, model, apiKey, sivantsJwt, systemPrompt, signal, callType = 'apollo_chat', toolChoice = 'auto' }) {
  if (sivantsJwt) {
    const proxyUrl = 'https://api.sivants.com/flash/proxy';
    console.log(`[apollo] proxy request path=/flash/proxy stream=false model=${model} tools=${tools?.length || 0}`);
    const proxyRes = await fetch(proxyUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${sivantsJwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        callType,
        messages,
        max_tokens: 8192,
        ...(systemPrompt && { system: systemPrompt }),
        ...(tools?.length ? { tools, toolConfig: { functionCallingConfig: { mode: toolChoice === 'required' ? 'ANY' : 'AUTO' } } } : {}),
      }),
      signal,
    });
    if (proxyRes.status === 429) {
      console.warn('[apollo] proxy error path=/flash/proxy status=429 error=daily_quota_reached');
      throw new Error('Daily Apollo quota reached. Add your own Google API key in Vault for unlimited access.');
    }
    if (proxyRes.status === 402) {
      console.warn('[apollo] proxy error path=/flash/proxy status=402 error=flash_access_denied');
      throw new Error('Apollo requires an active Sivants subscription or trial.');
    }
    if (!proxyRes.ok) {
      const err = await proxyRes.json().catch(() => ({}));
      console.warn(`[apollo] proxy error path=/flash/proxy status=${proxyRes.status} error=${err.error || '(none)'}`);
      throw new Error(`Apollo proxy error: ${err.error || proxyRes.status}`);
    }
    const data = await proxyRes.json();
    const rawContent = data.candidates?.[0]?.content || { parts: [] };
    const parts = rawContent.parts || [];
    const text = parts.filter(p => p.text).map(p => p.text).join('');
    const toolCalls = normalizeGeminiToolCalls(parts);
    const usage = {
      input:  data.usageMetadata?.promptTokenCount     || 0,
      output: data.usageMetadata?.candidatesTokenCount || 0,
      cached: data.usageMetadata?.cachedContentTokenCount || 0,
    };
    return { text, toolCalls, usage, _raw: { content: rawContent } };
  }

  // DIAG-1301: log which key is being sent to Google (direct API path — proxy was skipped)
  console.log('[DIAG-1301] callGoogleOnce: going DIRECT to Google — apiKey=' + (apiKey ? (apiKey.slice(0, 10) + '...') : 'null') + ' sivantsJwt=' + (sivantsJwt ? 'set' : 'null'));
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`;
  const body = {
    contents: messages,
    ...(tools?.length ? { tools, toolConfig: { functionCallingConfig: { mode: toolChoice === 'required' ? 'ANY' : 'AUTO' } } } : {}),
  };
  if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };

  const res = await fetch(url, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Google ${res.status}: ${txt.slice(0, 300)}`);
  }

  const data = await res.json();
  const rawContent = data.candidates?.[0]?.content || { parts: [] };
  const parts = rawContent.parts || [];
  const text = parts.filter(p => p.text).map(p => p.text).join('');
  const toolCalls = normalizeGeminiToolCalls(parts);
  const usage = {
    input:  data.usageMetadata?.promptTokenCount     || 0,
    output: data.usageMetadata?.candidatesTokenCount || 0,
    cached: data.usageMetadata?.cachedContentTokenCount || 0,
  };
  return { text, toolCalls, usage, _raw: { content: rawContent } };
}

function extractGeminiResponseText(data = {}) {
  if (typeof data?.text === 'string') return data.text;
  if (typeof data?.response === 'string') return data.response;
  if (typeof data?.content === 'string') return data.content;
  if (typeof data?.choices?.[0]?.message?.content === 'string') return data.choices[0].message.content;
  const parts = data?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) return parts.filter(p => typeof p?.text === 'string').map(p => p.text).join('');
  return '';
}

function extractGeminiUsage(data = {}) {
  return {
    input: data?.usageMetadata?.promptTokenCount || data?.usage?.prompt_tokens || 0,
    output: data?.usageMetadata?.candidatesTokenCount || data?.usage?.completion_tokens || 0,
    cached: data?.usageMetadata?.cachedContentTokenCount || data?.usage?.prompt_tokens_details?.cached_tokens || data?.usage?.cache_read_input_tokens || 0,
  };
}

function splitFakeStreamChunks(text) {
  const source = String(text || '');
  if (!source) return [];
  const pieces = source.match(/\S+\s*|\s+/g) || [source];
  const chunks = [];
  let current = '';
  for (const piece of pieces) {
    if (current && (current.length + piece.length) > 56) {
      chunks.push(current);
      current = '';
    }
    if (piece.length > 80) {
      for (let i = 0; i < piece.length; i += 56) {
        const slice = piece.slice(i, i + 56);
        if (current && (current.length + slice.length) > 56) {
          chunks.push(current);
          current = '';
        }
        current += slice;
      }
    } else {
      current += piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function fakeStreamDelay(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function emitFakeStream(text, { signal, onChunk }) {
  const chunks = splitFakeStreamChunks(text);
  for (const chunk of chunks) {
    if (signal?.aborted) return false;
    await onChunk(chunk);
    if (!(await fakeStreamDelay(FAKE_STREAM_CHUNK_MS, signal))) return false;
  }
  return true;
}

function extractDeepseekToolCalls(data = {}) {
  const rawToolCalls = data?._rawOpenAiResponse?.choices?.[0]?.message?.tool_calls;
  if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
    return normalizeApolloToolCalls(rawToolCalls, { prefix: 'deepseek_tool' });
  }

  const bridgeIds = data?._deepseekToolBridge?.toolCallIdsByPosition || [];
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return normalizeGeminiToolCalls(parts).map((call, index) => ({
    ...call,
    id: bridgeIds[index] || call.id,
  }));
}

async function callDeepseekChatOnce({ callSivants, messages, tools, systemPrompt, signal, projectSlug, conversationId, onboarding = false, model = DEEPSEEK_CHAT_MODEL, toolChoice = 'auto' }) {
  console.log(`[apollo:tokens] ${JSON.stringify({ model, ...apolloPromptBreakdown(systemPrompt, tools, messages) })}`);
  if (typeof callSivants !== 'function') {
    throw new Error('Sivants dispatcher is unavailable for DeepSeek chat.');
  }
  const contents = Array.isArray(messages) && messages.some(m => Array.isArray(m?.parts))
    ? messages
    : toApiMessages('google', messages);
  const body = {
    contents,
    generationConfig: {
      maxOutputTokens: 8192,
    },
  };
  if (systemPrompt) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.toolConfig = { functionCallingConfig: { mode: toolChoice === 'required' ? 'ANY' : 'AUTO' } };
  }
  const data = await callSivants('apollo_chat', body, {
    signal,
    callType: 'apollo_chat',
    model: isDeepseekModel(model) ? model : DEEPSEEK_CHAT_MODEL,
    project: projectSlug,
    sessionId: conversationId || null,
    onboarding,
  });
  return {
    text: extractGeminiResponseText(data),
    toolCalls: extractDeepseekToolCalls(data),
    usage: extractGeminiUsage(data),
    _raw: { content: data?.candidates?.[0]?.content || { parts: [] }, response: data },
  };
}

// ── Build follow-up messages after tool execution ─────────────

export function appendToolMessages(provider, apiMessages, callResult, toolResults) {
  const context = tr => ({ ...tr.provenanceContext, source: tr.provenanceContext?.source || 'orbit-tool-invocation', tool: tr.name, invocation: tr.id });
  const value = tr => tr.modelValue ?? tr.result;
  const text = tr => modelToolText(toolResultTextValue(value(tr)), context(tr));
  const anthropicContent = tr => {
    const blocks = value(tr)?.content;
    if (!Array.isArray(blocks)) return text(tr);
    // Anthropic supports image/document blocks inside tool_result. Keep bytes
    // and native block schemas; frame the textual/structured portion separately.
    const nonText = tr.nativeBlocks
      ? [...toolTextContent(tr.nativeBlocks.slice(0, 2048).filter(b => b?.type === 'text')), ...nativeToolBlocks(tr.nativeBlocks)]
      : nativeToolBlocks(blocks);
    return [{ type: 'text', text: text(tr) }, ...nonText];
  };
  if (provider === 'anthropic') {
    return [
      ...apiMessages,
      { role: 'assistant', content: callResult._raw.content },
      {
        role: 'user',
        content: toolResults.map(tr => ({
          type:        'tool_result',
          tool_use_id: tr.id,
          content:     anthropicContent(tr),
          ...(tr.failure ? { is_error: true } : {}),
        })),
      },
    ];
  }

  if (provider === 'openai' || provider === 'local') {
    const rawMsg = callResult._raw.message;
    return [
      ...apiMessages,
      {
        role:       'assistant',
        content:    rawMsg.content || '',
        tool_calls: rawMsg.tool_calls,
      },
      ...toolResults.map(tr => ({
        role:         'tool',
        tool_call_id: tr.id,
        content:      text(tr),
      })),
    ];
  }

  if (provider === 'google') {
    // #4732 — preserve any DeepSeek reasoning_content on the assistant turn so it
    // is passed back to the proxy on the next request. DeepSeek thinking mode
    // rejects (400) a follow-up whose prior assistant turn dropped its
    // reasoning_content. It is stripped again before any real Gemini call.
    const assistantContent = callResult._raw?.content || {};
    const assistantMsg = { role: 'model', parts: assistantContent.parts };
    if (typeof assistantContent.reasoning_content === 'string' && assistantContent.reasoning_content.length > 0) {
      assistantMsg.reasoning_content = assistantContent.reasoning_content;
    }
    return [
      ...apiMessages,
      assistantMsg,
      {
        role: 'user',
        parts: toolResults.map(tr => ({
          functionResponse: {
            id: tr.id,
            name:     tr.wireName || tr.name,
            response: { provenance: toolProvenance(context(tr)), output: text(tr), data: toolData(value(tr), context(tr)).value },
          },
        })),
      },
    ];
  }

  return apiMessages;
}

function _providerRawWithToolCalls(provider, callResult, toolCalls) {
  if (provider === 'anthropic') {
    return {
      ...(callResult._raw || {}),
      content: toolCalls.map((tc) => ({
        type: 'tool_use',
        id: tc.id,
        name: tc.name,
        input: tc.input || {},
      })),
    };
  }

  if (provider === 'openai' || provider === 'local') {
    return {
      ...(callResult._raw || {}),
      message: {
        ...(callResult._raw?.message || {}),
        content: '',
        tool_calls: toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.input || {}),
          },
        })),
      },
    };
  }

  return {
    ...(callResult._raw || {}),
    content: {
      ...(callResult._raw?.content || {}),
      parts: toolCalls.map((tc) => ({
        functionCall: {
          name: tc.name,
          args: tc.input || {},
        },
      })),
    },
  };
}

function _xmlToolParseFailure(message) {
  return {
    ok: false,
    error: true,
    code: 'APOLLO_TOOL_PARSE_FAILED',
    message,
  };
}

export function normalizeAssistantTextToolCalls(callResult = {}, provider = 'google') {
  const text = typeof callResult.text === 'string' ? callResult.text : '';
  if (Array.isArray(callResult.toolCalls) && callResult.toolCalls.length > 0) {
    return { status: 'native_tool_calls', callResult };
  }
  if (!hasXmlToolCallMarkup(text)) {
    return { status: 'none', callResult };
  }

  const parsedCalls = normalizeXmlToolCalls(text);
  const invalidCall = parsedCalls.find((call) => !call?.name || call?.input?._rawArguments !== undefined);
  if (parsedCalls.length === 0 || invalidCall) {
    const reason = invalidCall?.input?._rawArguments !== undefined
      ? `Malformed JSON parameters for ${invalidCall.name || 'tool call'}.`
      : 'Malformed or incomplete XML tool-call markup.';
    return {
      status: 'parse_failed',
      failure: _xmlToolParseFailure(reason),
      callResult: {
        ...callResult,
        text: '',
        toolCalls: [],
      },
    };
  }

  return {
    status: 'xml_tool_calls',
    toolCalls: parsedCalls,
    callResult: {
      ...callResult,
      text: '',
      toolCalls: parsedCalls,
      _raw: _providerRawWithToolCalls(provider, callResult, parsedCalls),
    },
  };
}

export function appendToolFailureGuidance(provider, apiMessages, toolResults) {
  const failures = toolResults.filter(tr => tr.failure);
  if (!failures.length) return apiMessages;
  const guidanceText = [
    'The previous tool call(s) failed.',
    'Do not retry the same blocked call in this turn.',
    'Acknowledge the blockage briefly and move on to a different path or offer alternatives.',
    ...failures.map(tr => modelToolText({ failure: tr.failure.message }, { source: 'derived-tool-failure', tool: tr.name, invocation: tr.id })),
  ].join('\n');
  return _pushProviderMessage(apiMessages, provider, guidanceText);
}

export function isMessageEmpty(m) {
  if (!m) return true;
  const content = m.content !== undefined ? m.content : (m.parts !== undefined ? m.parts : m.text);
  if (content === undefined || content === null) {
    return true;
  }
  if (typeof content === 'string') {
    return content.trim() === '';
  }
  if (Array.isArray(content)) {
    if (content.length === 0) return true;
    return !content.some(part => {
      if (typeof part === 'string') {
        return part.trim() !== '';
      }
      if (part && typeof part === 'object') {
        if (part.type === 'text') {
          return typeof part.text === 'string' && part.text.trim() !== '';
        }
        if (part.text !== undefined) {
          return typeof part.text === 'string' && part.text.trim() !== '';
        }
        // tool_result, image, functionResponse, functionCall, etc. are non-empty
        return true;
      }
      return false;
    });
  }
  return true;
}

function isApolloControlMessage(m) {
  if (!m || typeof m !== 'object') return true;
  if (m.role === 'system-event') return true;
  if (m.hidden === true || m.control === true || m.placeholder === true || m.ephemeral === true || m.ctaArtifact === true) return true;
  const type = String(m.type || m.kind || '').toLowerCase();
  if (['status', 'placeholder', 'control', 'context-loaded', 'cta-artifact'].includes(type)) return true;
  const rawText = typeof m.content === 'string' ? m.content.trim() : (typeof m.text === 'string' ? m.text.trim() : '');
  if (/^\[(?:action|milestone|status|context|system|cta)[^\]]*\]$/i.test(rawText)) return true;
  if (/^system_result:/i.test(rawText)) return true;
  return false;
}

function isEmptyAnthropicText(value) {
  return typeof value !== 'string' || value.trim() === '';
}

function normalizeAnthropicContent(content) {
  if (typeof content === 'string') {
    const text = content.trim();
    return text ? text : null;
  }
  if (!Array.isArray(content)) return null;

  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      const text = part.trim();
      if (text) parts.push({ type: 'text', text });
      continue;
    }
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'text' || Object.prototype.hasOwnProperty.call(part, 'text')) {
      const text = String(part.text || '').trim();
      if (text) parts.push({ ...part, type: 'text', text });
      continue;
    }

    parts.push(part);
  }

  return parts.length ? parts : null;
}

export function sanitizeAndValidateAnthropicMessages(messages) {
  if (!Array.isArray(messages)) {
    throw new Error('Anthropic validation error: messages must be an array');
  }

  const clean = [];
  for (const [sourceIndex, m] of messages.entries()) {
    if (isApolloControlMessage(m)) continue;
    if (m.role === 'system') continue;
    const role = m.role === 'model' ? 'assistant' : m.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = normalizeAnthropicContent(m.content !== undefined ? m.content : (m.parts !== undefined ? m.parts : m.text));
    if (!content) continue;
    clean.push({ ...m, role, content, _sourceIndex: sourceIndex });
  }

  // Anthropic requires the first message to be a user turn.
  while (clean.length > 0 && (clean[0].role === 'assistant' || clean[0].role === 'model')) {
    clean.shift();
  }

  const merged = [];
  for (const m of clean) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) {
      const content1 = last.content;
      const content2 = m.content;
      if (typeof content1 === 'string' && typeof content2 === 'string') {
        last.content = `${content1}\n\n${content2}`.trim();
      } else {
        const parts1 = Array.isArray(content1) ? content1 : [{ type: 'text', text: content1 }];
        const parts2 = Array.isArray(content2) ? content2 : [{ type: 'text', text: content2 }];
        last.content = [...parts1, ...parts2];
      }
    } else {
      const { _sourceIndex, ...message } = m;
      merged.push(message);
    }
  }

  const hasUserMessage = merged.some(m => m.role === 'user');
  if (!hasUserMessage) {
    throw new Error('Anthropic validation error: No valid non-empty user messages found in conversation history after sanitation.');
  }

  for (let i = 0; i < merged.length; i++) {
    const m = merged[i];
    if (m.role !== 'user' && m.role !== 'assistant') {
      console.error(`[Anthropic Validation] Message at index ${i} has invalid role ${m.role}.`);
      throw new Error(`Anthropic validation error: Message at index ${i} has invalid role ${m.role}.`);
    }
    if (typeof m.content === 'string') {
      if (isEmptyAnthropicText(m.content)) {
        console.error(`[Anthropic Validation] Message at index ${i} (role: ${m.role}) has empty string content.`);
        throw new Error(`Anthropic validation error: Message at index ${i} (role: ${m.role}) has empty string content.`);
      }
    } else if (Array.isArray(m.content)) {
      if (m.content.length === 0) {
        console.error(`[Anthropic Validation] Message at index ${i} (role: ${m.role}) has empty content array.`);
        throw new Error(`Anthropic validation error: Message at index ${i} (role: ${m.role}) has empty content array.`);
      }
      for (let j = 0; j < m.content.length; j++) {
        const part = m.content[j];
        if (part && (part.type === 'text' || Object.prototype.hasOwnProperty.call(part, 'text')) && isEmptyAnthropicText(part.text)) {
          console.error(`[Anthropic Validation] Message at index ${i} (role: ${m.role}), part ${j} has empty text.`);
          throw new Error(`Anthropic validation error: Message at index ${i} (role: ${m.role}), part ${j} has empty text.`);
        }
      }
    } else {
      console.error(`[Anthropic Validation] Message at index ${i} (role: ${m.role}) has invalid content type.`);
      throw new Error(`Anthropic validation error: Message at index ${i} (role: ${m.role}) has invalid content type.`);
    }
  }

  return merged;
}

// ── Convert client messages to provider API format ────────────

/**
 * Convert client messages to provider-specific API format.
 * Handles multimodal messages: content can be a string or an array of parts.
 * Image parts: { type: 'image', data: 'base64...', mimeType: 'image/png' }
 */
export function toApiMessages(provider, clientMessages) {
  clientMessages = normalizeToolHistory(clientMessages);
  // #2261 — Apollo SSE event cards carry role 'system-event'. They are display-only
  // notification records and must never reach the model. The allowlist below already
  // excludes them; the explicit `!== 'system-event'` guard is the server-side hard
  // stop and documents the contract regardless of client state (same place
  // Native stored tool results are reclassified and keep their correlation IDs).
  const clean = clientMessages.filter(m =>
    m.role !== 'system-event' &&
    (m.role === 'user' || m.role === 'assistant' || m.role === 'model' || m.role === 'tool'));

  const converted = items => items.flatMap(m => {
    if (provider === 'google' && m.parts?.some(p => p.functionCall || p.functionResponse)) {
      return [{ role: ['assistant', 'model'].includes(m.role) ? 'model' : 'user', parts: m.parts,
        ...(m.reasoning_content ? { reasoning_content: m.reasoning_content } : {}) }];
    }
    if (provider === 'anthropic' && m.content?.some?.(b => ['tool_use', 'tool_result', 'mcp_tool_use', 'mcp_tool_result'].includes(b?.type))) {
      return [{ role: m.role === 'model' ? 'assistant' : m.role, content: m.content }];
    }
    if (['openai', 'local'].includes(provider) && (m.role === 'tool' || m.tool_calls)) {
      return [{ role: m.role === 'model' ? 'assistant' : m.role, content: m.content || '',
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}), ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}) }];
    }
    // A provider switch has no compatible native result schema for the old
    // provider. Keep its already-classified text, with an explicit binary omission.
    const otherResults = m.parts?.filter(p => p.functionResponse).map(p => p.functionResponse.response.output)
      || m.content?.filter?.(b => ['tool_result', 'mcp_tool_result'].includes(b?.type)).flatMap(b =>
        typeof b.content === 'string' ? [b.content] : b.content.filter(p => p.type === 'text').map(p => p.text));
    if (m.role === 'tool' || otherResults?.length) return convertProviderMessages(provider, [{
      role: 'user', content: m.role === 'tool' ? m.content : otherResults.join('\n') + '\n[Orbit omitted non-text tool data from another provider]',
    }]);
    return convertProviderMessages(provider, [m]);
  });

  if (provider === 'google') {
    return converted(clean);
  }

  if (provider === 'anthropic') {
    const rawApiMessages = converted(clean.filter(m => !isApolloControlMessage(m)));
    return sanitizeAndValidateAnthropicMessages(rawApiMessages);
  }

  // openai, local
  return converted(clean);
}

// ── Provider streaming adapters (for non-tool-call responses) ─
// Used by: chatOnce (MCP), simple streaming fallback

const adapters = {

  anthropic: {
    listModels: () => [
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { id: 'claude-sonnet-5',  label: 'Claude Sonnet 5'  },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-fable-5',   label: 'Claude Fable 5'   },
      { id: 'claude-opus-5',    label: 'Claude Opus 5'    },
      { id: 'claude-opus-4-6',  label: 'Claude Opus 4.6'  },
      { id: 'claude-opus-4-8',  label: 'Claude Opus 4.8'  },
      { id: 'claude-opus-4-7',  label: 'Claude Opus 4.7'  },
    ],

    countTokens(messages) {
      return messages.reduce((n, m) => n + Math.ceil((m.content || '').length / 4), 0);
    },

    async streamChat({ messages, model, apiKey, systemPrompt, effort, maxTokens, outputSchema, signal, headers: customHeaders, onChunk, onDone, onError }) {
      let res;
      try {
        res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', ...(customHeaders || {}) },
          body: JSON.stringify(buildProviderRequestBody('anthropic', {
            model,
            providerMessages: toApiMessages('anthropic', messages),
            systemPrompt: systemPrompt ?? 'You are a helpful assistant.',
            effort,
            maxTokens,
            outputSchema,
          })),
        });
      } catch (err) { onError(err); return; }

      if (!res.ok) { const txt = await res.text().catch(() => ''); onError(new Error(`Anthropic ${res.status}: ${txt.slice(0, 300)}`)); return; }

      let inputTk = 0, outputTk = 0, cacheReadTk = 0, cacheCreationTk = 0, stopReason = null;
      // Anthropic's `usage.input_tokens` on message_start counts only the
      // tokens AFTER the last cache breakpoint — cache_read_input_tokens
      // (served from cache) and cache_creation_input_tokens (written to
      // cache this call) cover the rest of the prompt. Sum all three into
      // `input` so it keeps meaning "the full prompt", same as every other
      // provider and unaffected by whether this particular call happened to
      // hit the cache — that's what keeps cost/imputed-cost math (tokens ×
      // public rate, computed identically regardless of billing) correct.
      // See docs.claude.com/en/docs/build-with-claude/prompt-caching.
      const doneUsage = () => ({
        input: inputTk + cacheReadTk + cacheCreationTk,
        output: outputTk,
        cache_read_input_tokens: cacheReadTk,
        cache_creation_input_tokens: cacheCreationTk,
        ...(stopReason ? { stopReason } : {}),
      });
      try {
        await readSSE(res, (line) => {
          if (!line.startsWith('data: ')) return;
          const raw = line.slice(6).trim();
          if (raw === '[DONE]') return;
          try {
            const evt = JSON.parse(raw);
            if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') onChunk(evt.delta.text);
            else if (evt.type === 'message_start' && evt.message?.usage) {
              inputTk = evt.message.usage.input_tokens || 0;
              cacheReadTk = evt.message.usage.cache_read_input_tokens || 0;
              cacheCreationTk = evt.message.usage.cache_creation_input_tokens || 0;
            }
            else if (evt.type === 'message_delta') { if (evt.usage) outputTk = evt.usage.output_tokens || 0; stopReason = evt.delta?.stop_reason || stopReason; }
            else if (evt.type === 'message_stop') onDone(doneUsage());
          } catch { /* skip */ }
        }, signal);
      } catch (err) {
        if (err.name === 'AbortError') onDone(doneUsage());
        else onError(err);
        return;
      }
      onDone(doneUsage());
    },
  },

  openai: {
    listModels: () => [
      { id: 'gpt-4o', label: 'GPT-4o' },
      { id: 'o3',     label: 'o3'      },
    ],

    countTokens(messages) {
      return messages.reduce((n, m) => n + Math.ceil((m.content || '').length / 4), 0);
    },

    async streamChat({ messages, model, apiKey, systemPrompt, effort, maxTokens, outputSchema, signal, headers: customHeaders, onChunk, onDone, onError }) {
      const body = buildProviderRequestBody('openai', {
        model,
        providerMessages: toApiMessages('openai', messages),
        systemPrompt,
        effort,
        maxTokens,
        outputSchema,
      });

      let res;
      try {
        res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}`, ...(customHeaders || {}) },
          body: JSON.stringify(body),
        });
      } catch (err) { onError(err); return; }

      if (!res.ok) { const txt = await res.text().catch(() => ''); onError(new Error(`OpenAI ${res.status}: ${txt.slice(0, 300)}`)); return; }

      let inputTk = 0, outputTk = 0, reasoningTk = null, stopReason = null, refusal = false, done = false;
      try {
        await readSSE(res, (line) => {
          if (!line.startsWith('data: ')) return;
          const raw = line.slice(6).trim();
          if (raw === '[DONE]') { onDone({ input: inputTk, output: outputTk, reasoning: reasoningTk, stopReason, refusal }); done = true; return; }
          try {
            const evt = JSON.parse(raw);
            const delta = evt.choices?.[0]?.delta?.content;
            if (delta) onChunk(delta);
            stopReason = evt.choices?.[0]?.finish_reason || stopReason;
            refusal = refusal || !!evt.choices?.[0]?.delta?.refusal;
            if (evt.usage) { inputTk = evt.usage.prompt_tokens || 0; outputTk = evt.usage.completion_tokens || 0; reasoningTk = evt.usage.completion_tokens_details?.reasoning_tokens ?? null; }
          } catch { /* skip */ }
        }, signal);
      } catch (err) {
        if (err.name === 'AbortError') onDone({ input: inputTk, output: outputTk, reasoning: reasoningTk, stopReason, refusal });
        else onError(err);
        return;
      }
      if (!done) onDone({ input: inputTk, output: outputTk, reasoning: reasoningTk, stopReason, refusal });
    },
  },

  google: {
    listModels: () => [
      { id: 'gemini-2.5-flash', label: 'Gemini Flash' },
      { id: 'gemini-2.5-pro',   label: 'Gemini Pro'   },
    ],

    countTokens(messages) {
      return messages.reduce((n, m) => n + Math.ceil((m.content || '').length / 4), 0);
    },

    async streamChat({ messages, tools, model, apiKey, sivantsJwt, systemPrompt, effort, maxTokens, outputSchema, signal, headers: customHeaders, onChunk, onDone, onError }) {
      let res;
      if (sivantsJwt) {
        const proxyUrl = 'https://api.sivants.com/flash/proxy';
        console.log(`[apollo] proxy request path=/flash/proxy stream=true model=${model} tools=${tools?.length || 0}`);
        try {
          res = await fetch(proxyUrl, {
            method: 'POST', signal,
            headers: { 'Authorization': `Bearer ${sivantsJwt}`, 'Content-Type': 'application/json', ...(customHeaders || {}) },
            body: JSON.stringify({
              model,
              messages: toApiMessages('google', messages),
              stream: true,
              max_tokens: 8192,
              ...(systemPrompt && { system: systemPrompt }),
              ...(tools?.length ? { tools, toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } : {}),
            }),
          });
        } catch (err) { onError(err); return; }
        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          console.warn(`[apollo] proxy error path=/flash/proxy status=${res.status} body=${txt.slice(0, 120)}`);
          if (res.status === 429) { onError(new Error('Daily Apollo quota reached. Add your own Google API key in Vault for unlimited access.')); return; }
          if (res.status === 402) { onError(new Error('Apollo requires an active Sivants subscription or trial.')); return; }
          onError(new Error(`Apollo proxy error: ${res.status}: ${txt.slice(0, 300)}`)); return;
        }
      } else {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${apiKey}`;
        const body = buildProviderRequestBody('google', {
          model,
          providerMessages: toApiMessages('google', messages),
          systemPrompt,
          effort,
          maxTokens,
          outputSchema,
        });
        try {
          res = await fetch(url, { method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...(customHeaders || {}) }, body: JSON.stringify(body) });
        } catch (err) { onError(err); return; }
        if (!res.ok) { const txt = await res.text().catch(() => ''); onError(new Error(`Google ${res.status}: ${txt.slice(0, 300)}`)); return; }
      }

      let inputTk = 0, outputTk = 0, reasoningTk = null, stopReason = null, finished = false;
      try {
        await readSSE(res, async (line) => {
          if (!line.startsWith('data: ')) return;
          try {
            const evt = JSON.parse(line.slice(6).trim());
            const text = evt.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) await onChunk(text);
            if (evt.usageMetadata) { inputTk = evt.usageMetadata.promptTokenCount || 0; outputTk = evt.usageMetadata.candidatesTokenCount || 0; reasoningTk = evt.usageMetadata.thoughtsTokenCount ?? null; }
            stopReason = evt.candidates?.[0]?.finishReason || stopReason;
            if (stopReason && stopReason !== 'FINISH_REASON_UNSPECIFIED') { onDone({ input: inputTk, output: outputTk, reasoning: reasoningTk, stopReason }); finished = true; }
          } catch { /* skip */ }
        }, signal);
      } catch (err) {
        if (err.name === 'AbortError') onDone({ input: inputTk, output: outputTk, reasoning: reasoningTk, stopReason });
        else onError(err);
        return;
      }
      if (!finished) onDone({ input: inputTk, output: outputTk, reasoning: reasoningTk, stopReason });
    },
  },

  local: {
    listModels: () => [{ id: 'llama3', label: 'Local Model' }],

    countTokens(messages) {
      return messages.reduce((n, m) => n + Math.ceil((m.content || '').length / 4), 0);
    },

    async streamChat({ messages, model, apiKey: baseUrl, systemPrompt, signal, headers: customHeaders, onChunk, onDone, onError }) {
      const base = (baseUrl || 'http://localhost:11434/v1').replace(/\/$/, '');
      const msgs = [];
      if (systemPrompt) msgs.push({ role: 'system', content: systemPrompt });
      msgs.push(...toApiMessages('openai', messages));

      let res;
      try {
        res = await fetch(`${base}/chat/completions`, {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json', ...(customHeaders || {}) },
          body: JSON.stringify({ model, stream: true, messages: msgs }),
        });
      } catch (err) { onError(err); return; }

      if (!res.ok) { const txt = await res.text().catch(() => ''); onError(new Error(`Local endpoint ${res.status}: ${txt.slice(0, 300)}`)); return; }

      let inputTk = 0, outputTk = 0, done = false;
      try {
        await readSSE(res, (line) => {
          if (!line.startsWith('data: ')) return;
          const raw = line.slice(6).trim();
          if (raw === '[DONE]') { onDone({ input: inputTk, output: outputTk }); done = true; return; }
          try {
            const evt = JSON.parse(raw);
            const delta = evt.choices?.[0]?.delta?.content;
            if (delta) onChunk(delta);
            if (evt.usage) { inputTk = evt.usage.prompt_tokens || 0; outputTk = evt.usage.completion_tokens || 0; }
          } catch { /* skip */ }
        }, signal);
      } catch (err) {
        if (err.name === 'AbortError') onDone({ input: inputTk, output: outputTk });
        else onError(err);
        return;
      }
      if (!done) onDone({ input: inputTk, output: outputTk });
    },
  },
};

// ── Exports ───────────────────────────────────────────────────

export function getAdapter(provider) { return adapters[provider] || adapters.anthropic; }

export function listAllModels() {
  return Object.entries(adapters).map(([provider, a]) => ({ provider, models: a.listModels() }));
}

/**
 * Non-streaming chat — returns { text, usage }. Used by MCP orbit_chat_send.
 */
// #8581 — the catch-all for chat.js model calls. A local model is not a
// provider request; every other call asks the AI access gate first and is
// refused with AI_ACCESS_REQUIRED unless its call type is allowed.
async function assertChatAiAccess({ callType, apiKey, provider }) {
  if (provider === 'local') return;
  const gate = getAiAccessGate();
  if (apiKey) await gate.authorizeOwnKey({ callType, provider });
  else await gate.authorizeSivantsProxy({ callType });
}

export async function chatOnce({ messages, provider, model, apiKey, systemPrompt, effort, maxTokens, outputSchema, headers, signal, callType = 'unclassified', project = null }) {
  if (isRetiredModel(model)) throw new Error(retiredModelNotice(model));
  await assertChatAiAccess({ callType, apiKey, provider, project });
  const adapter = getAdapter(provider);
  let fullText = '';
  let usage = { input: 0, output: 0 };
  let resolved = false;

  await new Promise((resolve, reject) => {
    adapter.streamChat({
      messages, model, apiKey,
      systemPrompt: systemPrompt ?? 'You are a helpful assistant.',
      effort,
      maxTokens,
      outputSchema,
      signal,
      headers,
      onChunk: (t)   => { fullText += t; },
      onDone:  (u)   => { if (resolved) return; resolved = true; if (u) usage = u; resolve(); },
      onError: (err) => { if (resolved) return; resolved = true; reject(err); },
    });
  });

  return { text: fullText, usage };
}

// ── Memory extraction (background, non-blocking) ──────────────

function filterTaskPhrasedBullets(extractedText) {
  if (!extractedText || /^none$/i.test(extractedText.trim())) return extractedText;

  const TASK_START_PATTERNS = [
    /^user wants\b/i,
    /^user is\s/i,
    /^user would like\b/i,
    /^user needs\b/i,
    /^user asked\b/i,
    /^user requested\b/i,
    /^user said\b/i,
    /^goal\s/i,
    /^goal:/i,
    /^task\s/i,
    /^task:/i,
    /^currently\b/i,
    /^working on\b/i,
  ];

  const TASK_CONTAINS_PATTERNS = [
    /currently working on/i,
    /\bgoal:/i,
    /\btask:/i,
    /coordinator mode/i,
    /\bis currently\b/i,
  ];

  const lines = extractedText.split('\n');
  const kept = [];
  for (const line of lines) {
    const stripped = line.replace(/^[\s\-\*•]+/, '').trim();
    if (!stripped) {
      kept.push(line);
      continue;
    }
    const isTaskStart = TASK_START_PATTERNS.some(rx => rx.test(stripped));
    const isTaskContains = TASK_CONTAINS_PATTERNS.some(rx => rx.test(stripped));
    if (isTaskStart || isTaskContains) {
      console.log(`[memory-filter] Rejected task-phrased bullet: ${stripped.slice(0, 80)}`);
      continue;
    }
    kept.push(line);
  }

  const hasContent = kept.some(l => l.replace(/^[\s\-\*•]+/, '').trim().length > 0);
  if (!hasContent) return 'NONE';
  return kept.join('\n');
}

export async function extractAndSaveMemory({ messages, assistantText, provider, apiKey, project }) {
  const extractionModel = EXTRACTION_MODELS[provider];
  if (!extractionModel || !apiKey) return;

  const convo = normalizeToolHistory(messages)
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m._orbitToolData
      ? modelToolText(m._orbitToolData.value, { source: 'derived-memory-tool-data' }, 500)
      : _redactToolText(m.content || '', 500)}`)
    .join('\n');

  try {
    const { text } = await chatOnce({
      messages: [{ role: 'user', content: `${MEMORY_EXTRACTION_PROMPT}\n\n${modelToolText({ transcript: convo, assistant: _redactToolText(assistantText, 500) }, { source: 'derived-memory-transcript' })}` }],
      provider,
      model: extractionModel,
      apiKey,
      systemPrompt: 'You are a memory extractor. Extract only durable facts as a bullet list, or respond NONE.',
    });
    const filtered = filterTaskPhrasedBullets(text);
    if (filtered && !/^none$/i.test(filtered.trim())) {
      const data = cleanToolValue(filtered);
      appendMemoryItems('global', data);
      if (project) appendMemoryItems(project, data);
    }
  } catch { /* non-fatal */ }
}

// ── Agentic loop + POST /chat SSE endpoint ────────────────────

/**
 * Dispatch a single non-streaming call to the appropriate provider.
 * Returns { text, toolCalls, usage, _raw }.
 */
async function callOnce(provider, apiKey, { messages, tools, model, systemPrompt, signal, sivantsJwt, callType, openAiSivantsCovered = false, anthropicSivantsCovered = false, callOpenAiSivantsFn = null, callAnthropicSivantsFn = null, continuation = null, toolChoice = 'auto' }) {
  await assertChatAiAccess({ callType: callType || 'unclassified', apiKey: (openAiSivantsCovered || anthropicSivantsCovered) ? null : apiKey, provider });
  if (callType === 'apollo_chat') console.log(`[apollo:tokens] ${JSON.stringify({ model, ...apolloPromptBreakdown(systemPrompt, tools, messages) })}`);
  // Bound every non-streaming provider call with a several-minute hard ceiling so a
  // hung proxy/endpoint on any agentic-loop iteration cannot block forever
  // (audit #2334). Combined with the caller's signal so a client disconnect
  // still aborts. A timeout aborts with a TimeoutError, which propagates out
  // of callOnce so the agentic loop's catch routes it to finish().
  // The route watchdog owns the five-minute terminal. This slightly later
  // transport timeout is only a backstop if the watchdog itself cannot run.
  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(CHAT_MODEL_HARD_TIMEOUT_MS + 30_000)])
    : AbortSignal.timeout(CHAT_MODEL_HARD_TIMEOUT_MS + 30_000);

  if (provider === 'anthropic') {
    if (anthropicSivantsCovered) {
      return callOpenAiSivantsOnce({ callOpenAiSivantsFn: callAnthropicSivantsFn, messages, tools, model, systemPrompt, signal: combinedSignal, callType, toolChoice, continuation });
    }
    return callAnthropicOnce({ messages, tools, model, apiKey, systemPrompt, signal: combinedSignal, toolChoice });
  }
  if (provider === 'openai') {
    // Covered first, mirroring the google adapter's JWT-before-key precedence.
    // Without a Sivants session openAiSivantsCovered is false and the BYOK call
    // below runs exactly as it always has.
    if (openAiSivantsCovered) {
      return callOpenAiSivantsOnce({ callOpenAiSivantsFn, messages, tools, model, systemPrompt, signal: combinedSignal, callType, toolChoice, continuation });
    }
    return callOpenAIOnce({ base: 'https://api.openai.com/v1', messages, tools, model, apiKey, systemPrompt, signal: combinedSignal, toolChoice });
  }
  if (provider === 'google') {
    return callGoogleOnce({ messages, tools, model, apiKey, sivantsJwt, systemPrompt, signal: combinedSignal, callType, toolChoice });
  }
  if (provider === 'local') {
    const base = (apiKey?.startsWith('http') ? apiKey : 'http://localhost:11434/v1').replace(/\/$/, '');
    return callOpenAIOnce({ base, messages, tools, model, apiKey: 'local', systemPrompt, signal: combinedSignal, apiFlavor: 'local', toolChoice });
  }
  throw new Error(`Unknown provider: ${provider}`);
}

/**
 * Mount POST /chat SSE endpoint.
 * @param {import('express').Express} app
 * @param {{ getSecret: Function, config?: object }} opts
 */
export function mountChatRoutes(app, { getSecret, config, onQueue, broadcast, isGeminiDisabled, geminiDisabledReason, isSivantsDeepseekDispatcherEnabled, resolveApolloChatModel = null, getBuilderStatus, getProjectStatus, callSivants, callOpenAiSivants = null, callAnthropicSivants = null, kickOffMemtracePreflight, _recordApiUsage, onAssistantMessage, spendGate = null, requireApolloMobileToken = null, enumerateExternalMcpTools = _enumerateExternalMcpTools, apolloToolBase = null }) {
  const handleChat = async (req, res) => {
    let {
      messages, provider = 'anthropic', model, project,
      id: _bodyId, conversationId: _bodyConvId, handoffContext, systemOverride, createdAt,
      _apollo = false, _guidedQuestionRail = false, guidedQuestionRail = false,
      _apolloOnboardingTurnTrace = null,
    } = req.body || {};
    if (isRetiredModel(model)) return res.status(400).json({ error: retiredModelNotice(model) });
    // #8581 — apollo_chat is allowed for the meeting assistant only. This chat
    // route asks the gate before any model work and is refused without a call.
    if (provider !== 'local') {
      try {
        await getAiAccessGate().authorize({ callType: 'apollo_chat' });
      } catch (err) {
        return res.status(403).json({ error: err.message, code: err.code || AI_ACCESS_REQUIRED });
      }
    }
    const conversationId = _bodyConvId || _bodyId;
    const apolloGuidedQuestionRail = _apollo === true && (_guidedQuestionRail === true || guidedQuestionRail === true);
    // The verified user text for this turn. Same extractor the guided intent
    // classifier uses, so an assistant message, an [ACTION:...] marker or a
    // synthetic turn can never be passed off as something the user asked for.
    const apolloLatestUserText = latestApolloUserAnswerText(Array.isArray(messages) ? messages : []);

    // Runtime overrides resolve before the absolute covered Luna onboarding pin.
    if (apolloGuidedQuestionRail) {
      let _convoModel = String(process.env.ORBIT_ONBOARDING_CONVO_MODEL || '').trim();
      if (!_convoModel) { try { _convoModel = String(loadConfig()?.settings?.onboardingConvoModel || '').trim(); } catch { /* use default */ } }
      if (!_convoModel) _convoModel = ORBIT_LUNA_MODEL;
      if (_convoModel) {
        model = _convoModel;
        if (/^claude/i.test(_convoModel)) provider = 'anthropic';
        else if (/^gemini/i.test(_convoModel)) provider = 'google';
        else if (/^gpt/i.test(_convoModel)) provider = 'openai';
        // deepseek keeps provider 'google' (routed via the Sivants deepseek dispatcher).
      }
    }

    // An explicit BYOK selection keeps its provider and model. Included clients
    // use the server setting, so desktop/mobile cannot drift on the default.
    const explicitByok = req.body?._apolloByok === true || req.body?.modelSource === 'byok'
      || config?.settings?.apolloUseOwnKey === true
      || (['anthropic', 'openai', 'local'].includes(provider) && !!model && !['claude-haiku-5-5', 'gpt-6-luna', 'gpt-5.6-luna'].includes(model));
    if (_apollo === true && !apolloGuidedQuestionRail && !explicitByok) {
      const resolved = typeof resolveApolloChatModel === 'function'
        ? resolveApolloChatModel()
        : resolveIncludedApolloChatModel(config);
      model = typeof resolved === 'string' ? resolved : resolved.model;
      provider = /^claude/i.test(model) ? 'anthropic' : /^gpt/i.test(model) ? 'openai' : 'google';
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: '"messages" array is required.' });
    }

    // SSE headers
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();

    // ── SSE watchdog state (audit #2334) ──────────────────────
    // Every /chat request must terminate with exactly one done/error SSE
    // event. The watchdog (started before the agentic loop) converts any
    // silent hang into a visible error. lastSendAt is refreshed by send().
    let lastSendAt = Date.now();
    let modelRequestStartedAt = null;
    let watchdogTimer = null;
    let apolloTrace = null;
    const clearWatchdog = () => {
      if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
    };
    const withModelRequestInFlight = async (request) => {
      modelRequestStartedAt = Date.now();
      try { return await request(); }
      finally { modelRequestStartedAt = null; }
    };

    const send = (obj) => {
      lastSendAt = Date.now();
      updateApolloChatTrace(apolloTrace, obj);
      updateLiveApolloOnboardingSseTrace(_apolloOnboardingTurnTrace, obj);
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };
    const heartbeat = setInterval(() => {
      if (res.writableEnded) { clearInterval(heartbeat); return; }
      res.write(': heartbeat\n\n');
    }, 30_000);
    const clearHeartbeat = () => clearInterval(heartbeat);
    res.on('close', clearHeartbeat);
    res.on('finish', clearHeartbeat);

    // #4417 — onboarding build-phase confirmation turns: the server already pushed the
    // full narration (drafted prompt / "queued — go approve"), so a model ack here just
    // duplicates it and makes the turn feel like "blam". Close the turn with an empty
    // done event — no model call, no assistant bubble (the client skips empty replies).
    if (req.body?._apolloSkipReply === true) {
      clearHeartbeat();
      send({ type: 'done', usage: { input: 0, output: 0 }, byok: false, model: model || null, provider: 'none', skipped: true });
      if (!res.writableEnded) res.end();
      return;
    }

    const notifyUI = (message, type = 'error') => {
      send({ type: 'toast', message, toastType: type, severity: type });
    };

    // Guided onboarding routing remains independent from account usage reporting.
    const _guidedOnboardingEngaged = (() => {
      try { return isGuidedOnboardingEngaged(loadConfig()); } catch { return false; }
    })();
    // Covered assistant admission is account-wide at the API. Local usage
    // estimates cannot block or grant a turn; BYOK stays outside that allowance.

    // Project-scoped vault lookup: unscoped keys (projects:[]) are always available;
    // scoped keys only return when called from a matching project context.
    if (_apollo === true && !apolloGuidedQuestionRail) project = resolveApolloRequestedProject(apolloLatestUserText, project, config?.projects);
    const projectSlug = project || null;
    if (_apollo === true) {
      apolloTrace = createApolloChatTrace({ conversationId, project: projectSlug, provider, model });
    }

    // True for EVERY turn of the guided flow - not just the Q1/Q2 question rail, which
    // is what apolloGuidedQuestionRail covers. The build, pieces, app-icon and
    // foundation beats, and any general Orbit action a user takes during them, are all
    // in scope.
    const _guidedOnboardingChatTurn = _apollo === true && _guidedOnboardingEngaged;
    // The user's own words for this turn, kept so a failed turn can hand them back
    // instead of silently discarding what they asked for. Read from the last user
    // message rather than any classified/cleaned form: if the turn failed, no
    // classification of it can be trusted to represent what they meant.
    const _latestUserRequestText = (() => {
      try {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (!m || m.role !== 'user') continue;
          const text = typeof m.content === 'string'
            ? m.content
            : (Array.isArray(m.parts) ? m.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : '');
          if (text && text.trim()) return text.trim();
        }
      } catch { /* diagnostics only - never block a turn on this */ }
      return '';
    })();
    // Skipped for onboarding: this reroute emits a notice promising a Claude Haiku
    // fallback that the keyless pin below then overrides, and the fallback itself is an
    // anthropic BYOK provider a keyless user has no key for.
    if (!_guidedOnboardingChatTurn && provider === 'google' && typeof isGeminiDisabled === 'function') {
      const requestedGeminiModel = model || PROVIDER_DEFAULTS.google;
      if (isGeminiDisabled(requestedGeminiModel)) {
        const reason = (typeof geminiDisabledReason === 'function' ? geminiDisabledReason(requestedGeminiModel) : 'unknown') || 'unknown';
        console.warn('[chat] Gemini model disabled at boot - rerouting Apollo request to claude-haiku-5-5. Model:', requestedGeminiModel, 'Reason:', reason.slice(0, 200));
        send({ type: 'notice', message: `Apollo model ${requestedGeminiModel} disabled - schema validation failed at boot. Falling back to Claude Haiku.` });
        provider = 'anthropic';
        model = 'claude-haiku-5-5';
      }
    }

    // Guided onboarding is keyless by promise, so it does not consult a provider.
    //
    // The onboarding screen says "During alpha, everything's unlocked - no API keys or
    // subscription needed", and the user is on Sivants credits with no vault secrets.
    // Everything below this point - the google/deepseek branches, getProviderApiKey,
    // and the catch-all "No API key for X" refusal - resolves a NAMED BYOK PROVIDER
    // from whatever the client sent. The client sends settings.apolloProvider, which
    // GET /api/apollo/models seeds from APOLLO_DEFAULT_MODEL, which is an OpenAI model
    // row. That is how an onboarding chat turn came back as
    //   [Error: No API key for "openai". Open Vault and add a secret named "openai".]
    // on an ordinary reply. Rather than repointing the default at some other provider
    // (which only moves the problem), an onboarding turn is pinned to Apollo's own
    // Sivants transport here and the provider question is not asked at all. See
    // src/apollo/onboarding-model-routing.js for the full trace and the constants.
    //
    // Deliberately placed AFTER the Gemini boot-check reroute above: that branch can
    // set provider='anthropic', which for a keyless user is the same defect wearing a
    // different provider name. This is the last word on routing for these turns.
    const _onboardingRoute = resolveGuidedOnboardingChatRoute({
      apollo: _apollo === true,
      guidedOnboardingEngaged: _guidedOnboardingChatTurn,
      requestedProvider: provider,
      requestedModel: model,
      hasSivantsSession: (() => {
        try { return !!getSecret('sivants-jwt'); } catch { return false; }
      })(),
    });
    if (_onboardingRoute.keyless) {
      if (!_onboardingRoute.ok) {
        // The only genuine blocker on this path is an absent Sivants session, and the
        // answer to that is signing in - never a vault secret. Degrade honestly and
        // stop; the guided rail's own deterministic narration has already been pushed
        // over SSE, so onboarding does not lose its place.
        console.warn(`[apollo:onboarding] keyless chat route refused reason=${_onboardingRoute.reason} requested_provider=${_onboardingRoute.requestedProvider || 'none'}`);
        // Also narrate it into the onboarding stream: a refusal the rail never mentions
        // is the silent-drop failure again, just earlier in the turn.
        if (typeof broadcast === 'function') {
          try {
            broadcast({
              type: 'apollo-onboarding-turn',
              event: 'onboarding_turn_unserved',
              text: _onboardingRoute.message,
              project: 'qubic',
              ts: Date.now(),
            });
          } catch { /* the SSE error below is still delivered */ }
        }
        clearHeartbeat();
        clearWatchdog();
        send({ type: 'error', message: _onboardingRoute.message, code: 'APOLLO_ONBOARDING_NO_SESSION', onboarding: true });
        send({ type: 'done', usage: { input: 0, output: 0 }, byok: false, model: null, provider: 'none', blocked: true });
        if (!res.writableEnded) res.end();
        return;
      }
      if (_onboardingRoute.overridden || _onboardingRoute.requestedModel !== _onboardingRoute.model) {
        console.log(`[apollo:onboarding] keyless chat route: requested provider=${_onboardingRoute.requestedProvider || 'none'} model=${_onboardingRoute.requestedModel || 'none'} -> covered transport=${_onboardingRoute.transport} model=${_onboardingRoute.model}`);
      }
      provider = _onboardingRoute.transport;
      model = _onboardingRoute.model;
    }

    // Get API key
    let apiKey;
    try {
      apiKey = _guidedOnboardingChatTurn ? null : getProviderApiKey(getSecret, provider, projectSlug);
    }
    catch (err) { send({ type: 'error', message: `Vault error: ${err.message}. Run 'orbit vault init' first.` }); res.end(); return; }

    let sivantsJwt = null;
    let deepseekSivantsManaged = false;
    // True when this turn runs on Sivants' own covered OpenAI transport
    // (/ai/llm-proxy) rather than a user's OpenAI key.
    let openAiSivantsCovered = false;
    let anthropicSivantsCovered = false;
    if (provider === 'google') {
      // JWT takes priority — check it before any vault Google key so proxy path wins for Sivants users
      try { sivantsJwt = getSecret('sivants-jwt'); } catch { /* ignore */ }

      if (!sivantsJwt) {
        // No JWT — BYOK path: try sivants-gemini, gemini, then the 'google' key already in apiKey
        if (!apiKey) {
          try { apiKey = getSecret('sivants-gemini', projectSlug); } catch { /* ignore */ }
        }
        if (!apiKey) {
          try { apiKey = getSecret('gemini', projectSlug); } catch { /* ignore */ }
        }
        if (!apiKey) {
          send({ type: 'error', message: 'Apollo needs a Google API key. Sign in to Sivants (Settings → Account) for included Apollo, or add your Google API key in Vault.' });
          res.end(); return;
        }
      }

      // DIAG-1301: log resolved routing for google provider
      console.log('[DIAG-1301] /chat google key resolution: sivantsJwt=' + (sivantsJwt ? 'set (proxy)' : 'null') + ' apiKey=' + (apiKey ? (apiKey.slice(0, 10) + '...') : 'null'));
    } else if (!explicitByok && _apollo === true && provider === 'anthropic' && model === 'claude-haiku-5-5') {
      try { sivantsJwt = getSecret('sivants-jwt'); } catch { /* ordinary key fallback */ }
      anthropicSivantsCovered = !!sivantsJwt;
      if (!sivantsJwt && !apiKey) {
        send({ type: 'error', code: 'CHAT_PROVIDER_KEY_MISSING', message: 'Sign in to Sivants in Settings → Account for included Apollo, or add an Anthropic API key in Vault.' });
        res.end(); return;
      }
    } else if ((!explicitByok || _guidedOnboardingChatTurn) && resolveCoveredOpenAiRoute({ apollo: _apollo === true, provider, model, hasSivantsSession: false, hasByokKey: !!apiKey }).applies) {
      // #6987 — the covered OpenAI transport, wired the same way the google
      // adapter is: a present Sivants JWT wins and the turn goes to the covered
      // proxy; with no JWT the turn falls through to the user's own key exactly
      // as before. Scoped to Apollo turns on a model Sivants actually carries, so
      // a BYOK user on gpt-4o (or a non-Apollo /chat caller) never enters here and
      // is untouched.
      let _jwt = null;
      try { _jwt = getSecret('sivants-jwt'); } catch { /* ignore */ }
      const _openAiRoute = resolveCoveredOpenAiRoute({
        apollo: _apollo === true, provider, model, hasSivantsSession: !!_jwt, hasByokKey: !!apiKey,
      });
      if (_openAiRoute.covered) {
        sivantsJwt = _jwt;
        openAiSivantsCovered = true;
        console.log(`[apollo] covered OpenAI model ${model} — routing through the Sivants llm-proxy.`);
      } else if (_openAiRoute.needsKey) {
        send({
          type: 'error',
          code: 'CHAT_PROVIDER_KEY_MISSING',
          provider,
          message: `I couldn't send that: ${model} is included with Sivants, but this Orbit isn't signed in and there's no "openai" key in Vault either. Open Settings → Account and sign in, then send it again.`,
        });
        res.end(); return;
      }
    } else if (provider === 'deepseek' && _apollo === true && !apiKey) {
      // #3896 — Apollo user explicitly picked DeepSeek but has no BYOK "deepseek"
      // vault key. The Sivants-managed DeepSeek proxy only needs a valid Sivants
      // JWT, so route through it when signed in instead of failing with
      // "No API key". The authoritative session check happens downstream in
      // callDeepseekApi (it throws DeepseekUnavailableError if the session is
      // invalid); a present JWT is the local signal that we're signed in.
      // BYOK deepseek users (apiKey present) skip this branch and keep the
      // direct adapter path below.
      try { sivantsJwt = getSecret('sivants-jwt'); } catch { /* ignore */ }
      if (sivantsJwt) {
        deepseekSivantsManaged = true;
        // Reuse the proven Gemini-dispatcher formatting path: build messages and
        // tools in Gemini shape, then the DeepSeek loop bridges to the Sivants
        // proxy via callSivants. Forcing provider='google' here drives that path.
        provider = 'google';
        console.log('[apollo] DeepSeek selected with no BYOK key — routing through Sivants managed proxy.');
      } else {
        send({ type: 'error', message: 'Apollo DeepSeek needs you signed in to Sivants (Settings → Account), or a "deepseek" secret in Vault for direct API access.' });
        res.end(); return;
      }
    } else if (!apiKey) {
      // Reachable only OUTSIDE guided onboarding now (the keyless pin above returns
      // before this for onboarding turns), so a BYOK instruction is the correct and
      // actionable answer here - but it is still copy a person reads in a chat bubble,
      // not a provider dump. Say what happened, name the model, then the fix.
      send({
        type: 'error',
        code: 'CHAT_PROVIDER_KEY_MISSING',
        provider,
        message: `I couldn't send that: this chat is set to ${provider}${model ? ` (${model})` : ''}, which runs on your own API key, and there isn't one saved yet. Add a secret named "${provider}" in Vault, or switch back to an included model - then send it again.`,
      });
      res.end(); return;
    }

    // ── Coveredness, stated once (#6987) ──────────────────────────────────
    // "Covered" means: this turn is carried by Sivants' own transport on the
    // user's included access, not by a key they supplied. It is a property of the
    // TRANSPORT, and every downstream decision that used to be spelled
    // `provider === 'google'` was really asking this question — which is exactly
    // why restoring the Luna default silently killed Apollo's whole tool surface
    // the last time it was tried.
    const isCoveredSivantsTurn = (provider === 'google' && !!sivantsJwt)
      || deepseekSivantsManaged
      || openAiSivantsCovered || anthropicSivantsCovered;
    // The wire FORMAT this turn speaks. The covered OpenAI transport is fed a
    // Gemini-shaped body (server.js translates it at the proxy boundary and
    // translates the response back), so message/tool shaping for it must be
    // Gemini's, while `provider` stays honestly 'openai' for logging and billing.
    let wireProvider = openAiSivantsCovered || anthropicSivantsCovered ? 'google' : provider;

    const ac = new AbortController();
    res.on('close',  () => { clearWatchdog(); ac.abort(); });
    res.on('error',  () => { clearWatchdog(); });
    res.on('finish', () => { clearWatchdog(); });

    // Build system prompt
    const projectConfig    = config?.projects?.[project] || null;
    const pinnedRules      = config?.settings?.pinnedRules || '';
    // Belt-and-suspenders guard: handoffContext is only valid on the first turn of a conversation.
    // If the dashboard sends it on a subsequent turn (regression), ignore it and log a warning.
    const effectiveHandoffContext = (messages.length > 1 && handoffContext) ? null : handoffContext;
    if (messages.length > 1 && handoffContext) {
      console.warn('[chat] handoffContext received on non-first turn (messages.length=%d) — ignoring. Dashboard regression detected.', messages.length);
    }
    // Determine builder status for Apollo Planner-only guard (#1489)
    // #6987 — `provider === 'google'` here meant "this is an Apollo turn on the
    // covered transport", not "this turn is Gemini". Left as a Google-only test it
    // would drop the Planner-only guard (#1489) from every covered Luna turn.
    const noBuilder = (wireProvider === 'google' && typeof getBuilderStatus === 'function')
      ? !getBuilderStatus().hasBuilder
      : false;

    let systemPrompt     = systemOverride
      ? systemOverride
      : buildSystemPrompt({ project, projectConfig, provider: wireProvider, model, handoffContext: effectiveHandoffContext, createdAt, pinnedRules, noBuilder });

    if (_apollo === true && !apolloGuidedQuestionRail) systemPrompt += APOLLO_EXECUTION_INSTRUCTIONS + `\nTask project for this turn: ${projectSlug || 'global; resolve the requested project before repository work'}.`;

    // Debug: log first 500 chars of system prompt to confirm size and formatting rules
    console.log('[chat] system prompt preview (first 500 chars):', systemPrompt.slice(0, 500));
    console.log('[chat] system prompt total length (chars):', systemPrompt.length, '≈', Math.round(systemPrompt.length / 4), 'tokens');

    let adapter       = getAdapter(provider);
    let resolvedModel = model || PROVIDER_DEFAULTS[provider] || adapter.listModels()[0]?.id;
    let modelSource   = model ? 'config' : 'default';
    // #4732 — Route apollo_chat to DeepSeek only when the RESOLVED apollo_chat
    // tier model is itself a DeepSeek model. The old code forced deepseek-v4-pro
    // whenever the legacy dispatcher flag was on, so a turn that resolved to
    // Flash-Lite still dispatched to DeepSeek Pro. Resolve the authoritative
    // model and match the dispatch to it.
    const dispatcherEnabled = typeof isSivantsDeepseekDispatcherEnabled === 'function'
      && isSivantsDeepseekDispatcherEnabled();
    let resolvedApolloChatModel = null;
    if (_apollo === true && (dispatcherEnabled || deepseekSivantsManaged)) {
      try {
        resolvedApolloChatModel = typeof resolveApolloChatModel === 'function'
          ? (() => { const r = resolveApolloChatModel(); return typeof r === 'string' ? r : r.model; })()
          : getSivantsModel('apollo_chat', loadConfig());
      } catch (err) {
        console.warn('[apollo:/chat] apollo_chat model resolution failed (continuing):', err?.message || err);
        resolvedApolloChatModel = null;
      }
    }
    const deepseekDispatch = resolveApolloChatDeepseekDispatch({
      apollo: _apollo === true,
      provider,
      deepseekSivantsManaged,
      dispatcherEnabled,
      resolvedApolloChatModel,
      requestedModel: model,
    });
    const deepseekChatEnabled = deepseekDispatch.useDeepseek;
    const deepseekDispatchModel = deepseekDispatch.deepseekModel || DEEPSEEK_CHAT_MODEL;
    if (_apollo) console.log(`[apollo:/chat] dispatch decision useDeepseek=${deepseekChatEnabled} model=${deepseekChatEnabled ? deepseekDispatchModel : (resolvedApolloChatModel || resolvedModel)} dispatcherEnabled=${dispatcherEnabled} managed=${deepseekSivantsManaged}`);
    // Gemini boot-check fallback: reroute only the specific model that failed
    // a genuine schema-rejection check. Other Gemini models remain available.
    // `!_onboardingRoute.keyless`: this reroute swaps in provider='anthropic', which a
    // keyless onboarding user has no key for - it would re-open the exact hole the
    // route pin above closes, just under a different provider name. Onboarding stays
    // on the covered transport; if that model is genuinely disabled the turn fails
    // visibly there rather than being handed a vault demand.
    if (!_onboardingRoute.keyless && provider === 'google' && typeof isGeminiDisabled === 'function' && isGeminiDisabled(resolvedModel)) {
      const reason = (typeof geminiDisabledReason === 'function' ? geminiDisabledReason(resolvedModel) : 'unknown') || 'unknown';
      console.warn('[chat] Gemini model disabled at boot - rerouting Apollo request to claude-haiku-5-5. Model:', resolvedModel, 'Reason:', reason.slice(0, 200));
      send({ type: 'notice', message: `Apollo model ${resolvedModel} disabled - schema validation failed at boot. Falling back to Claude Haiku.` });
      provider = 'anthropic';
      wireProvider = provider;
      model = 'claude-haiku-5-5';
      adapter = getAdapter(provider);
      resolvedModel = model;
      modelSource = 'schema-fallback';
    }
    if (deepseekChatEnabled) {
      resolvedModel = deepseekDispatchModel;
      modelSource = 'deepseek-dispatcher';
    }
    if (_apollo) console.log(`[apollo] model=${resolvedModel} source=${modelSource}`);
    const toolExecutor  = createToolExecutor(config || { projects: {}, globalContextDir: null }, { onQueue, broadcast, callSivants, kickOffMemtracePreflight });
    const apolloSystemOverrideTools = (_apollo === true && systemOverride)
      ? { allowedToolNames: APOLLO_MODEL_FACING_TOOL_NAMES, apolloCompact: true, apolloOnboarding: _guidedOnboardingChatTurn }
      : null;
    const tools         = apolloGuidedQuestionRail
      ? []
      : systemOverride && _apollo !== true
      ? []
      : formatToolsForProvider(wireProvider, apolloSystemOverrideTools || {});

    // Context authority does not disable capabilities. Refresh from the live
    // registry every turn; provider formatting is independent of billing.
    let externalToolNames = new Map();
    if (_apollo === true && !apolloGuidedQuestionRail) {
      try {
        const externalDecls = await enumerateExternalMcpTools({ projectSlug, sessionId: conversationId, signal: ac.signal });
        externalToolNames = addExternalTurnTools(wireProvider, tools, externalDecls);
      } catch (err) {
        send({ type: 'notice', message: `Connected tools could not be refreshed: ${err.message}. Reconnect the server and retry this turn.` });
      }
    }

    if (apolloTrace) {
      apolloTrace.provider = deepseekChatEnabled ? 'deepseek' : provider;
      apolloTrace.model = resolvedModel;
      apolloTrace.toolCount = Array.isArray(tools?.[0]?.functionDeclarations) ? tools[0].functionDeclarations.length : (Array.isArray(tools) ? tools.length : 0);
      console.log('[apollo:/chat] start', JSON.stringify(apolloTrace));
    }
    if (_apolloOnboardingTurnTrace) {
      _apolloOnboardingTurnTrace.selectedProvider = deepseekChatEnabled ? 'deepseek' : provider;
      _apolloOnboardingTurnTrace.selectedModel = resolvedModel;
    }

    // ── Credit check (before sending) ──
    // Use project-scoped wrapper so BYOK detection respects key scoping
    const getSecretScoped = (svc) => {
      if (provider === 'google' && svc === 'google' && apiKey) return apiKey;
      return getProviderApiKey(getSecret, svc, projectSlug);
    };
    const byok = !isCoveredSivantsTurn && isByok(provider, getSecretScoped);
    if (!byok && !isCoveredSivantsTurn) {
      const creditCheck = await canSendMessage(provider, resolvedModel, getSecretScoped);
      if (!creditCheck.allowed) {
        send({ type: 'error', message: creditCheck.reason });
        res.end();
        return;
      }
      // Send estimated cost as metadata
      send({ type: 'credit_estimate', estimate: creditCheck.estimate, balance: creditCheck.balance, byok: false });
    } else {
      send({ type: 'credit_estimate', estimate: 0, balance: null, byok });
    }

    // Convert client messages to provider-specific API format
    let apiMessages     = toApiMessages(wireProvider, messages);
    let accumulatedText = '';
    let totalUsage      = { input: 0, output: 0 };
    let terminalSent       = false;
    let toolsUsed       = false;
    let activeProvider  = deepseekChatEnabled ? 'deepseek' : provider;
    let proxyContinuation = null;
    let fallbackUsed = false;
    let toolAuthorizationRejected = false;
    let responseCovered = false;
    let answeredModel = null;
    const completedToolResults = new Map();
    const canonicalToolInput = value => Array.isArray(value) ? value.map(canonicalToolInput)
      : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalToolInput(value[key])])) : value;
    const toolExecutionKey = tc => JSON.stringify([tc.name, canonicalToolInput(tc.input)]);
    const continuationIdentity = { conversationId, turn: Symbol('apollo-turn') };
    let actionExecutedThisIteration = false;
    // Apollo normally lets the model answer conversational turns directly. If
    // it promises a live check (or receives a live-state question) without
    // issuing a tool call, one corrective iteration requires a read-only tool.
    // This remains a one-shot retry, not a blanket tool requirement.
    let apolloRequiredToolRetry = false;
    const apolloTurnLifecycleRecords = [];
    const resolveChatBillingSource = (recordProvider = activeProvider, recordModel = resolvedModel) => {
      // #6987 — covered OpenAI turns bill to Sivants like every other covered
      // turn. Without this a Luna turn on included credits was recorded as BYOK.
      const usesSivantsProxy = (recordProvider === 'google' && !!sivantsJwt)
        || deepseekSivantsManaged
        || (recordProvider === 'openai' && openAiSivantsCovered)
        || (recordProvider === 'anthropic' && anthropicSivantsCovered);
      return resolveApiUsageBillingSource({
        provider: recordProvider,
        model: recordModel,
        isByok: byok && !usesSivantsProxy,
        modelOverride: usesSivantsProxy ? 'sivants' : null,
      });
    };
    // #6987 — THE regression this whole change exists to undo. Written as
    // `provider === 'google'`, this silently disabled Apollo's entire [ACTION:...]
    // surface for any turn that was not literally Gemini: with the Luna default
    // restored, "queue a prompt" would once again produce a reply and no action.
    // The question it must ask is whether the turn is on a covered Sivants
    // transport at all — plus BYOK Google, which has always had actions and keeps
    // them. deepseekChatEnabled still opts out: that path runs its own loop.
    const apolloActionsEnabled = resolveApolloActionsEnabled({
      apollo: _apollo === true,
      coveredSivantsTurn: isCoveredSivantsTurn,
      provider,
      deepseekChatEnabled,
      guidedQuestionRail: apolloGuidedQuestionRail,
    });
    const apolloToolTurnId = _apollo ? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : null;

    const apolloActionContext = {
      config: config || { projects: {} },
      project: projectSlug,
      allowedProjects: projectSlug ? [projectSlug] : [],
      onQueue,
      broadcast,
      kickOffMemtracePreflight,
      getProjectStatus,
      executeAction(actionName, params) {
        return executeApolloAction(actionName, params, this);
      },
      injectResult(actionName, result) {
        apiMessages = _pushProviderMessage(apiMessages, wireProvider,
          modelToolText(result, { source: 'orbit-action-invocation', tool: actionName }));
      },
    };

    const emitAssistantText = async (text) => {
      if (!text) return;
      if (!apolloActionsEnabled) {
        accumulatedText += text;
        send({ type: 'chunk', text });
        return;
      }
      for await (const evt of apolloStreamWithActions([{ type: 'text', content: text }], apolloActionContext)) {
        if (evt.type === 'text') {
          accumulatedText += evt.content;
          send({ type: 'chunk', text: evt.content });
        } else {
          if (evt.type === 'action_result') actionExecutedThisIteration = true;
          send(evt);
        }
      }
    };

    const finish = async (usage, failure) => {
      // Idempotency guard (audit #2334): the watchdog, the readSSE idle
      // timeout, and the tool-failure paths can all call finish() on the
      // same hang. Exactly one terminal SSE event must ever be sent.
      if (terminalSent) return;
      terminalSent = true;
      clearWatchdog();

      if (failure) {
        const errMsg = failure instanceof Error ? (failure.message || String(failure)) : String(failure);
        // A failed guided-onboarding turn must not reach the chat as a raw
        // `[Error: ...]`, and it must not vanish either. Live incident: the user asked
        // Apollo to queue a prompt mid-onboarding, the model leg died, the raw provider
        // error was dumped into the transcript, and the rail then resumed its script -
        // so the request was neither done, refused, nor acknowledged. It was dropped.
        //
        // The raw text still goes to the log with a correlation id an operator can grep
        // (the #6905 pattern). What the USER gets is Apollo saying what failed, that
        // nothing was queued or created, that their step is unchanged, and their own
        // words handed back. It is also broadcast as an onboarding turn so it lands in
        // the same narrated stream the rail speaks into - any later rail message now
        // follows an explicit acknowledgement instead of silence.
        let userFacingError = errMsg;
        if (_guidedOnboardingChatTurn) {
          const correlationId = `apollo-turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          console.warn(`[apollo:onboarding] turn failed correlationId=${correlationId} provider=${activeProvider} model=${resolvedModel} detail=${String(errMsg).slice(0, 300)}`);
          userFacingError = buildOnboardingTurnFailureCopy({
            userRequest: _latestUserRequestText,
            correlationId,
          });
          if (typeof broadcast === 'function') {
            try {
              broadcast({
                type: 'apollo-onboarding-turn',
                event: 'onboarding_turn_unserved',
                text: userFacingError,
                project: 'qubic',
                ts: Date.now(),
              });
            } catch { /* the SSE error below is still delivered */ }
          }
        }
        send({
          type: 'error', message: userFacingError, usage: usage || totalUsage,
          model: resolvedModel, provider: activeProvider,
          ...(failure?.code ? { code: failure.code } : {}),
          ...(failure?.paused === true ? { paused: true } : {}),
        });
        finalizeLiveApolloOnboardingTurnTrace(_apolloOnboardingTurnTrace, { assistantText: accumulatedText, error: errMsg });
        if (apolloTrace) console.warn('[apollo:/chat] terminal', JSON.stringify(apolloTrace));
        if (!res.writableEnded) res.end();
        return;
      }

      if (hasVisibleAssistantOutput(accumulatedText)) {
        for (const record of apolloTurnLifecycleRecords) {
          if (record.terminalState === 'reinjected') {
            _recordApolloToolLifecycle(record, 'final_response_emitted');
          }
        }
      }

      // Send the terminal done event immediately. Credit deduction must never
      // block or delay it (audit #2334) — it runs after, bounded by a 5s
      // timeout. The done event is sent before the cost race begins.
      send({ type: 'done', usage: usage || { input: 0, output: 0 }, byok, model: answeredModel || resolvedModel, provider: activeProvider, covered: responseCovered, fallbackFrom: fallbackUsed ? 'claude-haiku-5-5' : null, watchdogTimeoutMs: CHAT_SSE_WATCHDOG_TIMEOUT_MS });
      if (apolloTrace) console.log('[apollo:/chat] terminal', JSON.stringify(apolloTrace));
      // Notify server of full assistant text for MILESTONE extraction (onboarding).
      if (accumulatedText && conversationId) {
        try { onAssistantMessage?.(conversationId, accumulatedText); } catch {}
      }
      finalizeLiveApolloOnboardingTurnTrace(_apolloOnboardingTurnTrace, { assistantText: accumulatedText });
      // Background memory extraction
      extractAndSaveMemory({ messages, assistantText: accumulatedText, provider: activeProvider, apiKey, project }).catch(() => {});

      // ── Credit deduction (decoupled from the done event) ──
      if (!byok && usage && !isCoveredSivantsTurn) {
        Promise.race([
          calculateCost(resolvedModel, usage),
          new Promise((_, r) => setTimeout(() => r(new Error('cost timeout')), 5000)),
        ]).then((cost) => {
          const result = deductCredits(cost, {
            provider: activeProvider,
            model: resolvedModel,
            project: project || 'unknown',
            input_tokens: usage.input,
            output_tokens: usage.output,
          });
          send({ type: 'credit_deduction', cost, balance: result.balance });
        }).catch((err) => {
          console.warn('[chat] cost calculation failed or timed out', err);
          // TODO: queue for retry if revenue protection requires it
        }).finally(() => {
          if (!res.writableEnded) res.end();
        });
      } else {
        if (!res.writableEnded) res.end();
      }
    };

    // A non-streaming covered model can be healthy and silent past 90 seconds.
    // Only call that a stall once no model request is in flight; a separate hard
    // ceiling still terminates a genuinely hung upstream request.
    watchdogTimer = setInterval(() => {
      const reason = chatWatchdogReason({ lastSendAt, modelRequestStartedAt });
      if (reason) {
        console.warn(`[chat] watchdog: ${reason === 'hard_ceiling' ? 'model request exceeded hard ceiling' : 'no SSE activity after model request'} — forcing terminal error event`);
        if (reason === 'hard_ceiling' && !ac.signal.aborted) ac.abort(new TimeoutError('Apollo model request exceeded its hard time limit.'));
        finish(null, Object.assign(new Error('Apollo stopped responding. Please try again.'), { code: 'APOLLO_CHAT_WATCHDOG' }));
      }
    }, 15_000);

    const streamLunaFallback = async () => {
      activeProvider = 'openai';
      adapter = getAdapter('openai');
      resolvedModel = ORBIT_LUNA_MODEL;
      openAiSivantsCovered = true;
      wireProvider = 'google';
      for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter += 1) {
        const requiredToolRetry = apolloRequiredToolRetry;
        apolloRequiredToolRetry = false;
        let fallbackResult = await withModelRequestInFlight(() => callOpenAiSivantsOnce({
          callOpenAiSivantsFn: callOpenAiSivants,
          messages: apiMessages,
          tools,
          model: resolvedModel,
          apiKey,
          sivantsJwt,
          systemPrompt,
          signal: ac.signal,
          callType: 'apollo_chat',
          toolChoice: requiredToolRetry ? 'required' : 'auto',
        }));
        totalUsage.input += fallbackResult.usage?.input || 0;
        totalUsage.output += fallbackResult.usage?.output || 0;
        responseCovered = fallbackResult.covered === true;
        answeredModel = fallbackResult.modelUsed || resolvedModel;
        if (typeof _recordApiUsage === 'function') {
          _recordApiUsage({ provider: activeProvider, model: answeredModel, callType: 'apollo_chat',
            project: projectSlug, sessionId: conversationId || null,
            billingSource: resolveChatBillingSource(activeProvider, resolvedModel),
            response: { usage: { input_tokens: fallbackResult.usage?.input, output_tokens: fallbackResult.usage?.output } } });
        }

        const xmlToolNormalization = normalizeAssistantTextToolCalls(fallbackResult, 'google');
        fallbackResult = resolveTurnToolCalls(xmlToolNormalization.callResult, externalToolNames);
        if (xmlToolNormalization.status === 'parse_failed') {
          send({
            type: 'tool_parse_failure',
            status: 'error',
            error: xmlToolNormalization.failure,
            message: xmlToolNormalization.failure.message,
          });
          return;
        }

        const fallbackToolCalls = fallbackResult.toolCalls || [];
        if (!apolloGuidedQuestionRail && tools.length > 0 && shouldRequireApolloToolCall({
          apollo: _apollo === true,
          userText: _latestUserRequestText,
          responseText: fallbackResult.text,
          toolCalls: fallbackToolCalls,
          alreadyRequired: requiredToolRetry,
        })) {
          apolloRequiredToolRetry = true;
          console.log('[apollo:modelcall] required-tool retry outcome=retrying reason=announced_action_or_live_state_question');
          apiMessages = _pushProviderMessage(apiMessages, 'google',
            'SYSTEM: You must now call one available read-only tool to ground the answer. Do not announce a check in prose.');
          continue;
        }
        if (fallbackToolCalls.length > 0) {
          toolsUsed = true;
          const { toolResults, confirmationRecords, lifecycleRecords } = await executeApolloToolCallsAllSettled({
            toolCalls: fallbackToolCalls,
            send,
            config,
            projectSlug,
            conversationId,
            assistantTurnId: apolloToolTurnId,
            provider: activeProvider,
            model: resolvedModel,
            signal: ac.signal,
            toolExecutor,
            notifyUI,
            isApollo: _apollo === true,
            toolBase: apolloToolBase,
          });
          apolloTurnLifecycleRecords.push(...lifecycleRecords);
          if (confirmationRecords.length > 0) return;
          apiMessages = appendToolMessages('google', apiMessages, fallbackResult, toolResults);
          for (const tr of toolResults) _recordApolloToolLifecycle(tr.record, 'reinjected');
          apiMessages = appendToolFailureGuidance('google', apiMessages, toolResults);
          continue;
        }

        if (requiredToolRetry && !toolsUsed) {
          console.warn('[apollo:modelcall] required-tool retry outcome=missing_tool_call');
          fallbackResult = { ...fallbackResult, text: 'Apollo did not run a check for that.' };
        }
        await emitFakeStream(fallbackResult.text || '', {
          signal: ac.signal,
          onChunk: (chunk) => emitAssistantText(chunk),
        });
        return;
      }
      if (!terminalSent) await finish(totalUsage, 'Maximum tool iterations reached.');
    };

    const startDeepseekBufferedHeartbeat = () => {
      const writeKeepalive = () => {
        if (terminalSent || res.writableEnded) return;
        lastSendAt = Date.now();
        res.write(': deepseek-buffered\n\n');
      };
      writeKeepalive();
      const timer = setInterval(writeKeepalive, 15_000);
      return () => clearInterval(timer);
    };

    if (deepseekChatEnabled) {
      try {
        activeProvider = 'deepseek';
        resolvedModel = deepseekDispatchModel;

        for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
          const requiredToolRetry = apolloRequiredToolRetry;
          apolloRequiredToolRetry = false;
          if (ac.signal.aborted) { await finish({ input: totalUsage.input, output: totalUsage.output }, null); return; }

          let callResult;
          let stopBufferedHeartbeat = null;
          try {
            stopBufferedHeartbeat = startDeepseekBufferedHeartbeat();
            callResult = await withModelRequestInFlight(() => callDeepseekChatOnce({
              callSivants,
              messages: apiMessages,
              tools,
              systemPrompt,
              signal: ac.signal,
              projectSlug,
              conversationId,
              onboarding: !!_apolloOnboardingTurnTrace,
              model: deepseekDispatchModel,
              toolChoice: requiredToolRetry ? 'required' : 'auto',
            }));
          } catch (err) {
            if (err.name === 'AbortError') { await finish(totalUsage, null); return; }
            throw err;
          } finally {
            if (stopBufferedHeartbeat) stopBufferedHeartbeat();
          }

          if (callResult?._raw?.response?._sivantsProvider !== 'deepseek') {
            throw new Error('DeepSeek chat unavailable; dispatcher returned Flash fallback.');
          }

          totalUsage.input += callResult.usage?.input || 0;
          totalUsage.output += callResult.usage?.output || 0;

          const xmlToolNormalization = normalizeAssistantTextToolCalls(callResult, wireProvider);
          callResult = resolveTurnToolCalls(xmlToolNormalization.callResult, externalToolNames);
          if (xmlToolNormalization.status === 'parse_failed') {
            send({
              type: 'tool_parse_failure',
              status: 'error',
              error: xmlToolNormalization.failure,
              message: xmlToolNormalization.failure.message,
            });
            await finish(totalUsage, null);
            return;
          }

          const toolCalls = callResult.toolCalls || [];
          if (!apolloGuidedQuestionRail && tools.length > 0 && shouldRequireApolloToolCall({
            apollo: _apollo === true,
            userText: _latestUserRequestText,
            responseText: callResult.text,
            toolCalls,
            alreadyRequired: requiredToolRetry,
          })) {
            apolloRequiredToolRetry = true;
            console.log('[apollo:modelcall] required-tool retry outcome=retrying reason=announced_action_or_live_state_question');
            apiMessages = _pushProviderMessage(apiMessages, wireProvider,
              'SYSTEM: You must now call one available read-only tool to ground the answer. Do not announce a check in prose.');
            continue;
          }
          if (toolCalls.length > 0) {
            toolsUsed = true;
            const { toolResults, confirmationRecords, lifecycleRecords } = await executeApolloToolCallsAllSettled({
              toolCalls,
              send,
              config,
              projectSlug,
              conversationId,
              assistantTurnId: apolloToolTurnId,
              provider: activeProvider,
              model: resolvedModel,
              signal: ac.signal,
              toolExecutor,
              notifyUI,
              isApollo: _apollo === true,
              toolBase: apolloToolBase,
            });
            apolloTurnLifecycleRecords.push(...lifecycleRecords);

            if (confirmationRecords.length > 0) {
              await finish(totalUsage, null);
              return;
            }

            apiMessages = appendToolMessages(wireProvider, apiMessages, callResult, toolResults);
            for (const tr of toolResults) _recordApolloToolLifecycle(tr.record, 'reinjected');
            apiMessages = appendToolFailureGuidance(wireProvider, apiMessages, toolResults);
            continue;
          }

          if (requiredToolRetry && !toolsUsed) {
            console.warn('[apollo:modelcall] required-tool retry outcome=missing_tool_call');
            callResult = { ...callResult, text: 'Apollo did not run a check for that.' };
          }
          await emitFakeStream(callResult.text || '', {
            signal: ac.signal,
            onChunk: (chunk) => emitAssistantText(chunk),
          });
          if (!terminalSent) await finish(totalUsage, null);
          return;
        }

        if (!terminalSent) await finish(totalUsage, 'Maximum tool iterations reached.');
        return;
      } catch (err) {
        if (ac.signal.aborted) {
          if (!terminalSent) await finish(totalUsage, null);
          return;
        }
        console.warn('[apollo:/chat] DeepSeek chat failed; falling back to covered Luna:', err?.message || err);
        await streamLunaFallback();
        if (!terminalSent) await finish(totalUsage, null);
        return;
      }
    }

    try {
      // ── Agentic loop ──────────────────────────────────────────
      for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
        const requiredToolRetry = apolloRequiredToolRetry;
        apolloRequiredToolRetry = false;
        actionExecutedThisIteration = false;
        if (ac.signal.aborted) { await finish({ input: totalUsage.input, output: totalUsage.output }, null); return; }

        let callResult;
        const invokeModel = async () => {
          const continuation = proxyContinuation?.identity === continuationIdentity
            && proxyContinuation.provider === provider && proxyContinuation.model === resolvedModel
            ? proxyContinuation.value : null;
          let result;
          try { result = await callOnce(provider, apiKey, {
            messages:     apiMessages,
            tools,
            model:        resolvedModel,
            systemPrompt,
            signal:       ac.signal,
            sivantsJwt,
            callType:     'apollo_chat',
            openAiSivantsCovered,
            callOpenAiSivantsFn: callOpenAiSivants,
            anthropicSivantsCovered,
            callAnthropicSivantsFn: callAnthropicSivants,
            continuation,
            toolChoice: requiredToolRetry ? 'required' : 'auto',
          }); } catch (error) {
            if (error.executionPhase !== 'not_dispatched' && typeof _recordApiUsage === 'function') {
              _recordApiUsage({ provider, model: resolvedModel, callType: 'apollo_chat', project: projectSlug,
                sessionId: conversationId || null, billingSource: resolveChatBillingSource(), usageSource: 'unsupported_estimation', recordEmptyAttempt: true,
                response: { usage: { input_tokens: 0, output_tokens: 0 } } });
            }
            throw error;
          }
          // Record before parsing, corrective retries, or fallback: each response
          // is an actual model call, even when its content cannot be consumed.
          totalUsage.input += result.usage?.input || 0;
          totalUsage.output += result.usage?.output || 0;
          if (_apollo) console.log(`[apollo:tokens:usage] ${JSON.stringify({ conversationId, model: result.modelUsed || resolvedModel, inputTokens: result.usage?.input || 0, cacheReadInputTokens: result.usage?.cached || 0, cacheCreationInputTokens: result.usage?.cacheCreation || 0 })}`);
          if (typeof _recordApiUsage === 'function' && ['anthropic', 'openai', 'google'].includes(provider)) {
            _recordApiUsage({ provider, model: result.modelUsed || resolvedModel, callType: 'apollo_chat', project: projectSlug,
              sessionId: conversationId || null, billingSource: resolveChatBillingSource(provider, resolvedModel),
              usageSource: !result.usage?.input && !result.usage?.output ? 'unsupported_estimation' : 'reported', recordEmptyAttempt: true,
              response: { usage: { input_tokens: result.usage?.input, output_tokens: result.usage?.output, cache_read_input_tokens: result.usage?.cached || 0 } } });
          }
          const invalidContinuation = (openAiSivantsCovered || anthropicSivantsCovered) && result.toolCalls?.length
            && (!result.continuation || Array.isArray(result.continuation) || result.continuation.provider !== provider || result.continuation.model !== resolvedModel);
          if (result.malformed || invalidContinuation) throw Object.assign(new Error('Apollo received a malformed proxy response.'), { code: 'APOLLO_PROXY_MALFORMED' });
          responseCovered = result.covered === true;
          answeredModel = result.modelUsed || resolvedModel;
          proxyContinuation = result.continuation ? { identity: continuationIdentity, provider, model: resolvedModel, value: result.continuation } : null;
          return result;
        };
        try {
          callResult = await withModelRequestInFlight(invokeModel);
        } catch (err) {
          if (ac.signal.aborted || err.name === 'AbortError') { await finish(totalUsage, null); return; }
          if (!fallbackUsed && !toolAuthorizationRejected && shouldFallbackIncludedHaiku({ provider, model: resolvedModel, included: anthropicSivantsCovered, error: err, signal: ac.signal })) {
            // The neutral history already contains executed calls and results.
            // Switch only the model call; never re-enter the tool executor here.
            fallbackUsed = true;
            proxyContinuation = null;
            provider = activeProvider = 'openai';
            resolvedModel = 'gpt-6-luna';
            anthropicSivantsCovered = false;
            openAiSivantsCovered = true;
            send({ type: 'model_fallback', from: 'claude-haiku-5-5', to: 'gpt-6-luna' });
            try { callResult = await withModelRequestInFlight(invokeModel); }
            catch (fallbackError) {
              await finish(null, fallbackError); return;
            }
          } else { await finish(null, err); return; }
        }

        const xmlToolNormalization = normalizeAssistantTextToolCalls(callResult, wireProvider);
        callResult = resolveTurnToolCalls(xmlToolNormalization.callResult, externalToolNames);
        if (xmlToolNormalization.status === 'parse_failed') {
          send({
            type: 'tool_parse_failure',
            status: 'error',
            error: xmlToolNormalization.failure,
            message: xmlToolNormalization.failure.message,
          });
          await finish(totalUsage, null);
          return;
        }

        if (!apolloGuidedQuestionRail && tools.length > 0 && shouldRequireApolloToolCall({
          apollo: _apollo === true,
          userText: _latestUserRequestText,
          responseText: callResult.text,
          toolCalls: callResult.toolCalls,
          alreadyRequired: requiredToolRetry,
        })) {
          apolloRequiredToolRetry = true;
          console.log('[apollo:modelcall] required-tool retry outcome=retrying reason=announced_action_or_live_state_question');
          apiMessages = _pushProviderMessage(apiMessages, wireProvider,
            'SYSTEM: You must now call one available read-only tool to ground the answer. Do not announce a check in prose.');
          continue;
        }

        // ── MCP tool blocks (server-side execution by Anthropic) ────
        const mcpUses    = callResult.mcpToolUses    || [];
        const mcpResults = callResult.mcpToolResults || [];

        if (mcpUses.length > 0 || mcpResults.length > 0) {
          toolsUsed = true;
          for (const mtu of mcpUses) {
            send({ type: 'mcp_tool_use', id: mtu.id, name: mtu.name, input: mtu.input || null });
          }
          for (const mtr of mcpResults) {
            const isError = mtr.is_error === true;
            const resultContent = Array.isArray(mtr.content)
              ? toolTextContent(mtr.content).map(c => c.text || JSON.stringify(c)).join('')
              : String(mtr.content || '');
            const toolName = mcpUses.find(m => m.id === mtr.tool_use_id)?.name || mtr.tool_use_id;
            send({ type: 'mcp_tool_result', id: mtr.tool_use_id, name: toolName, result: resultContent, is_error: isError,
              provenance: toolProvenance({ source: 'provider-mcp-result', tool: toolName, invocation: mtr.tool_use_id,
                connection: mcpUses.find(m => m.id === mtr.tool_use_id)?.server_name }) });
          }
          // If no local tool calls and no text, add to history and loop for final response
          if (callResult.toolCalls.length === 0 && !callResult.text) {
            apiMessages = [...apiMessages, { role: 'assistant', content: callResult._raw.content }];
            continue;
          }
        }

        if (callResult.toolCalls.length > 0) {
          // ── Execute tools ──────────────────────────────────────
          toolsUsed = true;
          const replayed = fallbackUsed ? callResult.toolCalls.filter(tc => completedToolResults.has(toolExecutionKey(tc))) : [];
          const { toolResults, confirmationRecords, lifecycleRecords } = await executeApolloToolCallsAllSettled({
            toolCalls: callResult.toolCalls.filter(tc => !replayed.includes(tc)),
            send,
            config,
            projectSlug,
            conversationId,
            assistantTurnId: apolloToolTurnId,
            provider: activeProvider,
            model: resolvedModel,
            signal: ac.signal,
            toolExecutor,
            notifyUI,
            isApollo: _apollo === true,
            toolBase: apolloToolBase,
          });
          for (const tc of callResult.toolCalls) {
            const tr = toolResults.find(r => r.id === tc.id);
            if (tr) completedToolResults.set(toolExecutionKey(tc), tr);
          }
          for (const tc of replayed) toolResults.push({ ...completedToolResults.get(toolExecutionKey(tc)), id: tc.id });
          toolAuthorizationRejected ||= toolResults.some(tr => tr.failure?.kind === 'authorization_required');
          apolloTurnLifecycleRecords.push(...lifecycleRecords);

          if (confirmationRecords.length > 0) {
            await finish(totalUsage, null);
            return;
          }

          apiMessages = appendToolMessages(wireProvider, apiMessages, callResult, toolResults);
          for (const tr of toolResults) _recordApolloToolLifecycle(tr.record, 'reinjected');
          apiMessages = appendToolFailureGuidance(wireProvider, apiMessages, toolResults);

        } else {
          if (requiredToolRetry && !toolsUsed) {
            console.warn('[apollo:modelcall] required-tool retry outcome=missing_tool_call');
            callResult = { ...callResult, text: 'Apollo did not run a check for that.' };
          }
          // ── Final text response ─────────────────────────────────
          const text = callResult.text;

          if (toolsUsed) {
            // After tool use: send in chunks to simulate streaming
            const CHUNK = 80;
            for (let i = 0; i < text.length; i += CHUNK) {
              if (ac.signal.aborted) break;
              const chunk = text.slice(i, i + CHUNK);
              await emitAssistantText(chunk);
              // Small yield to let SSE flush
              await new Promise(r => setTimeout(r, 0));
            }
          } else {
            // No tool calls: stream directly using the streaming adapter
            // Pass full messages array — toApiMessages inside each adapter handles role normalization.
            // Do NOT pre-filter here: Google uses role:'model' (not 'assistant'), so filtering to
            // user|assistant silently drops all Apollo conversation history (#1532 / re-introduced by #1466).
            if (_apollo === true) {
              await emitFakeStream(text || '', {
                signal: ac.signal,
                onChunk: (chunk) => emitAssistantText(chunk),
              });
            } else {
              await new Promise((resolve) => {
                adapter.streamChat({
                  messages,
                  model: resolvedModel,
                  apiKey,
                  sivantsJwt,
                  systemPrompt,
                  signal: ac.signal,
                  onChunk: (chunk) => emitAssistantText(chunk),
                  onDone:  (u) => { if (u) { totalUsage.input = u.input; totalUsage.output = u.output; } resolve(); },
                  onError: (err) => { if (!terminalSent) finish(null, err); resolve(); },
                });
              });
            }
          }

          if (!terminalSent && actionExecutedThisIteration) {
            actionExecutedThisIteration = false;
            continue;
          }
          if (!terminalSent) await finish(totalUsage, null);
          return;
        }
      }

      // Hit max iterations without a final text response
      if (!terminalSent) await finish(totalUsage, 'Maximum tool iterations reached.');

    } catch (err) {
      if (!terminalSent) await finish(null, err);
    }
  };

  // The desktop chat panel's POST /chat route is gone (#8579); the mobile
  // Apollo chat is the only caller of this handler.
  const apolloChatMiddleware = requireApolloMobileToken ? [requireApolloMobileToken] : [];
  app.post('/api/apollo/chat', ...apolloChatMiddleware, async (req, res) => {
    req.body = { ...(req.body || {}), _apollo: true, _mobileChat: true };
    return handleChat(req, res);
  });
}
