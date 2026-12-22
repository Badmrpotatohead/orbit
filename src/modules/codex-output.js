// codex-output.js - Codex JSON event parser and renderer for the CLI panel.
// Loaded as a plain <script> - exports globals used by dashboard.html.

const _CODEX_JSON_BUFFER_MAX = 64 * 1024;

function _codexStrip(text) {
  return String(text ?? '')
    .replace(/\x1B\][\s\S]*?(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B[PX^_][\s\S]*?\x1B\\/g, '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B[@-Z\\-_]/g, '')
    .replace(/\r/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function _codexEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function _codexText(value) {
  if (Array.isArray(value)) return value.filter(Boolean).join('\n');
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function _codexItem(evt) {
  return evt?.item || evt?.delta?.item || {};
}

function _codexItemType(evt) {
  const item = _codexItem(evt);
  return item.type || evt?.item_type || evt?.itemType || '';
}

function _codexEventText(evt) {
  const item = _codexItem(evt);
  return _codexText(
    evt?.text ?? evt?.message ?? evt?.content ?? evt?.delta ??
    item.text ?? item.message ?? item.content ?? item.summary
  );
}

function _codexCommandText(evt) {
  const item = _codexItem(evt);
  const command = item.command ?? evt?.command ?? item.cmd ?? evt?.cmd ?? item.arguments?.cmd ?? item.arguments?.command ?? '';
  return Array.isArray(command) ? command.join(' ') : String(command || '');
}

function _codexCommandOutput(evt) {
  const item = _codexItem(evt);
  return _codexText(item.aggregated_output ?? evt?.aggregated_output ?? item.output ?? evt?.output ?? item.stdout ?? evt?.stdout ?? '');
}

function _codexDuration(evt) {
  const item = _codexItem(evt);
  const ms = item.duration_ms ?? evt?.duration_ms ?? item.durationMs ?? evt?.durationMs;
  return Number.isFinite(Number(ms)) ? ` in ${Number(ms)}ms` : '';
}

function _codexStatus(evt, fallback = 'completed') {
  const item = _codexItem(evt);
  return String(item.status ?? evt?.status ?? fallback).toLowerCase();
}

function _codexCommandStatus(evt) {
  const item = _codexItem(evt);
  const raw = _codexStatus(evt, 'completed');
  const exitCode = item.exit_code ?? evt?.exit_code ?? item.exitCode ?? evt?.exitCode;
  const failed = item.is_error === true || evt?.is_error === true || raw === 'failed' || raw === 'error' || (exitCode != null && Number(exitCode) !== 0);
  if (raw === 'declined') return { text: `declined${_codexDuration(evt)}:`, tone: 'warn', exitCode };
  if (raw === 'in_progress' || raw === 'in-progress' || raw === 'running') return { text: `in progress${_codexDuration(evt)}:`, tone: 'dim', exitCode };
  if (failed) return { text: `exited ${exitCode ?? 1}${_codexDuration(evt)}:`, tone: 'error', exitCode };
  return { text: `succeeded${_codexDuration(evt)}:`, tone: 'success', exitCode: exitCode ?? 0 };
}

function _codexToolName(evt) {
  const item = _codexItem(evt);
  const server = item.server || evt?.server || item.server_name || evt?.server_name || '?';
  const tool = item.tool || evt?.tool || item.name || evt?.name || '?';
  return `${server}/${tool}`;
}

function _codexMcpStatus(evt) {
  const item = _codexItem(evt);
  const raw = _codexStatus(evt, 'completed');
  if (raw === 'failed' || raw === 'error') return { text: 'failed', tone: 'error' };
  if (raw === 'in_progress' || raw === 'in-progress' || raw === 'running') return { text: 'in_progress', tone: 'dim' };
  return { text: raw || 'completed', tone: 'success' };
}

function _codexPatchPaths(evt) {
  const item = _codexItem(evt);
  const changes = item.changes || evt?.changes || item.files || item.paths || [];
  if (!Array.isArray(changes)) return [];
  return changes.map((change) => {
    if (typeof change === 'string') return change;
    return change?.path || change?.file || change?.target || change?.source || '';
  }).filter(Boolean);
}

function _codexReasoningText(evt) {
  const item = _codexItem(evt);
  return _codexText(item.summary ?? evt?.summary ?? item.content ?? evt?.content ?? evt?.text ?? '');
}

function _codexUsageText(usage) {
  if (!usage) return '';
  const total = usage.total || usage;
  const input = total.input_tokens ?? usage.input_tokens;
  const output = total.output_tokens ?? usage.output_tokens;
  const cached = total.cached_input_tokens ?? usage.cached_input_tokens;
  const parts = [];
  if (input != null) parts.push(`${Number(input).toLocaleString()} input`);
  if (output != null) parts.push(`${Number(output).toLocaleString()} output`);
  if (cached != null) parts.push(`${Number(cached).toLocaleString()} cached`);
  return parts.length ? `tokens used ${parts.join(' / ')}` : '';
}

function _codexTodos(evt) {
  const item = _codexItem(evt);
  const todos = evt?.todos || evt?.items || item.todos || item.items || item.entries || [];
  if (!Array.isArray(todos) || todos.length === 0) return '';
  return todos.map((todo) => {
    const text = todo?.text || todo?.content || todo?.step || String(todo || '');
    const status = String(todo?.status || '').toLowerCase();
    const mark = status === 'completed' ? '[x]' : status === 'in_progress' ? '[>]' : '[ ]';
    return `${mark} ${text}`;
  }).join('\n');
}

function _findCompleteJsonObjectEnd(text) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') depth--;
    if (depth < 0) return -2;
    if (depth === 0 && c === '}') return i;
  }
  return -1;
}

function _codexExtractEvents(rawText, state = {}) {
  if (typeof state.buffer !== 'string') state.buffer = '';
  const events = [];
  state.buffer += _codexStrip(rawText);
  if (state.buffer.length > _CODEX_JSON_BUFFER_MAX) state.buffer = '';

  while (state.buffer) {
    const start = state.buffer.indexOf('{');
    if (start === -1) {
      const lastLf = state.buffer.lastIndexOf('\n');
      if (lastLf !== -1) state.buffer = state.buffer.slice(lastLf + 1);
      break;
    }
    if (start > 0) state.buffer = state.buffer.slice(start);
    const end = _findCompleteJsonObjectEnd(state.buffer);
    if (end === -1) break;
    if (end === -2) { state.buffer = ''; break; }
    const candidate = state.buffer.slice(0, end + 1);
    state.buffer = state.buffer.slice(end + 1);
    try { events.push(JSON.parse(candidate)); } catch { /* malformed non-Codex text */ }
  }

  return events;
}

// Convert a parsed Codex event to a render object. Unknown/noisy lifecycle
// events intentionally return null, matching native CLI silence.
function _codexEventToRenderObj(evt) {
  if (!evt || !evt.type) return null;
  const itemType = _codexItemType(evt);
  const item = _codexItem(evt);

  if (evt.type === 'codex-diagnostic') {
    const text = String(evt.message || `Diagnostic: ${evt.reason || 'unknown'}`);
    return { type: 'diagnostic', level: String(evt.level || 'warning'), text };
  }

  if (evt.type === 'thread.started') {
    const id = evt.thread_id || evt.session_id || item.thread_id;
    return { type: 'meta', text: id ? `codex session ${String(id).slice(0, 8)}` : 'codex session started' };
  }

  if (evt.type === 'turn.started') return null;

  if (evt.type === 'turn.completed') {
    const usage = _codexUsageText(evt.usage || evt.token_usage || evt.turn?.usage);
    return usage ? { type: 'meta', text: usage } : { type: 'meta', text: 'turn completed' };
  }

  if (evt.type === 'turn.failed') {
    return { type: 'error', message: evt.error?.message || evt.error || 'turn failed' };
  }

  if (evt.type === 'error') {
    return { type: 'error', message: evt.message || evt.error || 'unknown error' };
  }

  if (evt.type === 'reasoning' || evt.type === 'reasoning.delta' || itemType === 'reasoning') {
    const text = _codexReasoningText(evt);
    return text.trim() ? { type: 'reasoning', text } : null;
  }

  if (evt.type === 'todo_list' || itemType === 'todo_list') {
    const text = _codexTodos(evt);
    return { type: 'todo', text: text || 'todo list updated' };
  }

  if (evt.type === 'item.updated') {
    if (itemType === 'todo_list') return _codexEventToRenderObj({ ...evt, type: 'todo_list' });
    if (itemType === 'reasoning') return _codexEventToRenderObj({ ...evt, type: 'reasoning' });
    return itemType ? { type: 'meta', text: `${itemType} updated` } : null;
  }

  if (evt.type === 'item.started') {
    if (itemType === 'command_execution') {
      return { type: 'command-start', command: _codexCommandText(evt) || 'command', cwd: item.cwd || evt.cwd || '' };
    }
    if (itemType === 'mcp_tool_call') {
      return { type: 'mcp', name: _codexToolName(evt), status: 'started', tone: 'dim' };
    }
    if (itemType === 'web_search') {
      return { type: 'section', label: 'web search:', text: item.query || evt.query || '' };
    }
    if (itemType === 'file_change') {
      return { type: 'section', label: 'apply patch', text: '' };
    }
    return null;
  }

  if (evt.type === 'item.completed') {
    if (itemType === 'agent_message') {
      const text = _codexEventText(evt);
      return text ? { type: 'message', text } : null;
    }
    if (itemType === 'reasoning') {
      const text = _codexReasoningText(evt);
      return text.trim() ? { type: 'reasoning', text } : null;
    }
    if (itemType === 'command_execution') {
      const status = _codexCommandStatus(evt);
      return {
        type: 'command',
        command: _codexCommandText(evt),
        cwd: item.cwd || evt.cwd || '',
        output: _codexCommandOutput(evt),
        status: status.text,
        tone: status.tone,
        failed: status.tone === 'error',
      };
    }
    if (itemType === 'mcp_tool_call') {
      const status = _codexMcpStatus(evt);
      return {
        type: 'mcp',
        name: _codexToolName(evt),
        status: `(${status.text})`,
        tone: status.tone,
        error: item.error?.message || item.error || evt.error?.message || evt.error || '',
      };
    }
    if (itemType === 'file_change') {
      return { type: 'patch', status: _codexStatus(evt, 'completed'), paths: _codexPatchPaths(evt) };
    }
    if (itemType === 'web_search') {
      return { type: 'section', label: 'web search:', text: item.query || evt.query || '' };
    }
  }

  if (evt.type === 'agent_message' || evt.type === 'agent.message') {
    const text = _codexEventText(evt);
    return text ? { type: 'message', text } : null;
  }

  if (evt.type === 'turn.diff.updated' || evt.type === 'turn_diff.updated') {
    return evt.diff ? { type: 'diff', text: evt.diff } : null;
  }

  return null;
}

function parseCodexOutput(rawText) {
  return _codexExtractEvents(rawText, {}).map(_codexEventToRenderObj).filter(Boolean);
}

function _codexToneColor(tone) {
  if (tone === 'success') return '#6ec87a';
  if (tone === 'error') return '#e87272';
  if (tone === 'warn') return '#d5a44a';
  if (tone === 'cyan') return '#6aada0';
  return 'rgba(168,144,112,0.62)';
}

function renderCodexEventPrettyHtml(ro) {
  if (!ro) return '';
  const mono = "font-family:'Cascadia Code','Fira Code',monospace";

  if (ro.type === 'command-start') {
    const cwd = ro.cwd ? `<div style="font-size:10px;color:rgba(168,144,112,0.45);margin-top:2px">in ${_codexEsc(ro.cwd)}</div>` : '';
    return `<div style="margin:4px 0;padding:5px 0 5px 10px;border-left:3px solid rgba(139,92,246,0.45);${mono}">
      <div style="font-size:11px;color:#b891d6;font-style:italic">exec</div>
      <div style="font-size:12px;color:#dbc2b0;font-weight:700">${_codexEsc(ro.command)}</div>${cwd}
    </div>`;
  }

  if (ro.type === 'command') {
    const statusColor = _codexToneColor(ro.tone);
    const cwd = ro.cwd ? `<div style="font-size:10px;color:rgba(168,144,112,0.45);margin-top:2px">in ${_codexEsc(ro.cwd)}</div>` : '';
    const outputHtml = ro.output
      ? `<pre style="margin:5px 0 0;padding:5px 7px;font-size:11px;color:var(--theme-longtail-f52c481a15);white-space:pre-wrap;word-break:break-word;max-height:220px;overflow-y:auto;background:rgba(0,0,0,0.14);border-radius:4px">${_codexEsc(ro.output.slice(0, 4000))}</pre>`
      : '';
    return `<div style="margin:4px 0;padding:5px 0 5px 10px;border-left:3px solid ${ro.failed ? 'rgba(232,114,114,0.5)' : 'rgba(255,255,255,0.08)'};${mono}">
      <div style="font-size:11px;color:#b891d6;font-style:italic">exec</div>
      ${ro.command ? `<div style="font-size:12px;color:#dbc2b0;font-weight:700">${_codexEsc(ro.command)}</div>` : ''}
      ${cwd}
      <div style="font-size:11px;color:${statusColor};margin-top:3px">${_codexEsc(ro.status)}</div>
      ${outputHtml}
    </div>`;
  }

  if (ro.type === 'message') {
    return `<div style="margin:5px 0;padding:6px 10px 6px 12px;border-left:3px solid rgba(139,92,246,0.45);font-size:13px;color:#dbc2b0;white-space:pre-wrap;line-height:1.5;word-break:break-word"><div style="${mono};font-size:11px;color:#b891d6;font-style:italic;margin-bottom:3px">codex</div>${_codexEsc(ro.text)}</div>`;
  }

  if (ro.type === 'reasoning') {
    return `<div style="margin:3px 0;padding:3px 10px;font-size:12px;color:rgba(168,144,112,0.58);font-style:italic;white-space:pre-wrap;line-height:1.45">${_codexEsc(ro.text)}</div>`;
  }

  if (ro.type === 'mcp') {
    const err = ro.error ? `<div style="color:#e87272;margin-top:3px;white-space:pre-wrap">${_codexEsc(ro.error)}</div>` : '';
    return `<div style="margin:3px 0;padding:3px 10px;${mono};font-size:12px;color:#a89070"><span style="font-weight:700;color:#dbc2b0">mcp:</span> <span style="color:#6aada0">${_codexEsc(ro.name)}</span> <span style="color:${_codexToneColor(ro.tone)}">${_codexEsc(ro.status)}</span>${err}</div>`;
  }

  if (ro.type === 'patch') {
    const paths = (ro.paths || []).map(p => `<div style="color:rgba(168,144,112,0.55)">${_codexEsc(p)}</div>`).join('');
    return `<div style="margin:3px 0;padding:3px 10px;${mono};font-size:12px;color:#dbc2b0"><span style="font-weight:700">patch:</span> ${_codexEsc(ro.status)}${paths ? `<div style="margin-top:3px">${paths}</div>` : ''}</div>`;
  }

  if (ro.type === 'todo') {
    return `<pre style="margin:3px 0;padding:5px 10px;${mono};font-size:11px;color:var(--theme-longtail-f52c481a15);white-space:pre-wrap;background:rgba(255,255,255,0.025);border-radius:4px">${_codexEsc(ro.text)}</pre>`;
  }

  if (ro.type === 'section') {
    const text = ro.text ? ` ${_codexEsc(ro.text)}` : '';
    return `<div style="margin:3px 0;padding:3px 10px;${mono};font-size:12px;color:#dbc2b0"><span style="font-weight:700">${_codexEsc(ro.label)}</span>${text}</div>`;
  }

  if (ro.type === 'diff') {
    return `<pre style="margin:4px 0;padding:6px 8px;${mono};font-size:11px;color:var(--theme-longtail-f52c481a15);white-space:pre-wrap;background:rgba(0,0,0,0.12);border-radius:4px">${_codexEsc(ro.text.slice(0, 4000))}</pre>`;
  }

  if (ro.type === 'error') {
    return `<div style="margin:4px 0;padding:6px 10px;background:rgba(232,114,114,0.08);border-left:3px solid rgba(232,114,114,0.5);font-size:12px;color:#e87272">ERROR: ${_codexEsc(ro.message)}</div>`;
  }

  if (ro.type === 'meta') {
    return `<div style="margin:1px 0;padding:1px 10px;font-size:10px;color:rgba(168,144,112,0.42)">${_codexEsc(ro.text)}</div>`;
  }

  if (ro.type === 'diagnostic') {
    return `<div style="margin:3px 0;padding:3px 10px;font-size:11px;color:rgba(213,164,74,0.7);font-style:italic">⚠ ${_codexEsc(ro.text)}</div>`;
  }

  return '';
}

function renderCodexEventAnsi(ro) {
  if (!ro) return '';
  const dim = '\x1b[2m';
  const reset = '\x1b[0m';
  const bold = '\x1b[1m';
  const green = '\x1b[32m';
  const red = '\x1b[31m';
  const yellow = '\x1b[33m';
  const cyan = '\x1b[36m';
  const magenta = '\x1b[35m';
  const tone = ro.tone === 'success' ? green : ro.tone === 'error' ? red : ro.tone === 'warn' ? yellow : dim;
  const crlf = (s) => String(s ?? '').replace(/\n/g, '\r\n');

  if (ro.type === 'command-start') {
    return `\r\n${magenta}exec${reset}\r\n${bold}${crlf(ro.command)}${reset}${ro.cwd ? `\r\n${dim}in ${crlf(ro.cwd)}${reset}` : ''}`;
  }
  if (ro.type === 'command') {
    return `\r\n${magenta}exec${reset}${ro.command ? `\r\n${bold}${crlf(ro.command)}${reset}` : ''}${ro.cwd ? `\r\n${dim}in ${crlf(ro.cwd)}${reset}` : ''}\r\n${tone}${crlf(ro.status)}${reset}${ro.output ? `\r\n${crlf(ro.output)}` : ''}`;
  }
  if (ro.type === 'message') return `\r\n${magenta}codex${reset}\r\n${crlf(ro.text)}`;
  if (ro.type === 'reasoning') return `\r\n${dim}${crlf(ro.text)}${reset}`;
  if (ro.type === 'mcp') return `\r\n${bold}mcp:${reset} ${cyan}${crlf(ro.name)}${reset} ${tone}${crlf(ro.status)}${reset}${ro.error ? `\r\n${red}${crlf(ro.error)}${reset}` : ''}`;
  if (ro.type === 'patch') return `\r\n${bold}patch:${reset} ${crlf(ro.status)}${ro.paths?.length ? `\r\n${dim}${crlf(ro.paths.join('\n'))}${reset}` : ''}`;
  if (ro.type === 'todo') return `\r\n${dim}${crlf(ro.text)}${reset}`;
  if (ro.type === 'section') return `\r\n${bold}${crlf(ro.label)}${reset}${ro.text ? ` ${crlf(ro.text)}` : ''}`;
  if (ro.type === 'diff') return `\r\n${crlf(ro.text)}`;
  if (ro.type === 'error') return `\r\n${red}ERROR: ${crlf(ro.message)}${reset}`;
  if (ro.type === 'meta') return `\r\n${dim}${crlf(ro.text)}${reset}`;
  if (ro.type === 'diagnostic') return `\r\n${dim}${yellow}⚠ ${crlf(ro.text)}${reset}`;
  return '';
}
