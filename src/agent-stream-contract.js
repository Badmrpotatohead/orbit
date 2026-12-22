import { stripAnsi } from './codex-stream.js';

const MAX_RAW_BYTES = 16 * 1024;
const MAX_DETAIL_BYTES = 4096;
const CLAUDE_PROTOCOL_TYPES = new Set([
  'assistant',
  'content_block_delta',
  'content_block_start',
  'content_block_stop',
  'error',
  'message_delta',
  'message_start',
  'message_stop',
  'result',
  'system',
  'tool',
  'tool_result',
  'tool_use',
  'user',
]);
const CLAUDE_PROTOCOL_SUBTYPES = new Set(['init', 'task_started', 'task_notification']);

function cleanText(value) {
  return stripAnsi(String(value ?? '')).replace(/\r/g, '').trimEnd();
}

function utf8ByteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

function truncateByBytes(value, maxBytes = MAX_DETAIL_BYTES) {
  const text = cleanText(value);
  if (utf8ByteLength(text) <= maxBytes) return text;
  let used = 0;
  let clipped = '';
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > maxBytes) break;
    used += chBytes;
    clipped += ch;
  }
  return `${clipped}\n[Orbit truncated raw transport detail.]`;
}

function cap(value, max = MAX_DETAIL_BYTES) {
  return truncateByBytes(value, max);
}

function scopedBase({ project, sessionId, queueRowId } = {}) {
  return {
    project,
    sessionId,
    queueRowId: queueRowId ?? null,
    ts: new Date().toISOString(),
  };
}

export function makeRawEnvelope(agent, text, scope = {}, meta = {}) {
  const raw = cap(text, MAX_RAW_BYTES);
  if (!raw.trim()) return null;
  return {
    type: 'raw',
    ...scopedBase(scope),
    agent: agent || 'unknown',
    raw,
    line: raw,
    channel: meta.channel || 'transport',
    replay: meta.replay === true,
    replayOffset: meta.replayOffset ?? null,
    replayBytes: meta.replayBytes ?? null,
    reason: meta.reason || 'raw-only',
  };
}

function resolveAgentKey(agent, meta = {}) {
  const normalize = (value) => {
    const text = String(value ?? '').trim().toLowerCase();
    if (!text) return '';
    if (text.includes('claude')) return 'claude';
    if (text.includes('gemini')) return 'gemini';
    if (text.includes('codex')) return 'codex';
    return text;
  };
  if (meta?.agent && typeof meta.agent === 'string' && meta.agent.trim()) return normalize(meta.agent);
  if (typeof agent === 'string' && agent.trim()) return normalize(agent);
  if (agent && typeof agent === 'object') {
    const candidate = agent.agent || agent.kind || agent.type || agent.name || agent.label || agent.id;
    if (typeof candidate === 'string' && candidate.trim()) return normalize(candidate);
  }
  return 'unknown';
}

function resolveAgentLabel(agent, meta = {}) {
  const explicit = meta?.agentLabel || meta?.agent_label || (agent && typeof agent === 'object'
    ? agent.label || agent.displayName || agent.name
    : null);
  if (explicit) return String(explicit).trim();
  return agentLabel(resolveAgentKey(agent, meta));
}

