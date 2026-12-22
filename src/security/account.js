import { getProviderApiKey } from '../provider-key-aliases.js';
import { scrubSecurity, maskSecurityText, securityError } from './safety.js';
const PROVIDERS = new Set(['openai', 'anthropic', 'google', 'deepseek', 'xai']);

export function createSecurityAccountAdapter({ getSecret, getConfig, canSendMessage, chatOnce, callSivants, recordUsage = () => {}, defaultModel, modelRegistry = {} }) {
  function selection(input = {}) {
    const settings = getConfig()?.settings || {};
    const model = input.model || settings.securityModel || defaultModel;
    const inferred = String(model).startsWith('gpt-') ? 'openai' : String(model).startsWith('claude-') ? 'anthropic' : String(model).startsWith('gemini-') ? 'google' : String(model).startsWith('deepseek') ? 'deepseek' : String(model).startsWith('grok-') ? 'xai' : null;
    const provider = input.provider || settings.securityProvider || inferred;
    if (!PROVIDERS.has(provider) || !modelRegistry[model] || (inferred && provider !== inferred)) throw securityError('Choose a supported provider and model from Orbit settings.', 'model_unavailable', 409);
    return { provider, model };
  }
  async function readiness(input = {}) {
    let selected;
    try {
      selected = selection(input);
      const key = getProviderApiKey(getSecret, selected.provider);
      if (key) return { available:true, source:'byok', code:'ready', ...selected, reason:'Uses your configured API key. Provider authentication is checked when the request runs.' };
      const check = await canSendMessage(selected.provider,selected.model,getSecret);
      return { available:check.allowed === true, source:check.subscription ? 'subscription' : 'credits', ...selected,
        code:check.allowed ? 'ready' : check.fetchError ? 'credits_unavailable' : check.authenticated === false ? 'authentication_required' : 'insufficient_credits',
        reason:check.allowed ? 'Uses your Sivants account; the existing spend gate checks each request.' : 'Your Sivants account or credits are not ready. Check Settings → Account.',
        balance:check.balance ?? null };
    } catch (error) {
      return { available:false, source:'none', ...selected, code:error.code || 'account_unavailable', reason:'The selected model or account could not be checked. Open Settings to review it.' };
    }
  }
  // The Deep review fallback is off unless Security settings name a second model
  // and enable it explicitly. It is never inferred from the primary selection.
  async function fallbackReadiness(input = {}) {
    const settings = getConfig()?.settings || {};
    if (settings.securityFallbackEnabled !== true) return { available:false, configured:false, code:'fallback_disabled', reason:'No fallback model is configured for Deep review.' };
    const model = input.fallbackModel || settings.securityFallbackModel;
    if (!model) return { available:false, configured:false, code:'fallback_unconfigured', reason:'Turn on a fallback model in Security settings to use one.' };
    const provider = input.fallbackProvider || settings.securityFallbackProvider;
    let primary = null;
    try { primary = selection(input); } catch { primary = null; }
    const check = await readiness({ model, provider });
    if (primary && check.model === primary.model && check.provider === primary.provider) {
      return { available:false, configured:true, model:check.model, provider:check.provider, code:'fallback_same_model', reason:'The fallback model must differ from the primary review model.' };
    }
    return { ...check, configured:true };
  }
  async function call(input) {
    const selected = selection(input);
    const check = await readiness(selected);
    if (!check.available) throw securityError(check.reason,check.code,409);
    const key = getProviderApiKey(getSecret,selected.provider);
    const timeout = AbortSignal.timeout(120_000);
    const signal = input.signal ? AbortSignal.any([input.signal,timeout]) : timeout;
    // Source findings and project metadata may contain values outside the
    // scanner's known credential patterns. Apply the same egress boundary to
    // every model request and usage record.
    const safeProject = scrubSecurity(input.project);
    const safeMessages = scrubSecurity(input.messages);
    const safeSystemPrompt = maskSecurityText(input.systemPrompt);
    if (key) {
      const result = await chatOnce({ ...selected, messages:safeMessages, systemPrompt:safeSystemPrompt, apiKey:key, signal, callType:'security_scan', project:safeProject });
      recordUsage({ ...selected, callType:'security_scan', project:safeProject, billingSource:'byok',
        promptTokens:result.usage?.input ?? result.usage?.input_tokens ?? 0, completionTokens:result.usage?.output ?? result.usage?.output_tokens ?? 0 });
      return result;
    }
    const response = await callSivants('security_scan', {
      systemInstruction:{parts:[{text:safeSystemPrompt}]},
      contents:safeMessages.map(m=>({role:m.role==='assistant'?'model':'user',parts:[{text:m.content}]})),
      generationConfig:{maxOutputTokens:6000,temperature:0},
    }, { model:selected.model, project:safeProject, signal, callType:'security_scan' });
    const text = (response?.candidates?.[0]?.content?.parts || []).map(p=>p.text || '').join('');
    if (!text) throw securityError('The model returned no review.', 'empty_model_result', 502);
    return {text,usage:response.usageMetadata};
  }
  return {readiness,fallbackReadiness,call,selection};
}
