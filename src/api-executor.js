import { spawn } from './managed-child-process.js';
import { RUN_ID_GIT_FORMAT, parseRunIds, runTrailerArgs } from './orbit-run-trailer.js';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { validateExecCommand } from './shell-exec-policy.js';
import { canonicalLocalOrigin } from './local-origin.js';
import { resolveOrbitPort } from './orbit-port.js';
import { getProviderKeyAliases } from './provider-key-aliases.js';
import { composeAgentGitEditorEnv } from './agent-git-environment.js';
import {
  OptimizationProxyRequestError,
  PROXY_AMBIGUOUS_COPY,
  PROXY_OUTCOMES,
  executeWithSafeProxyFallback,
  routingMetadata,
} from './optimization-proxy-runtime.js';

const MAX_TOOL_ITERATIONS = 25;
const COMMAND_TIMEOUT_MS = 30_000;
const COMMAND_OUTPUT_LIMIT_BYTES = 200 * 1024;
const PROVIDER_STREAM_IDLE_TIMEOUT_MS = 120_000;

export const PROVIDERS = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    path: '/v1/chat/completions',
    keyAliases: getProviderKeyAliases('deepseek'),
  },
  xai: {
    baseUrl: 'https://api.x.ai',
    path: '/v1/chat/completions',
    keyAliases: getProviderKeyAliases('xai'),
  },
  minimax: {
    baseUrl: 'https://api.minimaxi.com',
    path: '/v1/text/chatcompletion_v2',
    keyAliases: getProviderKeyAliases('minimax'),
  },
  ollama: {
    baseUrl: 'http://localhost:11434',
    path: '/v1/chat/completions',
    keyName: null,
  },
  lmstudio: {
    baseUrl: 'http://localhost:1234',
    path: '/v1/chat/completions',
    keyName: null,
  },
  custom: {
    baseUrl: null,
    path: '/v1/chat/completions',
    keyName: null,
  },
};

function getMcpLocalUrl() {
  return `${canonicalLocalOrigin(resolveOrbitPort())}/mcp-local`;
}

export const API_EXECUTOR_MCP_ALLOWLIST = new Set([
  'orbit_read_file',
  'orbit_write_file',
  'orbit_list_files',
  'orbit_delete_file',
  'orbit_exec_shell',
  'orbit_git_status',
  'orbit_git_log',
  'orbit_git_diff',
  'orbit_git_show',
  'orbit_get_completions',
  'orbit_status',
  'orbit_list_projects',
  'orbit_get_context_file',
  'orbit_list_context',
  'orbit_append_context',
  'orbit_findings_add',
  'orbit_findings_search',
  'orbit_findings_mark',
]);

export function isApiExecutorMcpToolAllowed(name) {
  const toolName = String(name || '').trim();
  return API_EXECUTOR_MCP_ALLOWLIST.has(toolName);
}

const RUN_COMMAND_ALLOWLIST =
  'Runs an allowlisted shell command. Allowed: git [read-only subcommands including grep], grep, rg, node, npm run, npm list, powershell -Command with Get-Content/Select-String/Get-ChildItem/Get-Location/Test-Path/Get-Date/Get-Process/Get-Service/Get-Item/Get-ItemProperty/Get-Command/Get-Module/Get-PSDrive/Get-Host/Get-Variable/Get-History/Get-Alias/Get-Culture/Get-TimeZone/Measure-Command, cat, ls, pwd, echo, where.';

function emptyTokenUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    toolCalls: 0,
    iterations: 0,
  };
}

function makeFacts(overrides = {}) {
  return {
    exitCode: 1,
    headBefore: null,
    headAfter: null,
    commits: [],
    tokenUsage: emptyTokenUsage(),
    agentSummary: null,
    needsInput: false,
    ...overrides,
  };
}

function stripGitOverrideEnv(env = {}) {
  const out = { ...env };
  delete out.GIT_DIR;
  delete out.GIT_WORK_TREE;
  return out;
}

function clipOutput(text) {
  const raw = String(text ?? '');
  const buf = Buffer.from(raw, 'utf8');
  if (buf.length <= COMMAND_OUTPUT_LIMIT_BYTES) return raw;
  return `${buf.subarray(0, COMMAND_OUTPUT_LIMIT_BYTES).toString('utf8')}\n\n[truncated at 200KB]`;
}