function parseJsonCandidate(trimmed) {
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function isShellJsonCommand(meta = {}) {
  const command = String(meta.command || meta.shellCommand || meta.cmd || meta.argv?.join?.(' ') || '').toLowerCase();
  if (!command) return false;
  return /\b(?:cat|git\s+log|git\s+show|jq|python|node)\b/.test(command);
}

function hasClaudeProtocolShape(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  const type = String(candidate.type || '').toLowerCase();
  const subtype = String(candidate.subtype || '').toLowerCase();
  const messageContent = Array.isArray(candidate.message?.content) ? candidate.message.content : null;
  const blockContent = Array.isArray(candidate.content) ? candidate.content : null;
  const contentBlocks = messageContent || blockContent || [];
  const hasContentBlock = contentBlocks.some((block) => block && typeof block === 'object' && typeof block.type === 'string' && ['text', 'tool_use', 'tool_result'].includes(block.type));
  const hasProtocolField = [
    'content_block',
    'delta',
    'index',
    'message',
    'model',
    'session_id',
    'tool_name',
    'tool_use_id',
  ].some((key) => Object.prototype.hasOwnProperty.call(candidate, key));

  if (type === 'assistant' && messageContent) return true;
  if (type === 'user' && messageContent) return true;
  if (type === 'system' && (subtype || hasProtocolField)) return true;
  if ((type === 'tool' || type === 'tool_use' || type === 'tool_result') && hasProtocolField) return true;
  if (type === 'content_block_start' || type === 'content_block_delta' || type === 'content_block_stop' || type === 'message_start' || type === 'message_delta' || type === 'message_stop') return true;
  if (CLAUDE_PROTOCOL_TYPES.has(type) && (hasProtocolField || hasContentBlock || subtype || type === 'error' || type === 'result')) return true;
  return false;
}

function isClaudeProtocolJson(agent, trimmed, meta = {}) {
  if (resolveAgentKey(agent, meta) !== 'claude') return false;
  if (isShellJsonCommand(meta)) return false;
  const parsed = parseJsonCandidate(trimmed);
  if (parsed == null) return false;
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  return candidates.some(hasClaudeProtocolShape);
}

function classifyRawText(agent, text, meta = {}) {
  const raw = cleanText(text);
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^SUCCESS:\s+The process with PID \d+(?:\s+\(child process of PID \d+\))?\s+has been terminated\.\s*$/i.test(trimmed)) {
    return null;
  }
  if (/^\s*\[(?:CLI-stream|CLI-render|pd-cli|codex-output)\]\s+/i.test(trimmed)) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  const base = {
    agent: resolveAgentKey(agent, meta),
    rawType: meta.rawType || meta.reason || 'raw-fallback',
    timestamp: meta.ts || new Date().toISOString(),
    details: cap(trimmed),
    collapsed: true,
    mergeKey: meta.mergeKey || (meta.diagnosticKey ? `${resolveAgentKey(agent, meta)}:${meta.classification || 'raw'}:${meta.diagnosticKey}` : null),
  };

  if (isClaudeProtocolJson(agent, trimmed, meta)) {
    return null;
  }

  if (String(meta.classification || '').toLowerCase() === 'info') {
    return {
      ...base,
      type: 'diagnostic',
      status: 'Info',
      title: `${resolveAgentLabel(agent, meta)} stream info`,
      text: 'A plain stdout fragment was normalized through the stream classification path.',
      failed: false,
    };
  }

  if (/\bapply_patch\b|\*\*\* begin patch|\bpatch\b/.test(lower) && /\b(fail|failed|error|invalid|malformed|reject)\b/.test(lower)) {
    return {
      ...base,
      type: 'patch-failure',
      status: 'Failed',
      title: 'Patch failure',
      text: 'A patch operation failed outside the structured event stream.',
      failed: true,
    };
  }

  if (/\b(exit code|exited with code|command failed)\b/i.test(trimmed)) {
    const code = trimmed.match(/\b(?:exit code|code)\s+(-?\d+)/i)?.[1];
    return {
      ...base,
      type: Number(code) ? 'error' : 'command-result',
      status: Number(code) ? 'Error' : 'Succeeded',
      title: Number(code) ? 'Command failed' : 'Command completed',
      text: code != null ? `Command exited with code ${code}.` : 'Command emitted a process result.',
      exitCode: code != null ? Number(code) : null,
      failed: code != null && Number(code) !== 0,
    };
  }

  if (/\b(error|failed|exception|traceback|enoent|eacces|permission denied)\b/i.test(trimmed)) {
    return {
      ...base,
      type: 'error',
      status: 'Error',
      title: `${resolveAgentLabel(agent, meta)} stream error`,
      text: 'A raw transport fragment contained an error and was normalized before display.',
      failed: true,
    };
  }

  if (/\b(warn|warning|deprecated|rate limit|quota|retry|malformed|parse|parser|serde|transport)\b/i.test(trimmed)) {
    return {
      ...base,
      type: 'warning',
      status: 'Warning',
      title: `${resolveAgentLabel(agent, meta)} stream warning`,
      text: 'A raw transport fragment contained a warning and was normalized before display.',
    };
  }

  if (meta.flush === true || meta.replay === true || meta.reason) {
    return {
      ...base,
      type: 'diagnostic',
      status: 'Diagnostic',
      title: `${resolveAgentLabel(agent, meta)} stream diagnostic`,
      text: 'Orbit kept a parser fallback fragment out of the semantic transcript. Raw output contains the original text.',
    };
  }

  return null;
}

function agentLabel(agent) {
  const a = String(agent || 'Agent').toLowerCase();
  if (a === 'codex') return 'Codex';
  if (a === 'gemini') return 'Gemini';
  if (a === 'claude') return 'Claude';
  return 'Agent';
}

export function makeSemanticEnvelope(event, scope = {}, meta = {}) {
  if (!event) return null;
  return {
    type: 'agent-event',
    ...scopedBase(scope),
    event: {
      ...event,
      rawType: event.rawType || meta.rawType || 'agent-stream-contract',
      timestamp: event.timestamp || meta.ts || new Date().toISOString(),
    },
    replay: meta.replay === true,
    replayOffset: meta.replayOffset ?? null,
    replayBytes: meta.replayBytes ?? null,
  };
}

export function classifyRawEnvelope(agent, text, scope = {}, meta = {}) {
  const raw = makeRawEnvelope(agent, text, scope, meta);
  const semanticEvent = meta.suppressSemantic === true ? null : classifyRawText(agent, text, meta);
  return {
    raw,
    semantic: semanticEvent ? makeSemanticEnvelope(semanticEvent, scope, meta) : null,
  };
}

export function processExitEnvelope(agent, { code = 0, signal = null } = {}, scope = {}, meta = {}) {
  const numericCode = Number(code ?? 0);
  const failed = numericCode !== 0 || !!signal;
  return makeSemanticEnvelope({
    agent: resolveAgentKey(agent, meta),
    type: failed ? 'error' : 'diagnostic',
    status: failed ? 'Error' : 'Succeeded',
    title: failed ? `${resolveAgentLabel(agent, meta)} process ended` : `${resolveAgentLabel(agent, meta)} process completed`,
    text: signal
      ? `Process ended after signal ${signal}.`
      : `Process exited with code ${numericCode}.`,
    details: signal ? `Signal: ${signal}\nExit code: ${numericCode}` : `Exit code: ${numericCode}`,
    exitCode: numericCode,
    signal,
    failed,
    rawType: 'process-exit',
    collapsed: false,
  }, scope, meta);
}

export function emitEnvelopePair(broadcastDeployEvent, pair) {
  let semantic = 0;
  let raw = 0;
  if (typeof broadcastDeployEvent !== 'function' || !pair) return { semantic, raw };
  if (pair.semantic) {
    broadcastDeployEvent(pair.semantic);
    semantic++;
  }
  if (pair.raw) {
    broadcastDeployEvent(pair.raw);
    raw++;
  }
  return { semantic, raw };
}
