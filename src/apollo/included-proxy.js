import { apolloCachedSystem, apolloPromptBreakdown } from './prompt-metrics.js';

// The proxy uses OpenAI-compatible messages for both providers. IDs remain on
// every call/result; provider-private continuation lives only in the chat request.
export function includedProxyMessages(contents = []) {
  const messages = [];
  for (const content of contents) {
    const parts = content.parts || [];
    const calls = parts.filter(p => p.functionCall).map(p => ({
      id: p.functionCall.id, type: 'function',
      function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) },
    }));
    const results = parts.filter(p => p.functionResponse);
    const text = parts.filter(p => typeof p.text === 'string').map(p => p.text).join('');
    const role = ['model', 'assistant'].includes(content.role) ? 'assistant' : 'user';
    const images = parts.filter(p => p.inlineData?.data);
    const body = images.length ? parts.map(p => p.inlineData?.data
      ? { type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType || 'image/png'};base64,${p.inlineData.data}` } }
      : { type: 'text', text: p.text || '' }) : text;
    if (calls.length) messages.push({ role: 'assistant', content: text || null, tool_calls: calls });
    else if (body || !results.length) messages.push({ role, content: body || content.content || '' });
    for (const { functionResponse: result } of results) messages.push({
      role: 'tool', tool_call_id: result.id,
      content: typeof result.response?.output === 'string' ? result.response.output : JSON.stringify(result.response || {}),
    });
  }
  return messages;
}

export function buildIncludedChatProxyPayload(provider, model, body, options = {}) {
  const declarations = (body.tools || []).flatMap(t => t.functionDeclarations || []);
  const system = body.systemInstruction?.parts?.map(p => p.text || '').join('') || undefined;
  console.log(`[apollo:tokens:proxy] ${JSON.stringify({ model, ...apolloPromptBreakdown(system, declarations, body.contents || []) })}`);
  return {
    provider, model, messages: includedProxyMessages(body.contents || []),
    system: provider === 'anthropic' && system ? apolloCachedSystem(system) : system,
    max_tokens: body.generationConfig?.maxOutputTokens || 8192,
    ...(declarations.length ? { tools: declarations.map(d => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters } })), tool_choice: body.toolConfig?.functionCallingConfig?.mode === 'ANY' ? 'required' : 'auto' } : {}),
    ...(provider === 'anthropic' ? { thinking: { type: 'disabled' } } : {}),
    ...(options.continuation?.provider === provider && options.continuation?.model === model ? { continuation: options.continuation } : {}),
    stream: false, callType: 'apollo_chat', idempotency_key: options.idempotencyKey,
  };
}

export function includedProxyResponse(data) {
  const calls = data?.toolCalls ?? data?.choices?.[0]?.message?.tool_calls ?? [];
  const refusal = data?.refusal ?? data?.choices?.[0]?.message?.refusal;
  const text = data?.text ?? data?.choices?.[0]?.message?.content ?? (typeof refusal === 'string' ? refusal : '');
  const stopReason = refusal ? 'refusal' : data?.stop_reason ?? data?.finishReason ?? data?.choices?.[0]?.finish_reason;
  let malformed = !data || !Array.isArray(calls) || typeof text !== 'string'
    || calls.some(c => !c?.id || !c?.function?.name || typeof c.function.arguments !== 'string')
    || (calls.length && (!data.continuation || typeof data.continuation !== 'object'))
    || (!calls.length && !text.trim() && stopReason !== 'refusal');
  const parts = [];
  if (typeof text === 'string' && text) parts.push({ text });
  if (Array.isArray(calls)) for (const c of calls.filter(c => c?.function?.name && c.id)) {
    let args;
    try { args = JSON.parse(c.function?.arguments || '{}'); }
    catch { malformed = true; args = { _rawArguments: c.function?.arguments }; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) malformed = true;
    parts.push({ functionCall: { id: c.id, name: c.function?.name, args } });
  }
  if (!parts.length && stopReason === 'refusal') parts.push({ text: 'Apollo declined this request.' });
  return {
    candidates: [{ content: { parts }, finishReason: stopReason }],
    continuation: data?.continuation,
    covered: data?.creditsCharged === 0 || data?.covered === true || data?.isCovered === true,
    modelUsed: data?.model,
    malformed,
    usageMetadata: {
      promptTokenCount: data?.usage?.inputTokens !== undefined && data?.usage?.cacheReadInputTokens !== undefined
        ? Number(data.usage.inputTokens || 0) + Number(data.usage.cacheReadInputTokens || 0) + Number(data.usage.cacheCreationInputTokens || 0)
        : data?.usage?.inputTokens ?? data?.usage?.prompt_tokens,
      candidatesTokenCount: data?.usage?.outputTokens ?? data?.usage?.completion_tokens,
      cachedContentTokenCount: data?.usage?.cacheReadInputTokens ?? data?.usage?.cachedInputTokens,
      cacheCreationInputTokens: data?.usage?.cacheCreationInputTokens,
    },
  };
}