function runProcess(file, args, { cwd, env, timeout = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolveProcess) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(file, args, {
      cwd,
      env: env || process.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolveProcess({
        exitCode: null,
        stdout: clipOutput(stdout),
        stderr: clipOutput(`${stderr}${stderr ? '\n' : ''}Command timed out after ${timeout}ms.`),
        timedOut: true,
      });
    }, timeout);

    child.stdout?.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr?.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProcess({ exitCode: null, stdout: clipOutput(stdout), stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProcess({ exitCode: Number.isFinite(code) ? code : null, stdout: clipOutput(stdout), stderr: clipOutput(stderr) });
    });
  });
}

async function runGit(projectRoot, args, timeout = 10_000) {
  return await runProcess('git', args, {
    cwd: projectRoot,
    timeout,
    env: stripGitOverrideEnv(process.env),
  });
}

async function currentHead(projectRoot) {
  const result = await runGit(projectRoot, ['rev-parse', 'HEAD'], 5_000);
  if (result.exitCode !== 0) return null;
  return String(result.stdout || '').trim() || null;
}

async function commitsFromRange(projectRoot, headBefore, headAfter) {
  const commits = [];
  if (!projectRoot || !headBefore || !headAfter || headBefore === headAfter) return commits;
  const revs = await runGit(projectRoot, ['rev-list', '--reverse', `${headBefore}..${headAfter}`], 5_000);
  if (revs.exitCode !== 0) return commits;
  for (const hash of String(revs.stdout || '').trim().split(/\r?\n/).filter(Boolean)) {
    const meta = await runGit(projectRoot, ['show', '-s', `--format=%cI%x1f${RUN_ID_GIT_FORMAT}%x1f%s`, hash], 5_000);
    let message = '';
    let committedAt = null;
    let runIds = [];
    if (meta.exitCode === 0) {
      const [at, runIdField, subject] = String(meta.stdout || '').trim().split('\x1f');
      committedAt = at || null;
      runIds = parseRunIds(runIdField);
      message = subject || '';
    }
    commits.push({ hash, message, committedAt, runIds });
  }
  return commits;
}

