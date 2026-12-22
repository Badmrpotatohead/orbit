// ============================================================
// Orbit — structured Session control facts
// ============================================================
// TUI menus become local-command text on this channel. Orbit reads those stream facts
// to render its own controls rather than guessing menus or context-window limits.

const SYNTHETIC_MODEL = '<synthetic>';

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function textContent(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n');
}

function parseOptionList(text, command) {
  const usage = new RegExp(`Usage:\\s*\\/${command}\\s*<([^>]+)>`, 'i').exec(text);
  return usage ? usage[1].split('|').map(value => value.trim()).filter(value => /^[A-Za-z0-9_.\[\]-]+$/.test(value)) : null;
}

function parseModelOptions(text) {
  const available = /Available:\s*([^\n]+)/i.exec(text);
  // "or a full model ID" is prose, not an option.
  return available ? available[1].split(',').map(value => value.trim()).filter(value => /^[A-Za-z0-9_.\[\]-]+$/.test(value)) : null;
}

function parseDeclaredContextLimit(text) {
  const current = /Current model:\s*`?([^`\n]+?)`?(?:\n|$)/i.exec(text);
  const match = current && /\(([0-9]+(?:\.[0-9]+)?)\s*([KM])\s+context\)/i.exec(current[1]);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return { label: current[1].trim(), tokens: Math.round(amount * (match[2].toUpperCase() === 'M' ? 1_000_000 : 1_000)) };
}

function modelMatchesDeclaration(model, label) {
  const modelTokens = String(model || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const labelTokens = String(label || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  return modelTokens.some(token => token.length > 2 && labelTokens.includes(token));
}

/**
 * The numerator is input + cache creation + cache read + output. Thinking is an output
 * detail, so it is exposed but deliberately not added again (which would double count).
 */
export function readContextConsumption(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = numberOrNull(usage.input_tokens);
  const cacheCreation = numberOrNull(usage.cache_creation_input_tokens);
  const cacheRead = numberOrNull(usage.cache_read_input_tokens);
  const output = numberOrNull(usage.output_tokens);
  if ([input, cacheCreation, cacheRead, output].some(value => value === null)) return null;
  return Object.freeze({
    inputTokens: input, cacheCreationInputTokens: cacheCreation, cacheReadInputTokens: cacheRead,
    outputTokens: output, thinkingTokens: numberOrNull(usage.output_tokens_details?.thinking_tokens),
    consumedTokens: input + cacheCreation + cacheRead + output,
  });
}

/**
 * Context is a fact only when the assistant message names the model that produced it.
 * Synthetic CLI replies can describe controls, but do not establish consumption.
 */
export function measuredContextForEvent(event) {
  const message = event?.message;
  return message?.model && message.model !== SYNTHETIC_MODEL
    ? readContextConsumption(message.usage)
    : null;
}

export function createSessionControls() {
  return { model: null, effort: null, modelOptions: [], effortOptions: [], declaredContextLimit: null, contextLimit: null, context: null };
}

/** Read one assistant event and return a new fact object only when it changed. */
export function updateSessionControls(previous, event) {
  const message = event?.message;
  if (!message || typeof message !== 'object') return previous;
  const next = { ...(previous || createSessionControls()) };
  let changed = false;
  const model = typeof message.model === 'string' && message.model !== SYNTHETIC_MODEL ? message.model : null;
  if (model && model !== next.model) {
    next.model = model;
    if (next.declaredContextLimit && !modelMatchesDeclaration(model, next.declaredContextLimit.label)) next.declaredContextLimit = null;
    changed = true;
  }
  if (model) {
    const context = measuredContextForEvent(event);
    if (context && JSON.stringify(context) !== JSON.stringify(next.context)) { next.context = context; changed = true; }
  }
  const text = textContent(message);
  const modelOptions = parseModelOptions(text);
  if (modelOptions && JSON.stringify(modelOptions) !== JSON.stringify(next.modelOptions)) { next.modelOptions = modelOptions; changed = true; }
  const effortOptions = parseOptionList(text, 'effort');
  if (effortOptions && JSON.stringify(effortOptions) !== JSON.stringify(next.effortOptions)) { next.effortOptions = effortOptions; changed = true; }
  const effort = /Set effort level to\s+([A-Za-z0-9_.\[\]-]+)\s+\(this session only\)/i.exec(text)?.[1] || null;
  if (effort && effort !== next.effort) { next.effort = effort; changed = true; }
  const declared = parseDeclaredContextLimit(text);
  if (declared && (!next.declaredContextLimit || declared.label !== next.declaredContextLimit.label || declared.tokens !== next.declaredContextLimit.tokens)) {
    next.declaredContextLimit = declared;
    changed = true;
  }
  if (!changed) return previous;
  next.contextLimit = contextLimitFor(next);
  return Object.freeze(next);
}

export function contextLimitFor(controls) {
  const declared = controls?.declaredContextLimit;
  return declared && modelMatchesDeclaration(controls?.model, declared.label) ? declared.tokens : null;
}
