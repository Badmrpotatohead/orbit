const PROMPT_LOG_PREFIX_RE = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[([^\]]+)\]\s?/;
const CLAUDE_EVENT_TYPES = new Set([
  'assistant',
  'user',
  'system',
  'result',
  'error',
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
  'stream_event',
]);

export function stripPromptLogPrefix(line) {
  const raw = String(line ?? '');
  const match = raw.match(PROMPT_LOG_PREFIX_RE);
  if (!match) return { line: raw, timestamp: null, channel: null, prefixed: false };
  return {
    line: raw.slice(match[0].length),
    timestamp: match[1],
    channel: match[2],
    prefixed: true,
  };
}

export function isClaudeStreamJsonEvent(value) {
  if (!value || typeof value !== 'object') return false;
  if (CLAUDE_EVENT_TYPES.has(value.type)) return true;
  if (value.type === 'stream_event' && value.event && typeof value.event === 'object') return true;
  return false;
}

export function normalizeClaudeStreamJsonLine(line) {
  const prefixed = stripPromptLogPrefix(line);
  const body = prefixed.line.trim();
  if (!body) return { ok: false, prefixed, reason: 'empty' };
  try {
    const event = JSON.parse(body);
    if (!event || typeof event !== 'object') return { ok: false, prefixed, reason: 'not-object' };
    return {
      ok: true,
      event,
      prefixed,
      claudeLike: isClaudeStreamJsonEvent(event),
      bytes: Buffer.byteLength(body, 'utf8'),
    };
  } catch (err) {
    return { ok: false, prefixed, reason: 'malformed-json', error: err };
  }
}

export function summarizeUnknownClaudeEvent(event, bytes = null) {
  const outer = event?.type || 'event';
  const inner = event?.event?.type || event?.subtype || event?.delta?.type || null;
  const label = inner && inner !== outer ? `${outer}/${inner}` : outer;
  const size = Number.isFinite(Number(bytes)) ? `, ${Math.max(0, Math.round(Number(bytes)))} bytes` : '';
  return `Received an unrecognized fable event (${label || 'event'}${size}).`;
}

export function extractClaudeAssistantText(event) {
  if (!event || typeof event !== 'object') return '';
  if (event.type === 'stream_event' && event.event) return extractClaudeAssistantText(event.event);
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    return event.message.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('');
  }
  if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
    return typeof event.delta.text === 'string' ? event.delta.text : '';
  }
  return '';
}