function normalizeInsideProject(projectRoot, rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) throw new Error('"path" is required.');
  if (raw.includes('\0')) throw new Error('Path rejected: null bytes are not allowed.');
  const slashRaw = raw.replace(/\\/g, '/');
  if (/^(?:\/\/|\\\\)/.test(raw)) throw new Error('Path rejected: UNC paths are not allowed.');
  if (/(^|\/)\.\.(\/|$)|^\.\.$/.test(slashRaw)) throw new Error('Path rejected: traversal is not allowed.');

  const root = resolve(projectRoot);
  const target = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..\\`) || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('Path rejected: resolved path is outside project root.');
  }
  if (rel.split(/[\\/]/).some(part => part.includes(':'))) {
    throw new Error('Path rejected: alternate data streams are not allowed.');
  }
  return { absolute: target, relative: rel.replace(/\\/g, '/') };
}

async function executeReadFile({ projectRoot, args }) {
  const { absolute } = normalizeInsideProject(projectRoot, args?.path);
  return { content: await readFile(absolute, 'utf8') };
}

async function executeWriteFile({ projectRoot, args, writtenFiles }) {
  const { absolute, relative: rel } = normalizeInsideProject(projectRoot, args?.path);
  if (typeof args?.content !== 'string') throw new Error('"content" must be a string.');
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, args.content, 'utf8');
  writtenFiles.set(absolute, rel);
  return { ok: true, path: rel };
}

async function executeRunCommand({ projectRoot, args }) {
  const command = String(args?.command || '').trim();
  const execSpec = validateExecCommand(command, { cwd: projectRoot });
  if (execSpec.error) throw new Error(execSpec.error);
  if (execSpec.approvalRequired) throw new Error('Command rejected: approval-gated commands are not allowed in API executor.');
  if (execSpec.apolloTestArgs) throw new Error('Command rejected: Apollo test directory expansion is not available in API executor.');
  const result = await runProcess(execSpec.file, execSpec.args, {
    cwd: projectRoot,
    env: composeAgentGitEditorEnv(execSpec.env || process.env),
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    throw new Error(`Command failed${result.exitCode == null ? '' : ` with exit code ${result.exitCode}`}: ${result.stderr || result.stdout || command}`);
  }
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
}

async function executeGitCommit({ projectRoot, args, writtenFiles, launchAttemptId }) {
  const message = String(args?.message || '').trim();
  if (!message) throw new Error('"message" is required.');
  const rels = [...writtenFiles.values()];
  if (rels.length === 0) {
    throw new Error('No write_file-tracked files to stage. Files created via run_command are not staged by git_commit.');
  }
  const add = await runGit(projectRoot, ['add', '--', ...rels], 10_000);
  if (add.exitCode !== 0) throw new Error(`git add failed: ${add.stderr || add.stdout}`);
  const commit = await runGit(projectRoot, ['commit', '-m', message, ...runTrailerArgs(launchAttemptId)], 20_000);
  if (commit.exitCode !== 0) throw new Error(`git commit failed: ${commit.stderr || commit.stdout}`);
  const headAfter = await currentHead(projectRoot);
  return { ok: true, headAfter };
}

const FALLBACK_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Reads a UTF-8 text file inside projectRoot. Paths must stay inside the project and may not contain traversal.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Writes a UTF-8 text file inside projectRoot and tracks it for git_commit. Paths must stay inside the project and may not contain traversal.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: RUN_COMMAND_ALLOWLIST,
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_commit',
      description: 'Stages only files previously written through write_file and creates a git commit. Files created via run_command are not staged.',
      parameters: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
    },
  },
];

function parseToolArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  return JSON.parse(String(raw));
}

export function toOpenAiTool(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.inputSchema || { type: 'object', properties: {} },
    },
  };
}

export async function fetchMcpToolSurface({ projectSlug = null } = {}) {
  try {
    const response = await fetch(getMcpLocalUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(projectSlug ? { 'x-orbit-project': projectSlug } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (json?.error) throw new Error(json.error.message || 'tools/list failed');
    const tools = Array.isArray(json?.result?.tools) ? json.result.tools : [];
    const filtered = tools.filter((tool) => isApiExecutorMcpToolAllowed(tool?.name)).map(toOpenAiTool);
    if (filtered.length === 0) throw new Error('tools/list returned no API executor tools');
    return { mode: 'mcp', tools: filtered };
  } catch (err) {
    console.warn(`[api-executor] /mcp-local unavailable; falling back to built-in tools: ${err?.message || err}`);
    return { mode: 'fallback', tools: FALLBACK_TOOLS };
  }
}

function addUsage(tokenUsage, usage) {
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? usage?.inputTokens ?? 0) || 0;
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? usage?.outputTokens ?? 0) || 0;
  const total = Number(usage?.total_tokens ?? usage?.totalTokens ?? (input + output)) || (input + output);
  tokenUsage.inputTokens += input;
  tokenUsage.outputTokens += output;
  tokenUsage.totalTokens += total;
}

class ApiExecutorStreamError extends Error {
  constructor(message, { partial = false, auth = false, status = null, outcome = null } = {}) {
    super(message);
    this.name = 'ApiExecutorStreamError';
    this.partial = !!partial;
    this.auth = !!auth;
    this.status = status;
    this.outcome = outcome;
  }
}

function safeEmitChunk(onChunk, chunk) {
  if (typeof onChunk !== 'function') return;
  setImmediate(() => {
    try { onChunk(chunk); } catch (err) {
      console.warn(`[api-executor] onChunk callback failed: ${err?.message || err}`);
    }
  });
}

function summarizeToolArgs(argsText) {
  const raw = String(argsText || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
}

function normalizeToolCalls(toolCallBuffers) {
  return [...toolCallBuffers.values()].map((entry, index) => ({
    id: entry.id || `call_${index + 1}`,
    type: entry.type || 'function',
    function: {
      name: entry.function?.name || entry.name || 'unknown',
      arguments: entry.function?.arguments || '',
    },
  }));
}

function applyToolCallDelta(toolCallBuffers, deltaToolCall, fallbackIndex = 0) {
  const index = Number.isFinite(Number(deltaToolCall?.index)) ? Number(deltaToolCall.index) : fallbackIndex;
  let entry = toolCallBuffers.get(index);
  if (!entry) {
    entry = { id: '', type: 'function', function: { name: '', arguments: '' }, _emitted: false };
    toolCallBuffers.set(index, entry);
  }
  if (deltaToolCall?.id) entry.id = deltaToolCall.id;
  if (deltaToolCall?.type) entry.type = deltaToolCall.type;
  if (deltaToolCall?.function?.name) entry.function.name += deltaToolCall.function.name;
  if (deltaToolCall?.function?.arguments) entry.function.arguments += deltaToolCall.function.arguments;
}

function emitCompletedToolCalls(toolCallBuffers, onChunk) {
  for (const entry of toolCallBuffers.values()) {
    if (entry._emitted) continue;
    entry._emitted = true;
    safeEmitChunk(onChunk, {
      type: 'tool_call',
      content: JSON.stringify({
        phase: 'start',
        toolName: entry.function?.name || 'unknown',
        argsSummary: summarizeToolArgs(entry.function?.arguments || ''),
      }),
    });
  }
}

function providerUrl(baseUrl, fullPath) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const path = String(fullPath || '').startsWith('/') ? String(fullPath) : `/${fullPath || ''}`;
  if (/\/v1$/i.test(base) && /^\/v1(?:\/|$)/i.test(path)) {
    return `${base}${path.slice(3) || ''}`;
  }
  return `${base}${path}`;
}

export function providerFetchFailureMessage(error) {
  const cause = error?.cause;
  const detail = [error?.message, cause?.message, cause?.code].filter(Boolean).join(' — ');
  if (/certificate|self.signed|unable.to.verify|cert_|tls/i.test(detail)) {
    return `TLS certificate validation failed for the configured provider endpoint: ${cause?.message || error?.message || 'certificate error'}`;
  }
  return `Provider stream failed: ${detail || String(error || 'request failed')}`;
}

async function callProvider({ baseUrl, fullPath, apiKey, model, effort, messages, tools, onChunk }) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey != null && String(apiKey).trim()) headers.Authorization = `Bearer ${String(apiKey).trim()}`;
  let response;
  const controller = new AbortController();
  let timeoutReason = null;
  let idleTimer = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timeoutReason = `Provider stream timed out after ${PROVIDER_STREAM_IDLE_TIMEOUT_MS}ms without data.`;
      try { controller.abort(); } catch { /* ignore */ }
    }, PROVIDER_STREAM_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  try {
    resetIdleTimer();
    const requestPayload = {
      model,
      messages,
      tools,
      tool_choice: 'auto',
      stream: true,
    };
    if (effort && effort !== 'default') {
      if (baseUrl?.includes('deepseek.com') || fullPath?.includes('deepseek')) {
        if (effort === 'none') {
          requestPayload.thinking = { type: 'disabled' };
        } else {
          requestPayload.thinking = { type: 'enabled' };
          requestPayload.reasoning_effort = effort;
        }
      } else {
        requestPayload.reasoning_effort = effort;
      }
    }
    response = await fetch(providerUrl(baseUrl, fullPath), {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(requestPayload),
    });
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer);
    throw new ApiExecutorStreamError(
      timeoutReason ? PROXY_AMBIGUOUS_COPY : providerFetchFailureMessage(err),
      { outcome: PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN }
    );
  }

  if (!response.body) {
    if (idleTimer) clearTimeout(idleTimer);
    const text = await response.text().catch(() => '');
    throw new Error(text || 'Provider returned no stream body.');
  }

  if (!response.ok) {
    if (idleTimer) clearTimeout(idleTimer);
    const text = await response.text().catch(() => '');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* handled below */ }
    const message = json?.error?.message || text || `HTTP ${response.status}`;
    const auth = response.status === 401 || response.status === 403 || /auth|api key|unauthorized/i.test(message);
    throw new ApiExecutorStreamError(auth ? 'Auth error — check API key' : `Provider request failed: ${message}`, {
      auth,
      status: response.status,
      outcome: response.status === 502 || response.status === 504
        ? PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN
        : PROXY_OUTCOMES.RETURNED_ERROR,
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let content = '';
  let finishReason = null;
  let usage = null;
  let sawPayload = false;
  const toolCallBuffers = new Map();

  const handleDataPayload = (payload) => {
    const trimmed = String(payload || '').trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let json = null;
    try {
      json = JSON.parse(trimmed);
    } catch (err) {
      console.warn(`[api-executor] warning: skipped malformed stream chunk: ${err?.message || err}`);
      return;
    }
    sawPayload = true;
    if (json.usage) usage = json.usage;
    if (json.error) {
      const message = json.error.message || JSON.stringify(json.error);
      const auth = /auth|api key|unauthorized|forbidden/i.test(message);
      throw new ApiExecutorStreamError(auth ? 'Auth error — check API key' : `Provider stream error: ${message}`, { partial: sawPayload || !!content || toolCallBuffers.size > 0, auth });
    }
    const choice = Array.isArray(json.choices) ? json.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    const textDelta = typeof delta.content === 'string'
      ? delta.content
      : Array.isArray(delta.content)
        ? delta.content.map(part => part?.text || '').join('')
        : '';
    if (textDelta) {
      content += textDelta;
      safeEmitChunk(onChunk, { type: 'text', content: textDelta });
    }
    const deltaToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    deltaToolCalls.forEach((toolCall, index) => applyToolCallDelta(toolCallBuffers, toolCall, index));
    if (finishReason === 'tool_calls' || (finishReason && toolCallBuffers.size > 0)) {
      emitCompletedToolCalls(toolCallBuffers, onChunk);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdleTimer();
      sseBuffer += decoder.decode(value, { stream: true });
      const frames = sseBuffer.split(/\r?\n\r?\n/);
      sseBuffer = frames.pop() || '';
      for (const frame of frames) {
        const dataLines = frame
          .split(/\r?\n/)
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart());
        if (!dataLines.length) continue;
        handleDataPayload(dataLines.join('\n'));
      }
    }
    const tail = `${sseBuffer}${decoder.decode()}`;
    if (tail.trim()) {
      for (const line of tail.split(/\r?\n/)) {
        if (line.startsWith('data:')) handleDataPayload(line.slice(5).trimStart());
      }
    }
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer);
    if (err instanceof ApiExecutorStreamError || err?.name === 'ApiExecutorStreamError') throw err;
    const message = /auth|api key|unauthorized/i.test(String(err?.message || ''))
      ? 'Auth error — check API key'
      : (timeoutReason || `Provider stream interrupted: ${err?.message || err}`);
    throw new ApiExecutorStreamError(message, {
      partial: sawPayload || !!content || toolCallBuffers.size > 0,
      auth: /auth|api key|unauthorized/i.test(message),
      outcome: PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN,
    });
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }

  if (toolCallBuffers.size > 0) emitCompletedToolCalls(toolCallBuffers, onChunk);
  const toolCalls = normalizeToolCalls(toolCallBuffers);
  if (!finishReason) finishReason = toolCalls.length ? 'tool_calls' : 'stop';
  const json = {
    choices: [{
      finish_reason: finishReason,
      message: {
        role: 'assistant',
        content,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
    }],
    usage: usage || {},
  };
  if (!json || !Array.isArray(json.choices) || !json.choices[0]?.message) {
    throw new Error('Provider returned malformed chat completion response.');
  }
  return json;
}

async function executeFallbackTool({ name, args, projectRoot, writtenFiles, launchAttemptId }) {
  if (name === 'read_file') return await executeReadFile({ projectRoot, args });
  if (name === 'write_file') return await executeWriteFile({ projectRoot, args, writtenFiles });
  if (name === 'run_command') return await executeRunCommand({ projectRoot, args });
  if (name === 'git_commit') return await executeGitCommit({ projectRoot, args, writtenFiles, launchAttemptId });
  throw new Error(`Unknown tool: ${name}`);
}

async function executeMcpLocalTool({ name, args, projectSlug, requestId }) {
  if (!isApiExecutorMcpToolAllowed(name)) {
    console.warn(`[api-executor] blocked MCP tool attempt: ${name || 'unknown'}`);
    return { error: 'Tool not available in API executor context' };
  }
  const response = await fetch(getMcpLocalUrl(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(projectSlug ? { 'x-orbit-project': projectSlug } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method: 'tools/call',
      params: { name, arguments: args || {} },
    }),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok) return { error: `MCP tool request failed with HTTP ${response.status}` };
  if (json?.error) return { error: json.error.message || 'MCP tool call failed', data: json.error.data };
  return json?.result ?? {};
}

async function executeTool({ mode, name, args, projectRoot, projectSlug, writtenFiles, requestId, launchAttemptId }) {
  // Always execute file/git tools directly via Node.js — MCP tunnel blocks localhost for remote connections.
  if (name === 'read_file' || name === 'write_file' || name === 'run_command' || name === 'git_commit') {
    return await executeFallbackTool({ name, args, projectRoot, writtenFiles, launchAttemptId });
  }
  if (mode === 'mcp') return await executeMcpLocalTool({ name, args, projectSlug, requestId });
  return await executeFallbackTool({ name, args, projectRoot, writtenFiles, launchAttemptId });
}

export async function runApiExecutor({
  baseUrl,
  directBaseUrl,
  routing,
  fullPath,
  model,
  apiKey,
  prompt,
  projectRoot,
  projectSlug,
  queueRowId,
  launchAttemptId,
  complexity,
  effort,
  onChunk,
  onRoutingDiagnostic,
  providerRequest = callProvider,
  proxyPreflight,
  toolSurfaceOverride = null,
} = {}) {
  const root = resolve(projectRoot || process.cwd());
  const tokenUsage = emptyTokenUsage();
  const effectiveTokenCap = {
    low: 600_000,
    medium: 900_000,
    high: 1_000_000,
  }[complexity] || 600_000;
  const writtenFiles = new Map();
  let headBefore = null;
  let headAfter = null;
  let commits = [];
  let aiRouting = routingMetadata(routing?.source);
  let proxyOutcome = null;
  const facts = (overrides = {}) => makeFacts({ aiRouting, proxyOutcome, ...overrides });
  const recordRoutingDiagnostic = (diagnostic) => {
    aiRouting = { route: diagnostic.route, fallbackUsed: diagnostic.fallbackUsed };
    proxyOutcome = diagnostic.outcome || null;
    try { onRoutingDiagnostic?.(diagnostic); } catch { /* diagnostics must not break execution */ }
  };

  try {
    headBefore = await currentHead(root);
    headAfter = headBefore;

    if (apiKey === undefined) {
      apiKey = null;
    }
    if (apiKey !== null && !String(apiKey).trim()) {
      return facts({
        exitCode: 1,
        headBefore,
        headAfter,
        commits,
        tokenUsage,
        agentSummary: 'API executor failed: missing provider API key.',
      });
    }
    if (!baseUrl || !String(baseUrl).trim()) {
      return facts({
        exitCode: 1,
        headBefore,
        headAfter,
        commits,
        tokenUsage,
        agentSummary: 'API executor failed: missing provider base URL.',
      });
    }
    if (!model || !String(model).trim()) {
      return facts({
        exitCode: 1,
        headBefore,
        headAfter,
        commits,
        tokenUsage,
        agentSummary: 'API executor failed: missing model.',
      });
    }
    if (!existsSync(root)) {
      return facts({
        exitCode: 1,
        headBefore,
        headAfter,
        commits,
        tokenUsage,
        agentSummary: 'API executor failed: project root does not exist.',
      });
    }

    const toolSurface = toolSurfaceOverride || await fetchMcpToolSurface({ projectSlug });
    let noToolCallIterations = 0;
    let mcpRequestId = 2;

    const messages = [
      {
        role: 'system',
        content: [
          'You are running inside Orbit API executor.',
          toolSurface.mode === 'mcp'
            ? 'Use Orbit MCP tools to read and edit files. Commit changes with Orbit git tools when changes should ship.'
            : 'Use tools to read and edit files. Use git_commit after write_file changes that should ship.',
          'Do not ask for user input. If blocked, provide a final concise failure summary.',
        ].join('\n'),
      },
      { role: 'user', content: String(prompt || '') },
    ];

    for (let iteration = 1; iteration <= MAX_TOOL_ITERATIONS; iteration++) {
      tokenUsage.iterations = iteration;
      const json = await executeWithSafeProxyFallback({
        routing: routing || { baseUrl, source: 'provider_default' },
        directBaseUrl: directBaseUrl || baseUrl,
        preflight: proxyPreflight,
        onDiagnostic: recordRoutingDiagnostic,
        request: (requestBaseUrl) => providerRequest({
          baseUrl: requestBaseUrl,
          fullPath,
          apiKey,
          model: String(model).trim(),
          effort,
          messages,
          tools: toolSurface.tools,
          onChunk,
        }),
      });
      addUsage(tokenUsage, json.usage || {});
      if (tokenUsage.totalTokens > effectiveTokenCap) {
        return facts({
          exitCode: 1,
          headBefore,
          headAfter: await currentHead(root),
          commits: await commitsFromRange(root, headBefore, await currentHead(root)),
          tokenUsage,
          agentSummary: `API executor failed: cumulative token cap exceeded (${tokenUsage.totalTokens}/${effectiveTokenCap}).`,
        });
      }

      const choice = json.choices[0];
      const message = choice.message || {};
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      messages.push({
        role: 'assistant',
        content: message.content || '',
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length > 0) {
        noToolCallIterations = 0;
        tokenUsage.toolCalls += toolCalls.length;
        for (const toolCall of toolCalls) {
          const name = toolCall?.function?.name;
          let args = {};
          let result;
          try {
            if (toolSurface.mode !== 'mcp' || isApiExecutorMcpToolAllowed(name)) {
              args = parseToolArgs(toolCall?.function?.arguments);
            }
            result = await executeTool({
              launchAttemptId,
              mode: toolSurface.mode,
              name,
              args,
              projectRoot: root,
              projectSlug,
              writtenFiles,
              requestId: mcpRequestId++,
            });
            headAfter = await currentHead(root);
            commits = await commitsFromRange(root, headBefore, headAfter);
          } catch (toolErr) {
            headAfter = await currentHead(root);
            commits = await commitsFromRange(root, headBefore, headAfter);
            return facts({
              exitCode: 1,
              headBefore,
              headAfter,
              commits,
              tokenUsage,
              agentSummary: `API executor tool '${name || 'unknown'}' failed: ${toolErr?.message || toolErr}`,
            });
          }
            messages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: JSON.stringify(result),
            });
            safeEmitChunk(onChunk, {
              type: 'tool_call',
              content: JSON.stringify({
                phase: 'result',
                toolName: name || 'unknown',
                result: typeof result === 'string' ? result : JSON.stringify(result),
              }),
            });
        }
        continue;
      }

      noToolCallIterations += 1;
      if (noToolCallIterations >= 3) {
        console.warn('[api-executor] Model may not support tool-calling — check model capabilities');
      }

      if (choice.finish_reason === 'stop') {
        headAfter = await currentHead(root);
        commits = await commitsFromRange(root, headBefore, headAfter);
        return facts({
          exitCode: 0,
          headBefore,
          headAfter,
          commits,
          tokenUsage,
          agentSummary: message.content || `API executor completed for queue row ${queueRowId ?? 'unknown'}.`,
        });
      }

      return facts({
        exitCode: 1,
        headBefore,
        headAfter: await currentHead(root),
        commits: await commitsFromRange(root, headBefore, await currentHead(root)),
        tokenUsage,
        agentSummary: `API executor failed: non-terminal finish_reason '${choice.finish_reason || 'unknown'}'.`,
      });
    }

    headAfter = await currentHead(root);
    commits = await commitsFromRange(root, headBefore, headAfter);
    return facts({
      exitCode: 1,
      headBefore,
      headAfter,
      commits,
      tokenUsage,
      agentSummary: 'API executor failed: max iterations reached.',
    });
  } catch (err) {
    headAfter = await currentHead(root);
    commits = await commitsFromRange(root, headBefore, headAfter);
    const isStreamErr = err instanceof ApiExecutorStreamError || err?.name === 'ApiExecutorStreamError';
    safeEmitChunk(onChunk, {
      type: 'status',
      content: `\x1b[31m\n[${String(model || 'model')} — failed: ${err?.message || err}]\n\x1b[0m`,
    });
    return facts({
      exitCode: isStreamErr && err.partial ? 2 : 1,
      headBefore,
      headAfter,
      commits,
      tokenUsage,
      agentSummary: `API executor failed: ${err instanceof OptimizationProxyRequestError && err.outcome === PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN ? PROXY_AMBIGUOUS_COPY : (err?.message || err)}`,
      partial: isStreamErr && err.partial,
    });
  }
}
