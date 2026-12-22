import { escapeHtml } from '../utils/html.js';

// Agent Transcript v1 - shared browser-side semantic transcript contract,
// adapters, merge helpers, sanitizer, and pretty renderer.
// Loaded as a browser module; exposes window.AgentTranscript.

(function () {
  const AGENT_KINDS = new Set(['codex', 'gemini', 'claude', 'deepseek', 'qwen', 'unknown']);
  const EVENT_TYPES = new Set(['message', 'reasoning', 'command', 'tool', 'patch', 'todo', 'meta', 'warning', 'error', 'diagnostic', 'command-result', 'patch-failure']);
  const COLLAPSE_LINE_LIMIT = 30;
  const COLLAPSE_CHAR_LIMIT = 4096;
  const HARD_RENDER_LIMIT = 128 * 1024;
  const escapeTranscriptHtml = (value) => escapeHtml(value, { stripControls: true });

  function normalizeAgent(agent) {
    const a = String(agent || 'unknown').toLowerCase();
    return AGENT_KINDS.has(a) ? a : 'unknown';
  }

  function normalizeType(type) {
    const t = String(type || 'diagnostic').toLowerCase();
    return EVENT_TYPES.has(t) ? t : 'diagnostic';
  }

  function stripControls(value) {
    return String(value ?? '')
      .replace(/\x1B\][\s\S]*?(?:\x07|\x1B\\)/g, '')
      .replace(/\x1B[PX^_][\s\S]*?\x1B\\/g, '')
      .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\x1B[@-Z\\-_]/g, '')
      .replace(/\r/g, '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  }

  function safeSlice(str, maxChars) {
    if (!str || str.length <= maxChars) return str;
    let end = maxChars;
    // Never split a UTF-16 surrogate pair (high surrogate: 0xD800–0xDBFF)
    if ((str.charCodeAt(end - 1) & 0xFC00) === 0xD800) end--;
    return str.slice(0, end);
  }

  function safeStringify(value, maxChars = HARD_RENDER_LIMIT) {
    let text = '';
    if (value == null) text = '';
    else if (typeof value === 'string') text = value;
    else {
      try { text = JSON.stringify(value, null, 2); }
      catch { text = String(value); }
    }
    text = stripControls(text);
    if (text.length > maxChars) {
      return `${safeSlice(text, maxChars)}\n[Orbit truncated this payload before rendering because it was too large.]`;
    }
    return text;
  }

  function summarizeText(value, max = 120) {
    const text = stripControls(value).replace(/\s+/g, ' ').trim();
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 3))}...`;
  }

  function classifyInternalDiagnosticLine(value) {
    const text = stripControls(value).trim();
    if (!text) return null;

    if (/^SUCCESS:\s+The process with PID \d+(?:\s+\(child process of PID \d+\))?\s+has been terminated\.\s*$/i.test(text)) {
      return { category: 'process-cleanup', important: false, title: 'Process cleanup output' };
    }

    if (/\brmcp::transport::async_rw\b/i.test(text) && /\bserde\b/i.test(text)) {
      return { category: 'transport-serde', important: true, title: 'Transport diagnostic' };
    }

    if (/\b(?:stream|parser)\b/i.test(text) && /\b(?:diagnostic|malformed|parse failed|parser warning|discarded fragment)\b/i.test(text)) {
      return { category: 'stream-parser', important: true, title: 'Stream parser diagnostic' };
    }

    if (/^\s*\[(?:CLI-stream|CLI-render|pd-cli|codex-output)\]\s+/i.test(text)) {
      return { category: 'internal-stream-log', important: false, title: 'Internal stream log' };
    }

    return null;
  }

  // Returns a friendly display name from a raw MCP/Orbit tool name.
  // e.g. "mcp__lean-ctx__ctx_read" → "Ctx Read", "orbit_git_diff" → "Git Diff"
  function humanToolName(rawName) {
    const n = String(rawName || '');
    // Strip mcp__ prefix and optional server segment: mcp__lean-ctx__ctx_read → ctx_read
    const stripped = n.replace(/^mcp__[^_][\w-]*__/, '').replace(/^orbit_/, '');
    const candidate = stripped || n.split('__').pop() || n;
    return candidate.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  // Returns last 1-2 path components, max ~40 chars.
  function shortPath(p) {
    if (!p) return '';
    const s = String(p).replace(/\\/g, '/');
    const parts = s.split('/').filter(Boolean);
    if (!parts.length) return '';
    const tail = parts.length <= 2 ? parts.join('/') : `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    return tail.length > 40 ? `…${tail.slice(-38)}` : tail;
  }

  // Try to parse a JSON-stringified input object; returns original on failure.
  function tryParseJsonInput(input) {
    if (typeof input !== 'string') return input;
    if (!input.trim().startsWith('{') && !input.trim().startsWith('[')) return input;
    try { return JSON.parse(input); } catch { return input; }
  }

  // Generates a semantic title for a Claude MCP/Orbit tool call.
  // Strictly Claude-only — never called for Codex or Gemini events.
  function claudeHeuristicTitle(name, rawInput) {
    const n = String(name || '');
    const args = (typeof rawInput === 'object' && rawInput !== null)
      ? rawInput
      : tryParseJsonInput(rawInput) || {};
    const a = typeof args === 'object' && args !== null ? args : {};

    // Last __ segment identifies the specific tool regardless of server prefix.
    // e.g. "mcp__lean-ctx__ctx_read" → "ctx_read"
    const seg = n.split('__').pop() || n;

    // Helper: shorten a pattern string for display
    function shortPattern(pat) {
      const p = String(pat || '').slice(0, 35);
      return (pat && pat.length > 35) ? `${p}…` : p;
    }

    // ctx_read
    if (seg === 'ctx_read' || seg.endsWith('_ctx_read')) {
      const path = a.path || a.file || '';
      const mode = String(a.mode || '');
      const pp = shortPath(path);
      if (mode && /^lines:\d+(-\d+)?$/.test(mode)) {
        const range = mode.replace('lines:', '');
        return pp ? `Read ${pp}: ${range}` : `Read (lines ${range})`;
      }
      return pp ? `Read ${pp}` : 'Read';
    }

    // ctx_search / semantic_search
    if (seg === 'ctx_search' || seg === 'semantic_search' || seg.endsWith('_ctx_search')) {
      const pat = shortPattern(a.pattern || a.query || '');
      const pp = shortPath(a.path || '');
      if (pat && pp) return `Search "${pat}" in ${pp}`;
      if (pat) return `Search "${pat}"`;
      return 'Search';
    }

    // orbit_read_file / read_file (but not ctx_read)
    if (seg === 'orbit_read_file' || seg === 'read_file') {
      const pp = shortPath(a.path || a.file || a.name || '');
      return pp ? `Read ${pp}` : 'Read File';
    }

    // orbit_git_diff / git_diff
    if (seg === 'orbit_git_diff' || seg === 'git_diff') {
      const pp = shortPath(a.path || a.file || '');
      return pp ? `Git Diff ${pp}` : 'Git Diff';
    }

    // orbit_get_completions / get_completions
    if (seg === 'orbit_get_completions' || seg === 'get_completions') {
      const project = a.project || '';
      const count = a.count ? ` ×${a.count}` : '';
      return project ? `Get Completions — ${project}${count}` : `Get Completions${count}`;
    }

    // Generic: use any path-like arg if present
    const anyPath = a.path || a.file || a.filepath || a.src || a.target || '';
    if (anyPath) return `${humanToolName(n)}: ${shortPath(anyPath)}`;

    return humanToolName(n);
  }

  function shouldCollapse(text) {
    const s = String(text || '');
    return s.length > COLLAPSE_CHAR_LIMIT || s.split('\n').length > COLLAPSE_LINE_LIMIT;
  }

  function titleStatus(status, fallback = 'Meta') {
    const s = String(status || fallback).replace(/[_-]+/g, ' ').trim();
    if (!s) return fallback;
    return s.split(/\s+/).map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join(' ');
  }

  function statusTone(status, isError) {
    const s = String(status || '').toLowerCase();
    if (isError || s === 'failed' || s === 'error' || s.startsWith('exited')) return 'failure';
    if (s === 'warning' || s === 'warn' || s === 'declined') return 'warning';
    if (s === 'running' || s === 'in progress' || s === 'started') return 'command';
    if (s === 'succeeded' || s === 'success' || s === 'completed') return 'success';
    return 'meta';
  }

  function makeEvent(input) {
    const type = normalizeType(input?.type);
    const agent = normalizeAgent(input?.agent);
    const text = input?.text != null ? stripControls(input.text) : '';
    const output = input?.output != null ? safeStringify(input.output) : '';
    const status = input?.status ? titleStatus(input.status) : defaultStatusFor(type, input);
    const event = {
      id: input?.id || null,
      mergeKey: input?.mergeKey || null,
      agent,
      type,
      tone: input?.tone || statusTone(status, type === 'error' || input?.failed),
      status,
      title: stripControls(input?.title || ''),
      label: stripControls(input?.label || ''),
      text,
      command: stripControls(input?.command || ''),
      name: stripControls(input?.name || ''),
      cwd: stripControls(input?.cwd || ''),
      output,
      input: input?.input != null ? safeStringify(input.input) : '',
      details: input?.details != null ? safeStringify(input.details) : '',
      paths: Array.isArray(input?.paths) ? input.paths.map(stripControls).filter(Boolean) : [],
      timestamp: input?.timestamp || input?.ts || Date.now(),
      exitCode: input?.exitCode ?? null,
      signal: input?.signal || null,
      failed: !!input?.failed || type === 'error',
      count: Math.max(1, Number(input?.count || 1) || 1),
      collapsed: input?.collapsed ?? shouldCollapse(output || text),
      rawType: stripControls(input?.rawType || ''),
      diagnostic: stripControls(input?.diagnostic || ''),
    };
    if (!event.mergeKey) event.mergeKey = getAgentEventKey(event);
    return event;
  }

  function defaultStatusFor(type, input) {
    if (type === 'error') return 'Error';
    if (type === 'warning') return 'Warning';
    if (input?.phase === 'start') return 'Running';
    if (input?.failed) return 'Failed';
    if (type === 'command' || type === 'tool') return input?.output ? 'Succeeded' : 'Running';
    return 'Meta';
  }

  function getAgentEventKey(event) {
    if (!event) return null;
    if (event.id) return `${event.agent || 'unknown'}:${event.type || 'event'}:${event.id}`;
    if (event.mergeKey) return String(event.mergeKey);
    if (event.type === 'command') {
      const cmd = event.command || event.name;
      if (!cmd) return null;
      return [event.agent, 'command', cmd, event.cwd || ''].join('|');
    }
    if (event.type === 'tool') {
      const name = event.name || event.command;
      if (!name) return null;
      return [event.agent, 'tool', name, event.cwd || ''].join('|');
    }
    return null;
  }

  function mergeAgentRenderEvents(previous, next) {
    const prev = Array.isArray(previous) ? previous.slice() : [];
    const incoming = Array.isArray(next) ? next : [next];
    for (const raw of incoming) {
      const evt = makeEvent(raw);
      const key = getAgentEventKey(evt);
      if (key && (evt.type === 'command' || evt.type === 'tool' || evt.type === 'warning' || evt.type === 'error' || evt.type === 'diagnostic' || evt.type === 'message')) {
        const idx = prev.findIndex((item) => getAgentEventKey(item) === key);
        if (idx >= 0) {
          prev[idx] = mergeOne(prev[idx], evt);
          continue;
        }
      }
      prev.push(evt);
    }
    const AGENT_EVENTS_MAX = 2000;
    if (prev.length > AGENT_EVENTS_MAX) {
      prev.splice(0, prev.length - AGENT_EVENTS_MAX);
    }
    return prev;
  }

  function mergeOne(a, b) {
    if ((a.type === 'warning' || a.type === 'error' || a.type === 'diagnostic') && a.type === b.type) {
      const count = (Number(a.count) || 1) + (Number(b.count) || 1);
      const mergedDetails = [a.details || a.text, b.details || b.text].filter(Boolean).join('\n\n');
      return makeEvent({
        ...a,
        ...b,
        count,
        title: warningTitleWithCount(b.title || a.title || titleStatus(b.type || 'Diagnostic'), count),
        label: b.label || a.label,
        text: b.text || a.text,
        details: mergedDetails,
        status: b.status || a.status,
        tone: b.tone || a.tone,
        timestamp: b.timestamp || a.timestamp,
      });
    }
    const appendMessageText = a.type === 'message' && b.type === 'message'
      && a.rawType === 'content_block_delta' && b.rawType === 'content_block_delta';
    return makeEvent({
      ...a,
      ...b,
      title: b.title || a.title,
      label: b.label || a.label,
      text: appendMessageText ? `${a.text || ''}${b.text || ''}` : (b.text || a.text),
      command: b.command || a.command,
      name: b.name || a.name,
      cwd: b.cwd || a.cwd,
      input: b.input || a.input,
      output: b.output || a.output,
      details: b.details || a.details,
      paths: b.paths?.length ? b.paths : a.paths,
      status: b.status || a.status,
      tone: b.tone || a.tone,
      failed: a.failed || b.failed,
      count: b.count || a.count,
      timestamp: b.timestamp || a.timestamp,
    });
  }

  function warningTitleWithCount(title, count) {
    const base = String(title || 'Warning').replace(/\s*\(\d+\s+(?:fragments|events|warnings)\)$/i, '');
    return count > 1 ? `${base} (${count} fragments)` : base;
  }

  function codexItem(evt) {
    return evt?.item || evt?.delta?.item || {};
  }

  function codexItemType(evt) {
    const item = codexItem(evt);
    return item.type || evt?.item_type || evt?.itemType || '';
  }

  function textFrom(value) {
    if (Array.isArray(value)) return value.filter(Boolean).map(textFrom).join('\n');
    if (value == null) return '';
    if (typeof value === 'string') return value;
    return safeStringify(value);
  }

  const claudeInputJsonBuffers = new Map();
  const CLAUDE_INPUT_JSON_BUFFER_LIMIT = 4096;

  function claudeBlockKey(evt) {
    return String(evt?.tool_use_id || evt?.id || (evt?.index ?? 'default'));
  }

  function byteLength(value) {
    try { return new TextEncoder().encode(String(value || '')).length; } catch { return String(value || '').length; }
  }

  function truncatePreview(value, max = 1000) {
    const text = stripControls(value).trim();
    if (text.length <= max) return text;
    return `${safeSlice(text, max)}... (${byteLength(text)} bytes total)`;
  }

  function clearClaudeInputBuffers(evt) {
    if (evt?.index != null || evt?.id || evt?.tool_use_id) claudeInputJsonBuffers.delete(claudeBlockKey(evt));
    if (evt?.type === 'message_stop') claudeInputJsonBuffers.clear();
  }

  function appendClaudeInputJsonDelta(evt, partial) {
    const key = claudeBlockKey(evt);
    const prev = claudeInputJsonBuffers.get(key) || '';
    const next = `${prev}${partial || ''}`;
    const capped = next.length > CLAUDE_INPUT_JSON_BUFFER_LIMIT ? next.slice(0, CLAUDE_INPUT_JSON_BUFFER_LIMIT) : next;
    claudeInputJsonBuffers.set(key, capped);
    return {
      preview: truncatePreview(capped),
      bytes: byteLength(next),
      truncated: next.length > capped.length,
    };
  }

  function claudeFilePathFromTool(name, input) {
    const n = String(name || '');
    const seg = n.split('__').pop() || n;
    const args = (typeof input === 'object' && input !== null) ? input : tryParseJsonInput(input);
    const a = (typeof args === 'object' && args !== null) ? args : {};
    const fileTools = new Set(['Write', 'Edit', 'NotebookEdit', 'write_file', 'edit_file', 'ctx_edit', 'orbit_write_file']);
    if (!fileTools.has(seg) && !fileTools.has(n)) return '';
    return a.file_path || a.path || a.file || a.notebook_path || '';
  }

  function claudeToolEvents({ id, name, input, rawType, timestamp, phase = 'start' }) {
    const toolEvent = makeEvent({ id, agent: 'claude', type: 'tool', status: 'Running', name: name || 'tool', input: input || '', rawType, timestamp, phase });
    const filePath = claudeFilePathFromTool(name, input);
    if (!filePath) return toolEvent;
    const patchEvent = makeEvent({
      agent: 'claude',
      type: 'patch',
      status: 'Running',
      text: `${humanToolName(name)} ${shortPath(filePath)}`,
      paths: [filePath],
      rawType,
      timestamp,
      mergeKey: `claude:file:${id || name || filePath}`,
    });
    return [toolEvent, patchEvent];
  }

  function codexEventText(evt) {
    const item = codexItem(evt);
    return textFrom(evt?.text ?? evt?.message ?? evt?.content ?? evt?.delta ?? item.text ?? item.message ?? item.content ?? item.summary);
  }

  function codexCommandText(evt) {
    const item = codexItem(evt);
    const command = item.command ?? evt?.command ?? item.cmd ?? evt?.cmd ?? item.arguments?.cmd ?? item.arguments?.command ?? '';
    return Array.isArray(command) ? command.join(' ') : String(command || '');
  }

  function codexCommandOutput(evt) {
    const item = codexItem(evt);
    return textFrom(item.aggregated_output ?? evt?.aggregated_output ?? item.output ?? evt?.output ?? item.stdout ?? evt?.stdout ?? '');
  }

  function codexFailed(evt) {
    const item = codexItem(evt);
    const raw = String(item.status ?? evt?.status ?? '').toLowerCase();
    const exitCode = item.exit_code ?? evt?.exit_code ?? item.exitCode ?? evt?.exitCode;
    return item.is_error === true || evt?.is_error === true || raw === 'failed' || raw === 'error' || (exitCode != null && Number(exitCode) !== 0);
  }

  function codexToolName(evt) {
    const item = codexItem(evt);
    const server = item.server || evt?.server || item.server_name || evt?.server_name || '';
    const tool = item.tool || evt?.tool || item.name || evt?.name || '';
    return [server, tool].filter(Boolean).join('/') || 'tool';
  }

  function codexPatchPaths(evt) {
    const item = codexItem(evt);
    const changes = item.changes || evt?.changes || item.files || item.paths || [];
    if (!Array.isArray(changes)) return [];
    return changes.map((c) => typeof c === 'string' ? c : (c?.path || c?.file || c?.target || c?.source || '')).filter(Boolean);
  }

  function codexToAgentEvent(evt, ts) {
    if (!evt || !evt.type) return null;
    const item = codexItem(evt);
    const itemType = codexItemType(evt);
    const id = item.id || evt.id || item.call_id || evt.call_id || null;
    const rawType = itemType ? `${evt.type}:${itemType}` : evt.type;

    if (evt.type === 'codex-diagnostic') {
      const reason = evt.reason || 'diagnostic';
      const fallbackRendered = evt.fallbackRendered === true;
      const fallbackText = fallbackRendered
        ? 'Orbit rendered available fallback output and kept listening.'
        : 'Orbit discarded that malformed fragment and kept listening.';
      const detail = [
        `Reason: ${reason}`,
        evt.bufferSize != null ? `Fragment length: ${evt.bufferSize}` : null,
        evt.message || null,
        evt.details || null,
        evt.repair ? `PTY repair: ${evt.repair}` : null,
      ].filter(Boolean).join('\n');
      const title = evt.level === 'error'
        ? 'Codex parser error'
        : (reason === 'malformed_event' ? 'Codex stream warning' : 'Codex parser warning');
      const text = reason === 'malformed_event'
        ? `A malformed Codex stream fragment was skipped. ${fallbackText}`
        : `${evt.message || 'Codex reported a stream parser warning.'} ${fallbackText}`;
      return makeEvent({
        agent: 'codex',
        type: evt.level === 'error' ? 'error' : 'warning',
        status: evt.level === 'error' ? 'Error' : 'Warning',
        title,
        text,
        details: detail,
        rawType,
        diagnostic: evt.message || reason,
        mergeKey: evt.mergeKey || (evt.diagnosticKey ? `codex:diagnostic:${evt.streamKey || 'stream'}:${evt.diagnosticKey}` : `codex:diagnostic:${evt.streamKey || 'stream'}:${reason}`),
        collapsed: true,
        timestamp: ts,
      });
    }
    if (evt.type === 'thread.started') {
      const sid = evt.thread_id || evt.session_id || item.thread_id || '';
      return makeEvent({ agent: 'codex', type: 'meta', status: 'Meta', text: sid ? `Codex session ${String(sid).slice(0, 8)}` : 'Codex session started', rawType, timestamp: ts });
    }
    if (evt.type === 'turn.started') return makeEvent({ agent: 'codex', type: 'meta', status: 'Running', text: 'Turn started', rawType, timestamp: ts });
    if (evt.type === 'turn.completed') {
      const usage = evt.usage || evt.token_usage || {};
      const total = usage.total || usage;
      const input = total.input_tokens ?? usage.input_tokens;
      const output = total.output_tokens ?? usage.output_tokens;
      const text = input != null || output != null ? `Tokens used ${input || 0} input / ${output || 0} output` : 'Turn completed';
      return makeEvent({ agent: 'codex', type: 'meta', status: 'Succeeded', text, rawType, timestamp: ts });
    }
    if (evt.type === 'turn.failed' || evt.type === 'error') {
      return makeEvent({ agent: 'codex', type: 'error', status: 'Error', text: evt.error?.message || evt.error || evt.message || 'Codex error', rawType, timestamp: ts, failed: true });
    }
    if (evt.type === 'reasoning' || evt.type === 'reasoning.delta' || itemType === 'reasoning') {
      const text = textFrom(item.summary ?? evt.summary ?? item.content ?? evt.content ?? evt.text);
      return text ? makeEvent({ agent: 'codex', type: 'reasoning', status: 'Meta', text, rawType, timestamp: ts }) : null;
    }
    if (evt.type === 'todo_list' || itemType === 'todo_list') {
      const todos = evt.todos || evt.items || item.todos || item.items || item.entries || [];
      const text = Array.isArray(todos) && todos.length
        ? todos.map((t) => `${titleStatus(t?.status || 'pending')}: ${t?.text || t?.content || t?.step || String(t)}`).join('\n')
        : 'Todo list updated';
      return makeEvent({ agent: 'codex', type: 'todo', status: 'Meta', text, rawType, timestamp: ts });
    }
    if (evt.type === 'item.updated') {
      if (itemType === 'todo_list' || itemType === 'reasoning') return codexToAgentEvent({ ...evt, type: itemType === 'todo_list' ? 'todo_list' : 'reasoning' }, ts);
      return makeEvent({ agent: 'codex', type: 'meta', status: 'Meta', text: itemType ? `${itemType} updated` : 'Item updated', rawType, timestamp: ts });
    }
    if (evt.type === 'item.started' && itemType === 'command_execution') {
      const command = codexCommandText(evt) || 'command';
      return makeEvent({ id, mergeKey: id ? null : 'codex:command:active', agent: 'codex', type: 'command', status: 'Running', command, title: command, cwd: item.cwd || evt.cwd || '', rawType, timestamp: ts, phase: 'start' });
    }
    if (evt.type === 'item.completed' && itemType === 'command_execution') {
      const failed = codexFailed(evt);
      const exitCode = item.exit_code ?? evt.exit_code ?? item.exitCode ?? evt.exitCode;
      const command = codexCommandText(evt) || item.command || evt.command || '';
      return makeEvent({ id, mergeKey: id ? null : 'codex:command:active', agent: 'codex', type: 'command', status: failed ? 'Failed' : 'Succeeded', command, title: command, cwd: item.cwd || evt.cwd || '', output: codexCommandOutput(evt), exitCode, rawType, timestamp: ts, failed });
    }
    if (evt.type === 'item.started' && itemType === 'mcp_tool_call') {
      const name = codexToolName(evt);
      return makeEvent({ id, agent: 'codex', type: 'tool', status: 'Running', name, input: item.arguments || item.input || evt.input || '', rawType, timestamp: ts, phase: 'start' });
    }
    if (evt.type === 'item.completed' && itemType === 'mcp_tool_call') {
      const failed = String(item.status || evt.status || '').toLowerCase() === 'failed' || !!(item.error || evt.error);
      return makeEvent({ id, agent: 'codex', type: 'tool', status: failed ? 'Failed' : 'Succeeded', name: codexToolName(evt), output: item.error?.message || item.error || evt.error?.message || evt.error || item.output || evt.output || '', rawType, timestamp: ts, failed });
    }
    if ((evt.type === 'item.started' || evt.type === 'item.completed') && itemType === 'web_search') {
      return makeEvent({ agent: 'codex', type: 'tool', tone: 'search', status: evt.type === 'item.started' ? 'Running' : 'Succeeded', name: 'Web search', text: item.query || evt.query || '', rawType, timestamp: ts });
    }
    if (itemType === 'file_change') {
      return makeEvent({ id, agent: 'codex', type: 'patch', status: evt.type === 'item.started' ? 'Running' : 'Succeeded', text: evt.type === 'item.started' ? 'Applying patch' : `Patch ${item.status || 'completed'}`, paths: codexPatchPaths(evt), rawType, timestamp: ts });
    }
    if (evt.type === 'turn.diff.updated' || evt.type === 'turn_diff.updated') {
      return makeEvent({ agent: 'codex', type: 'patch', status: 'Meta', text: evt.diff || '', rawType, timestamp: ts });
    }
    if (itemType === 'agent_message' || evt.type === 'agent_message' || evt.type === 'agent.message') {
      const text = codexEventText(evt);
      return text ? makeEvent({ agent: 'codex', type: 'message', status: 'Meta', text, rawType, timestamp: ts }) : null;
    }
    return makeEvent({ agent: 'codex', type: 'meta', status: 'Warning', text: `Unrecognized Codex event: ${safeStringify(evt, 8000)}`, rawType, diagnostic: 'Unknown Codex event type', timestamp: ts });
  }

  function geminiToAgentEvent(evt, ts) {
    if (!evt) return null;
    const rawType = evt.type || 'stdout';
    if (rawType === 'message') {
      const text = evt.chunk || evt.text || evt.content || '';
      return text ? makeEvent({ agent: 'gemini', type: 'message', status: 'Meta', text, rawType, timestamp: ts }) : null;
    }
    if (rawType === 'tool_use') {
      const id = evt.tool_id || evt.id || evt.call_id || null;
      const name = evt.tool_name || evt.toolName || evt.name || 'tool';
      return makeEvent({ id, agent: 'gemini', type: 'tool', status: 'Running', name, input: evt.input || evt.args || '', rawType, timestamp: ts, phase: 'start' });
    }
    if (rawType === 'tool_result') {
      const id = evt.tool_id || evt.tool_use_id || evt.id || null;
      const failed = evt.status === 'error' || evt.status === 'failed' || evt.is_error === true;
      const name = evt.tool_name || evt.toolName || evt.name || (id ? String(id).split('_').slice(0, -1).join('_') : 'tool');
      return makeEvent({ id, agent: 'gemini', type: 'tool', status: failed ? 'Failed' : 'Succeeded', name: name || 'tool', output: evt.output ?? evt.result ?? evt.content ?? '', rawType, timestamp: ts, failed });
    }
    if (rawType === 'error') {
      return makeEvent({ agent: 'gemini', type: 'error', status: 'Error', text: evt.message || evt.error || safeStringify(evt), rawType, timestamp: ts, failed: true });
    }
    if (rawType === 'result') {
      return makeEvent({ agent: 'gemini', type: 'meta', status: evt.error ? 'Error' : 'Succeeded', text: evt.result || evt.message || 'Gemini run completed', output: evt.output || '', rawType, timestamp: ts, failed: !!evt.error });
    }
    if (rawType === 'stdout' || rawType === 'stderr') {
      return makeEvent({ agent: 'gemini', type: rawType === 'stderr' ? 'warning' : 'diagnostic', status: rawType === 'stderr' ? 'Warning' : 'Diagnostic', text: evt.line || evt.text || '', rawType, timestamp: ts });
    }
    return makeEvent({ agent: 'gemini', type: 'diagnostic', status: 'Diagnostic', text: safeStringify(evt, 8000), rawType, timestamp: ts });
  }

  function claudeToAgentEvent(evt, ts) {
    if (!evt) return null;
    // Claude Code v2.1.183 wraps API stream events in a stream_event envelope —
    // unwrap and re-dispatch so the inner content_block_* / message_* events hit
    // the existing handlers instead of falling through to rawDiagnostic().
    if (evt.type === 'stream_event' && evt.event) return claudeToAgentEvent(evt.event, ts);
    const type = evt.type || 'stdout';
    const rawDiagnostic = () => makeEvent({ agent: 'claude', type: 'diagnostic', status: 'Diagnostic', title: 'Claude stream diagnostic', text: safeStringify(evt, 8000), rawType: type, timestamp: ts, collapsed: true });
    if (type === 'message_start') return null;
    if (type === 'content_block_start') {
      const block = evt.content_block || {};
      if (block.type === 'tool_use') {
        return claudeToolEvents({ id: block.id, name: block.name || 'tool', input: block.input || '', rawType: type, timestamp: ts });
      }
      if (block.type === 'thinking') return makeEvent({ agent: 'claude', type: 'reasoning', status: 'Meta', title: 'Thinking', text: 'Thinking started.', rawType: type, timestamp: ts, collapsed: true });
      return null;
    }
    if (type === 'content_block_delta') {
      const delta = evt.delta || {};
      if (delta.type === 'text_delta' && delta.text) {
        return makeEvent({ agent: 'claude', type: 'message', status: 'Meta', text: delta.text, rawType: type, timestamp: ts, mergeKey: `claude:message:${evt.index ?? 'default'}` });
      }
      if (delta.type === 'thinking_delta') {
        return makeEvent({ agent: 'claude', type: 'reasoning', status: 'Meta', title: 'Thinking', text: delta.thinking ? truncatePreview(delta.thinking, 1000) : 'Thinking...', rawType: 'thinking_delta', timestamp: ts, mergeKey: `claude:thinking:${evt.index ?? 'default'}`, collapsed: true });
      }
      if (delta.type === 'signature_delta') {
        return makeEvent({ agent: 'claude', type: 'meta', status: 'Meta', text: `Thinking signature received (${byteLength(delta.signature || '')} bytes).`, rawType: 'signature_delta', timestamp: ts });
      }
      if (delta.type === 'input_json_delta') {
        const agg = appendClaudeInputJsonDelta(evt, delta.partial_json || '');
        return makeEvent({ agent: 'claude', type: 'meta', status: 'Meta', text: `Tool input streamed (${agg.bytes} bytes).`, details: agg.preview, rawType: 'input_json_delta', timestamp: ts, collapsed: true, mergeKey: `claude:tool-input:${claudeBlockKey(evt)}` });
      }
      return null;
    }
    if (type === 'content_block_stop') { clearClaudeInputBuffers(evt); return null; }
    if (type === 'message_delta') {
      const usage = evt.usage || {};
      const thinking = usage.output_tokens_details?.thinking_tokens;
      if (thinking != null) return makeEvent({ agent: 'claude', type: 'meta', status: 'Meta', text: `Thinking tokens: ${thinking}`, rawType: type, timestamp: ts });
      return null;
    }
    if (type === 'message_stop') { clearClaudeInputBuffers(evt); return null; }
    if (type === 'assistant' && Array.isArray(evt.message?.content)) {
      const events = [];
      const text = evt.message.content.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n');
      if (text) events.push(makeEvent({ agent: 'claude', type: 'message', status: 'Meta', text, rawType: type, timestamp: ts }));
      const thinking = evt.message.content.filter((b) => b.type === 'thinking').map((b) => b.thinking || b.text || '').filter(Boolean).join('\n');
      if (thinking) events.push(makeEvent({ agent: 'claude', type: 'reasoning', status: 'Meta', title: 'Thinking', text: truncatePreview(thinking, 1600), rawType: 'assistant:thinking', timestamp: ts, collapsed: true }));
      for (const tool of evt.message.content.filter((b) => b.type === 'tool_use')) {
        const mapped = claudeToolEvents({ id: tool.id, name: tool.name || 'tool', input: tool.input || '', rawType: 'assistant:tool_use', timestamp: ts });
        if (Array.isArray(mapped)) events.push(...mapped);
        else events.push(mapped);
      }
      if (events.length) return events.length === 1 ? events[0] : events;
    }
    if (type === 'user' && Array.isArray(evt.message?.content)) {
      const result = evt.message.content.find((b) => b.type === 'tool_result');
      if (result) return makeEvent({ id: result.tool_use_id || result.id, agent: 'claude', type: 'tool', status: result.is_error ? 'Failed' : 'Succeeded', name: result.name || 'tool', output: result.content || '', rawType: 'user:tool_result', timestamp: ts, failed: !!result.is_error });
    }
    if ((type === 'tool' || type === 'tool_result') && (evt.tool_use_id || evt.id || evt.content != null)) {
      return makeEvent({ id: evt.tool_use_id || evt.id, agent: 'claude', type: 'tool', status: evt.is_error ? 'Failed' : 'Succeeded', name: evt.name || 'tool', output: evt.content ?? evt.result ?? '', rawType: type, timestamp: ts, failed: !!evt.is_error });
    }
    if (type === 'system') {
      if (evt.subtype === 'task_notification') {
        return makeEvent({ agent: 'claude', type: 'tool', status: 'Succeeded', name: evt.tool_name || evt.name || 'task', text: evt.message || evt.summary || 'Task notification received.', rawType: 'system:task_notification', timestamp: ts });
      }
      const text = evt.subtype === 'init' ? `Session started${evt.model ? ` - ${evt.model}` : ''}` : (evt.summary || evt.description || evt.subtype || 'System event');
      return makeEvent({ agent: 'claude', type: 'meta', status: 'Meta', text, rawType: type, timestamp: ts });
    }
    if (type === 'result') {
      return makeEvent({ agent: 'claude', type: evt.is_error ? 'error' : 'meta', status: evt.is_error ? 'Error' : 'Succeeded', text: evt.result || evt.subtype || 'Result', rawType: type, timestamp: ts, failed: !!evt.is_error });
    }
    if (type === 'error') {
      return makeEvent({ agent: 'claude', type: 'error', status: 'Error', text: evt.message || evt.error || safeStringify(evt), rawType: type, timestamp: ts, failed: true });
    }
    return rawDiagnostic();
  }

  function renderAgentEventHtml(event) {
    const evt = makeEvent(event);
    const tone = toneClass(evt);
    if (evt.type === 'message') return `<div class="agent-transcript-event agent-transcript-message ${tone}"><div class="agent-transcript-label">${escapeTranscriptHtml(evt.agent)}</div><div class="agent-transcript-text">${escapeTranscriptHtml(evt.text)}</div></div>`;
    if (evt.type === 'reasoning') return `<div class="agent-transcript-event agent-transcript-reasoning ${tone}"><div class="agent-transcript-text">${escapeTranscriptHtml(evt.text)}</div></div>`;
    if (evt.type === 'command') return renderBlock(evt, 'terminal', evt.command || evt.title || 'Command', commandSecondLine(evt), evt.output);
    if (evt.type === 'tool') {
      // Semantic title: Claude-only heuristic mapper; Codex/Gemini keep raw name unchanged.
      const toolTitle = evt.agent === 'claude'
        ? claudeHeuristicTitle(evt.name, tryParseJsonInput(evt.input))
        : (evt.name || 'Tool');
      // Input args go into a non-intrusive metadata block; output is the primary body.
      const argsBlock = renderArgsMetadata(evt.input);
      const body = evt.output || evt.text || '';
      return renderBlock(evt, evt.tone === 'search' ? 'search' : 'build', toolTitle, toolSecondLine(evt), body, argsBlock);
    }
    if (evt.type === 'patch') return renderPatch(evt);
    if (evt.type === 'patch-failure') return renderBlock(evt, 'error', evt.title || 'Patch failure', evt.text || 'Patch failed.', evt.details || evt.output || evt.text);
    if (evt.type === 'command-result') return renderBlock(evt, 'terminal', evt.title || 'Command result', evt.text || 'Command completed.', evt.details || evt.output || evt.text);
    if (evt.type === 'todo') return renderBlock(evt, 'checklist', evt.title || 'Todo', 'Todo list updated.', evt.text);
    if (evt.type === 'warning') return renderBlock(evt, 'warning', evt.title || 'Warning', evt.text || 'Orbit detected a warning and kept the transcript safe.', evt.details || evt.output || evt.text);
    if (evt.type === 'error') return renderBlock(evt, 'error', evt.title || 'Error', 'This event failed. Review the output below.', evt.details || evt.output || evt.text);
    if (evt.type === 'diagnostic') return renderBlock(evt, 'info', evt.title || 'Diagnostic', evt.text || 'Diagnostic event.', evt.details || evt.output || evt.text);
    return `<div class="agent-transcript-event agent-transcript-meta ${tone}">${escapeTranscriptHtml(evt.text || evt.status || 'Meta')}</div>`;
  }

  function toneClass(evt) {
    return `agent-tone-${escapeTranscriptHtml(evt.tone || evt.type || 'meta')}`;
  }

  function commandSecondLine(evt) {
    if (evt.status === 'Running') return 'Command is running.';
    if (evt.failed) return evt.exitCode != null ? `Command failed with exit code ${evt.exitCode}.` : 'Command failed - see output below.';
    if (evt.exitCode != null) return `Command finished with exit code ${evt.exitCode}.`;
    return evt.output ? 'Command finished. Output is below.' : 'Command finished.';
  }

  function toolSecondLine(evt) {
    if (evt.status === 'Running') return 'Tool call is running.';
    if (evt.failed) return 'Tool call failed - see output below.';
    return evt.output ? 'Tool call succeeded. Output is below.' : 'Tool call succeeded.';
  }

  // Renders input args as a non-intrusive collapsed metadata details block.
  function renderArgsMetadata(input) {
    if (!input) return '';
    const raw = safeStringify(input, 2048);
    if (!raw || raw === '{}' || raw === '[]' || raw === 'null') return '';
    return `<details class="agent-transcript-args-meta">
      <summary class="agent-transcript-args-meta-label">Args</summary>
      <pre class="agent-transcript-args-meta-body">${escapeTranscriptHtml(raw)}</pre>
    </details>`;
  }

  function renderBlock(evt, icon, title, subtitle, body, metaHtml = '') {
    const safeBody = safeStringify(body || '');
    // Failed events are never auto-collapsed — error context must stay visible.
    const collapsed = !evt.failed && (!!evt.collapsed || shouldCollapse(safeBody));
    const tooLarge = safeBody.length >= HARD_RENDER_LIMIT;
    const detailsOpen = collapsed ? '' : ' open';
    const bodyHtml = safeBody ? `<pre class="agent-transcript-output">${escapeTranscriptHtml(safeBody)}</pre>` : '';
    const note = collapsed ? '<div class="agent-transcript-collapse-note">Output was too large, so Orbit collapsed it. Expand to view full text.</div>' : '';
    const label = collapsed ? 'Show full output' : 'Hide full output';
    return `<details class="agent-transcript-event agent-transcript-block ${toneClass(evt)}"${detailsOpen}>
      <summary class="agent-transcript-summary">
        <span class="material-symbols-outlined agent-transcript-icon" title="${escapeTranscriptHtml(evt.type)}">${escapeTranscriptHtml(icon)}</span>
        <span class="agent-transcript-status">${escapeTranscriptHtml(evt.status)}</span>
        <span class="agent-transcript-title">${escapeTranscriptHtml(summarizeText(title, 180))}</span>
      </summary>
      <div class="agent-transcript-subtitle">${escapeTranscriptHtml(subtitle)}${tooLarge ? ' Full output was capped before DOM rendering.' : ''}</div>
      ${note}
      ${bodyHtml}
      ${metaHtml}
      <div class="agent-transcript-toggle-label">${escapeTranscriptHtml(label)}</div>
    </details>`;
  }

  function renderPatch(evt) {
    const raw = evt.text || evt.output || evt.paths.join('\n') || 'Patch updated';
    const lines = safeStringify(raw).split('\n').map((line) => {
      const cls = line.startsWith('+') && !line.startsWith('+++') ? ' add' : line.startsWith('-') && !line.startsWith('---') ? ' del' : '';
      return `<span class="agent-transcript-diff-line${cls}">${escapeTranscriptHtml(line)}</span>`;
    }).join('\n');
    return `<details class="agent-transcript-event agent-transcript-block ${toneClass(evt)}" open>
      <summary class="agent-transcript-summary"><span class="material-symbols-outlined agent-transcript-icon" title="Patch">difference</span><span class="agent-transcript-status">${escapeTranscriptHtml(evt.status)}</span><span class="agent-transcript-title">Patch</span></summary>
      <pre class="agent-transcript-output agent-transcript-diff">${lines}</pre>
    </details>`;
  }

  function renderEventsHtml(events) {
    return (events || []).map(renderAgentEventHtml).join('');
  }

  function appendEvent(entry, event, opts) {
    if (!entry || !entry._prettyContainer || !event) return;
    const wasAtBottom = entry._prettyContainer.scrollHeight - entry._prettyContainer.scrollTop - entry._prettyContainer.clientHeight < 40;
    entry._agentRenderEvents = mergeAgentRenderEvents(entry._agentRenderEvents || [], event);
    if (opts?.skipRender) return;
    let host = entry._prettyContainer.querySelector('[data-agent-transcript-events="1"]');
    if (!host) {
      host = document.createElement('div');
      host.dataset.agentTranscriptEvents = '1';
      entry._prettyContainer.appendChild(host);
    }
    host.innerHTML = renderEventsHtml(entry._agentRenderEvents);
    if (wasAtBottom) entry._prettyContainer.scrollTop = entry._prettyContainer.scrollHeight;
  }

  function appendInternalDiagnostic(entry, line, info) {
    if (!entry || !info?.important) return;
    const key = `internal-diagnostic:${info.category || 'stream'}`;
    const seen = entry._agentInternalDiagnosticKeys || (entry._agentInternalDiagnosticKeys = new Set());
    if (seen.has(key)) return;
    seen.add(key);
    appendEvent(entry, {
      agent: 'unknown',
      type: 'warning',
      status: 'Warning',
      title: info.title || 'Internal diagnostic',
      text: 'Orbit hid an internal transport diagnostic from the main transcript. Raw output still contains the original line.',
      details: line,
      mergeKey: key,
      collapsed: true,
      timestamp: Date.now(),
    });
  }

  function finalizeOpenEvents(entry, result) {
    if (!entry || !Array.isArray(entry._agentRenderEvents) || !entry._agentRenderEvents.length) return;
    let changed = false;
    const failed = !!result?.failed;
    const status = failed ? 'Failed' : 'Succeeded';
    const output = failed
      ? 'Session ended before this call emitted a final result.'
      : 'Session ended before this call emitted a final result; marking it complete.';
    entry._agentRenderEvents = entry._agentRenderEvents.map((event) => {
      const evt = makeEvent(event);
      if ((evt.type !== 'command' && evt.type !== 'tool') || evt.status !== 'Running') return evt;
      changed = true;
      return makeEvent({
        ...evt,
        status,
        failed,
        output: evt.output || output,
        collapsed: true,
        timestamp: Date.now(),
      });
    });
    if (!changed || !entry._prettyContainer) return;
    const host = entry._prettyContainer.querySelector('[data-agent-transcript-events="1"]');
    if (host) host.innerHTML = renderEventsHtml(entry._agentRenderEvents);
  }

  window.AgentTranscript = {
    AGENT_KINDS: Array.from(AGENT_KINDS),
    EVENT_TYPES: Array.from(EVENT_TYPES),
    COLLAPSE_LINE_LIMIT,
    COLLAPSE_CHAR_LIMIT,
    stripControls,
    escapeHtml,
    safeStringify,
    makeEvent,
    getAgentEventKey,
    mergeAgentRenderEvents,
    codexToAgentEvent,
    geminiToAgentEvent,
    claudeToAgentEvent,
    renderAgentEventHtml,
    renderEventsHtml,
    appendEvent,
    appendInternalDiagnostic,
    classifyInternalDiagnosticLine,
    finalizeOpenEvents,
  };
})();
