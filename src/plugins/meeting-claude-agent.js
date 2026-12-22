import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { orbitDir } from '../paths.js';

const MODEL = 'claude-haiku-5-5';
const BILLING = 'Your Claude Console API key · usage is billed to its owner’s Anthropic account, including any eligible API credits. No Sivants fallback.';
const error = (code, message) => Object.assign(new Error(message), { code });
function providerFailure(value) {
  // Never expose SDK diagnostics: they can contain transcript or credentials.
  if (/authentication_failed|invalid.api.key|unauthorized|\b401\b|\b403\b/i.test(value)) return error('MEETING_CLAUDE_AUTH', 'Claude API authentication failed. Replace your Console API key in Apollo Live Settings. No fallback was used.');
  if (/rate_limit|billing_error|credit|quota|\b429\b/i.test(value)) return error('MEETING_CLAUDE_USAGE', 'Claude API usage is unavailable: check the key owner’s credits and rate limits. No fallback was used.');
  return error('MEETING_CLAUDE_FAILED', 'Claude Agent could not confirm a reply. Meeting context is retained; no automatic retry or fallback was used.');
}

// Orbit's durable meeting ledger is the session authority. Each dispatch gets
// its bounded context again, including on reconnect; SDK-local conversation,
// consumer memory, credentials and native tools never become a second authority.
export function createClaudeMeetingAgent({ resolveApiKey, loadSdk = () => import('@anthropic-ai/claude-agent-sdk'),
  configDir = join(orbitDir, 'apollo-live-claude'), recordUsage } = {}) {
  return {
    id: 'claude-api',
    getStatus() {
      let key;
      try { key = resolveApiKey?.(); } catch { /* locked vault is unavailable */ }
      const available = typeof key === 'string' && !!key.trim() && key.length <= 4096;
      return { available, model: MODEL, provider: 'anthropic', accountRoute: 'console-api-key', billingLabel: BILLING,
        unavailableReason: available ? null : 'Save your own Claude Console API key in Apollo Live Settings. Subscription login requires Anthropic approval and is unavailable.' };
    },
    async respond({ sessionId, turnId, input, instructions, signal, onProgress }) {
      if (signal?.aborted) throw error('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.');
      let apiKey;
      try { apiKey = resolveApiKey?.(); } catch { /* locked vault is unavailable */ }
      if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 4096) {
        throw error('MEETING_ASSISTANT_UNAVAILABLE', 'Save your own Claude Console API key in Apollo Live Settings. No fallback will be used.');
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      let stream, rejectAbort;
      const abortPending = () => rejectAbort?.(error('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.'));
      signal?.addEventListener('abort', abortPending, { once: true });
      try {
        await mkdir(configDir, { recursive: true });
        const { query } = await loadSdk();
        if (signal?.aborted) throw error('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.');
        // The supported SDK env option replaces the entire child environment.
        // Do not inherit OAuth tokens, inference gateways, key helpers or any
        // other account route from the operator's CLI environment.
        const env = {};
        for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP']) {
          if (process.env[name]) env[name] = process.env[name];
        }
        Object.assign(env, { HOME: configDir, USERPROFILE: configDir, CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_API_KEY: apiKey, CLAUDE_AGENT_SDK_CLIENT_APP: 'orbit-apollo-live' });
        stream = query({ prompt: input, options: { model: MODEL, systemPrompt: instructions,
          cwd: configDir, env, settingSources: [], settings: { disableAllHooks: true },
          tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true,
          canUseTool: async () => ({ behavior: 'deny', message: 'Use Orbit’s scoped research requests in the reply JSON.' }),
          permissionMode: 'dontAsk', persistSession: false, includePartialMessages: true, abortController: controller,
          thinking: { type: 'disabled' },
        } });
        let received = 0, result, authenticated = false;
        const aborted = new Promise((_, reject) => { rejectAbort = reject; });
        const iterator = stream[Symbol.asyncIterator]();
        while (true) {
          const next = await Promise.race([iterator.next(), aborted]);
          if (next.done) break;
          const message = next.value;
          if (signal?.aborted) throw error('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.');
          if (message.type === 'system' && message.subtype === 'init') {
            if (message.apiKeySource !== 'ANTHROPIC_API_KEY') throw error('MEETING_CLAUDE_AUTH', 'Claude did not confirm the selected Console API-key route. No reply was published and no fallback will be used.');
            authenticated = true;
          }
          if (message.type === 'assistant') {
            if (message.error) throw providerFailure(message.error);
            if (message.message?.content?.some(block => block.type === 'tool_use')) throw new Error('Unexpected native tool');
          }
          if (message.type === 'stream_event' && message.event?.type === 'content_block_delta' && message.event.delta?.type === 'text_delta') {
            received += message.event.delta.text.length;
            if (received > 8000) throw new Error('Meeting stream too large');
            onProgress?.({ type: 'reply.receiving', characters: received });
          }
          if (message.type === 'result') {
            if (!authenticated) throw error('MEETING_CLAUDE_AUTH', 'Claude did not confirm the selected Console API-key route. No reply was published and no fallback will be used.');
            if (!Number.isFinite(message.usage?.input_tokens) || !Number.isFinite(message.usage?.output_tokens)) {
              throw error('MEETING_CLAUDE_USAGE_RECORDING', 'Claude did not report usage for this request. A reply was not published; no fallback was used.');
            }
            try {
              await recordUsage?.({ provider: 'anthropic', model: MODEL, callType: 'apollo_chat', sessionId, turnId,
                promptTokens: message.usage.input_tokens, completionTokens: message.usage.output_tokens,
                cacheReadInputTokens: message.usage.cache_read_input_tokens,
                billingSource: 'byok', accountRoute: 'console-api-key' });
            } catch { throw error('MEETING_CLAUDE_USAGE_RECORDING', 'Claude usage could not be recorded. A reply was not published; no fallback was used.'); }
            if (message.is_error || message.subtype !== 'success') throw providerFailure(JSON.stringify(message.errors || message.subtype));
            if (result) throw new Error('Duplicate meeting result');
            result = message;
          }
        }
        if (!result || typeof result.result !== 'string' || result.result.length > 8000 || result.permission_denials?.length) throw new Error('Incomplete meeting response');
        if (signal?.aborted) throw error('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.');
        return { candidates: [{ content: { parts: [{ text: result.result }] } }] };
      } catch (cause) {
        if (signal?.aborted) throw error('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.');
        if (/^MEETING_/.test(cause?.code || '')) throw cause;
        throw providerFailure(String(cause?.message || ''));
      } finally {
        controller.abort();
        stream?.close?.();
        signal?.removeEventListener('abort', abort);
        signal?.removeEventListener('abort', abortPending);
      }
    },
  };
}
