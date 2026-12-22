import { AI_CHECKS_OFF_MESSAGE } from '../ai-access-gate.js';

// Common transport interface. The meeting record owns context, issue state and
// message identities. Transports own credentials, provider sessions and streams,
// never research authority. External APIs and persistent agents share this
// response interface; no hidden fallback or provider-local tool executor.
export function createMeetingAgentAdapter({ id = 'sivants', provider = 'anthropic', resolveModel, hasSession, call, recordUsage, getAllowance, assertAllowed, getAccess }) {
  // #8581 — the Apollo route asks the AI access gate. No access shows the
  // checks-off message; the person's own key needs no Sivants sign-in.
  function accessStatus(access) {
    const model = resolveModel();
    if (access?.route === 'own_key') {
      return { available: typeof model === 'string' && !!model.trim() && model.length <= 160, model, provider: access.provider || provider,
        installed: true, supported: true, accountReady: true, connection: 'connected', unavailableReason: null,
        billingLabel: 'Uses your own AI service key. Provider billing applies.' };
    }
    return { available: false, model, provider, installed: true, supported: true, accountReady: false,
      connection: 'ai_access_required', aiAccessRequired: true, unavailableReason: AI_CHECKS_OFF_MESSAGE };
  }
  return {
    id,
    getStatus() {
      if (typeof getAccess === 'function') {
        return Promise.resolve().then(getAccess).then(access => (
          access?.allowed && access.route === 'sivants' ? this.sivantsStatus() : accessStatus(access)
        ), () => accessStatus(null));
      }
      return this.sivantsStatus();
    },
    sivantsStatus() {
      try {
        const model = resolveModel();
        const signedIn = hasSession() === true;
        const describe = allowance => ({ available: typeof model === 'string' && !!model.trim() && model.length <= 160 && signedIn && (!getAllowance || !!allowance && typeof allowance.blocked === 'boolean' && !allowance.blocked),
          model, provider, installed: true, supported: true, accountReady: signedIn,
          connection: signedIn ? 'connected' : 'sign_in_required',
          ...(getAllowance ? { allowance: allowance || null } : {}),
          unavailableReason: !signedIn ? 'Sign in to Sivants in Settings → Account to reconnect the private assistant.' :
            getAllowance && !allowance ? 'Apollo allowance is unavailable. Check connection before retrying.' :
              allowance?.blocked ? 'Apollo assistant allowance exhausted. Capture can continue independently.' : null });
        if (!signedIn) return describe(null);
        const allowance = getAllowance?.();
        return allowance?.then ? allowance.then(describe, () => describe(null)) : describe(allowance);
      } catch { return { available: false, model: null, provider }; }
    },
    async respond({ sessionId, turnId, input, instructions, signal, onProgress }) {
      const status = await this.getStatus();
      if (!status.available) throw new Error('Meeting agent unavailable');
      await assertAllowed?.();
      let response = await call(status.model, {
        systemInstruction: { parts: [{ text: instructions }] },
        contents: [{ role: 'user', parts: [{ text: input }] }], tools: [],
        generationConfig: { maxOutputTokens: 1200 },
      }, { signal, sessionId, turnId, callType: 'apollo_chat', maxTokens: 1200,
        ...(provider === 'anthropic' ? { thinking: { type: 'disabled' } } : { reasoningEffort: 'low' }) });
      if (response?.[Symbol.asyncIterator]) {
        let raw = '', usageMetadata;
        for await (const chunk of response) {
          if (signal?.aborted) throw new Error('Cancelled');
          if (typeof chunk.textDelta !== 'string' || chunk.functionCall || chunk.toolCall) throw new Error('Invalid meeting stream');
          raw += chunk.textDelta;
          if (raw.length > 8000) throw new Error('Meeting stream too large');
          if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
          // Never publish unvalidated provider text; the common curation path
          // decides which completed replies are visible, across all providers.
          onProgress?.({ type: 'reply.receiving', characters: raw.length });
        }
        response = { candidates: [{ content: { parts: [{ text: raw }] } }], usageMetadata };
      }
      recordUsage?.({ provider, model: status.model, callType: 'apollo_chat', sessionId, response,
        ...(response?.usageMetadata ? { promptTokens: response.usageMetadata.promptTokenCount,
          completionTokens: response.usageMetadata.candidatesTokenCount } : {}) });
      return response;
    },
  };
}
