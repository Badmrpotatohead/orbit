// ============================================================
// Apollo tool-call normalization
// ============================================================
// Converts provider-specific tool-call payloads into the single shape consumed
// by the Apollo dispatcher: { id, name, input, args }.

function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : { value: parsed };
  } catch {
    return { _rawArguments: raw };
  }
}

function makeToolCall({ id, name, input }, index = 0, prefix = 'apollo_tool') {
  const cleanName = String(name || `tool_${index}`).trim() || `tool_${index}`;
  const args = parseJsonObject(input);
  return {
    id: id || `${prefix}_${cleanName}_${index}`,
    name: cleanName,
    input: args,
    args,
  };
}

export function normalizeApolloToolCalls(rawCalls = [], { prefix = 'apollo_tool' } = {}) {
  if (!Array.isArray(rawCalls)) return [];
  return rawCalls
    .map((call, index) => {
      if (!call || typeof call !== 'object') return null;
      const fn = call.function || call.functionCall || {};
      const name = call.name || fn.name;
      const input = call.input ?? call.args ?? fn.arguments ?? fn.args ?? {};
      return makeToolCall({ id: call.id, name, input }, index, prefix);
    })
    .filter(Boolean);
}

export function normalizeOpenAiToolCalls(message = {}) {
  return normalizeApolloToolCalls(message.tool_calls || [], { prefix: 'openai_tool' });
}

export function normalizeAnthropicToolCalls(content = []) {
  return normalizeApolloToolCalls(
    (Array.isArray(content) ? content : []).filter((block) => block?.type === 'tool_use'),
    { prefix: 'anthropic_tool' },
  );
}

export function normalizeGeminiToolCalls(parts = []) {
  return normalizeApolloToolCalls(
    (Array.isArray(parts) ? parts : [])
      .filter((part) => part?.functionCall)
      .map((part) => ({ id: part.functionCall.id, functionCall: part.functionCall })),
    { prefix: 'gemini_tool' },
  );
}

export function hasXmlToolCallMarkup(text = '') {
  const source = typeof text === 'string' ? text : String(text?.text || '');
  return /<orbit_tool_call\b/i.test(source)
    || /<\|DSML\|invoke\b/i.test(source)
    || /<(?:tool_call|execute_tool|invoke)\b/i.test(source)
    || /\[Calling [\w.:-]+\]/i.test(source);
}

function extractXmlTagText(source, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = re.exec(source);
  return match ? match[1].trim() : '';
}

function extractBalancedJson(source, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') inString = !inString;
    if (inString) continue;
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(startIndex, i + 1);
    }
  }
  return '';
}

export function normalizeXmlToolCalls(text = {}) {
  const source = typeof text === 'string' ? text : String(text?.text || '');
  const calls = [];

  const orbitRe = /<orbit_tool_call\b[^>]*>([\s\S]*?)<\/orbit_tool_call>/gi;
  let orbitMatch;
  while ((orbitMatch = orbitRe.exec(source)) !== null) {
    const body = orbitMatch[1] || '';
    const name = extractXmlTagText(body, 'tool');
    const parameters = extractXmlTagText(body, 'parameters');
    calls.push(makeToolCall({
      name,
      input: parameters || {},
    }, calls.length, 'orbit_xml_tool'));
  }

  const dsmlRe = /<\|DSML\|invoke\b[^>]*name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/\|DSML\|invoke>/gi;
  let dsmlMatch;
  while ((dsmlMatch = dsmlRe.exec(source)) !== null) {
    const jsonStart = dsmlMatch[2].indexOf('{');
    calls.push(makeToolCall({
      name: dsmlMatch[1],
      input: jsonStart === -1 ? {} : extractBalancedJson(dsmlMatch[2], jsonStart),
    }, calls.length, 'dsml_tool'));
  }

  const xmlRe = /<(?:tool_call|execute_tool|invoke)\b[^>]*(?:name|tool)=["']([^"']+)["'][^>]*>([\s\S]*?)<\/(?:tool_call|execute_tool|invoke)>/gi;
  let xmlMatch;
  while ((xmlMatch = xmlRe.exec(source)) !== null) {
    const jsonStart = xmlMatch[2].indexOf('{');
    calls.push(makeToolCall({
      name: xmlMatch[1],
      input: jsonStart === -1 ? {} : extractBalancedJson(xmlMatch[2], jsonStart),
    }, calls.length, 'xml_tool'));
  }

  const legacyRe = /\[Calling ([\w.:-]+)\]\s*/g;
  let legacyMatch;
  while ((legacyMatch = legacyRe.exec(source)) !== null) {
    const jsonStart = source.indexOf('{', legacyRe.lastIndex);
    calls.push(makeToolCall({
      name: legacyMatch[1],
      input: jsonStart === -1 ? {} : extractBalancedJson(source, jsonStart),
    }, calls.length, 'legacy_tool'));
  }

  return calls;
}
