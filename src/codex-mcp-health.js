import { loadConfig, saveConfig } from './config.js';
import { buildProjectTokenScope, validateHashedToken, mintStoredToken } from './auth-token-store.js';
import { ensureStallIncidentSchema, recordImmediateAutonomyAlarm, clearImmediateAutonomyAlarm } from './autonomy-stall-detector.js';
import { inspectMcpTokenForWrite } from './mcp-token-validation.js';
import { spawn } from './managed-child-process.js';
import { createInterface } from 'node:readline';
import { timeBootstrapPart } from './bootstrap-timings.js';

export async function ensureCodexRemoteToken({ config, persist, projectSlug, nodeName, existingEntry, readonly = false, timings = null }) {
  const store = config || await timeBootstrapPart(timings, 'loadConfig', loadConfig);
  const scope = buildProjectTokenScope(projectSlug, { readonly });
  const token = String(existingEntry?.http_headers?.Authorization || existingEntry?.headers?.Authorization || '').replace(/^Bearer /, '');
  const previous = await timeBootstrapPart(timings, 'loadConfigAndValidateHashedToken', () => validateHashedToken(store, token));
  const label = `Codex MCP (${nodeName})`;
  if (previous.ok && previous.entry.scope === scope && previous.entry.label === label
      && inspectMcpTokenForWrite(token, { expiresAt: previous.entry.expiresAt }).ok) return token;
  const persistConfig = persist || (next => { const disk = loadConfig(); saveConfig({ ...disk, tokens: [...(disk.tokens || []), next.tokens.at(-1)] }); });
  const issued = await mintStoredToken(store, { label, scope, project: projectSlug,
    persist: next => timeBootstrapPart(timings, 'persistToken', () => persistConfig(next)) });
  return issued.token;
}

export function codexMcpMetadata(entry, ok = true) {
  const url = entry?.url || (entry?.env?.ORBIT_PORT ? `http://127.0.0.1:${entry.env.ORBIT_PORT}/mcp-local` : null);
  const headers = entry?.http_headers || entry?.headers;
  const shape = entry?.command ? 'stdio' : headers?.Authorization ? 'remote-http' : 'local-http';
  return { shape, url, status: ok ? (shape === 'remote-http' ? 'Secure remote connection' : 'Local connection') : 'Unavailable' };
}

// Whitelist diagnostic fields; never serialize credentials, arbitrary env, or server error bodies.
export function redactCodexMcpEntry(entry) {
  const metadata = codexMcpMetadata(entry);
  if (metadata.url) {
    try { const url = new URL(metadata.url); metadata.url = `${url.protocol}//${url.host}${url.pathname}`; }
    catch { metadata.url = '[invalid endpoint]'; }
  }
  const headers = entry?.http_headers || entry?.headers || {};
  return { ...metadata, http_headers: Object.fromEntries(Object.keys(headers).map(key => [key, '[redacted]'])) };
}

function requiredOrbitAgentTools() {
  return ['orbit_code_search', 'orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark'];
}

function assertRequiredOrbitAgentTools(listed) {
  for (const name of requiredOrbitAgentTools()) {
    if (!listed?.tools?.some(tool => tool.name === name)) throw new Error(`Missing ${name}`);
  }
}

async function probeStdioMcpEntry(entry) {
  const timeoutMs = (entry.startup_timeout_sec || 30) * 1000;
  let child;
  let lines;
  let activeCall = 'initialize';
  try {
    child = spawn(entry.command, entry.args || [], {
      env: { ...process.env, ...(entry.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    lines = createInterface({ input: child.stdout });
    let nextId = 1;
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      let onLine;
      let onError;
      function cleanup() {
        clearTimeout(timeout);
        lines.off('line', onLine);
        child.off('error', onError);
        child.off('exit', onError);
      }
      onLine = (line) => {
        let body;
        try { body = JSON.parse(line); } catch { return; }
        if (body.id !== id) return;
        cleanup();
        if (body.error) reject(new Error(`${method} rejected`));
        else resolve(body.result);
      };
      onError = () => { cleanup(); reject(new Error('Connection or handshake failed')); };
      lines.on('line', onLine);
      child.once('error', onError);
      child.once('exit', onError);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    const initialized = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'orbit-runner-self-test', version: '1' } });
    if (!initialized?.serverInfo) throw new Error('Initialize returned no server');
    activeCall = 'tools/list';
    const listed = await rpc('tools/list', {});
    assertRequiredOrbitAgentTools(listed);
    return { ok: true };
  } catch (error) {
    const detail = /^(Missing orbit_\w+|Initialize returned no server|\w+\/\w+ rejected)$/.test(error.message)
      ? error.message : 'Connection or handshake failed';
    return { ok: false, reason: `${detail} on ${activeCall}` };
  } finally {
    lines?.close();
    child?.kill();
  }
}

export async function recordCodexMcpOutcome({ ok, reason, entry, projectSlug, configPath }) {
  const { getDb, initQueue } = await import('./queue.js');
  let db;
  try { db = getDb(); } catch (error) {
    if (!error.message.includes('Queue not initialised')) throw error;
    await initQueue(); // Provider writers can run in a fresh launch worker.
    db = getDb();
  }
  ensureStallIncidentSchema(db);
  const projects = projectSlug ? [projectSlug] : Object.keys(loadConfig().projects || {});
  const safeEntry = redactCodexMcpEntry(entry);
  const endpoint = safeEntry.url || 'stdio transport';
  const safeConfigPath = configPath || '[unknown config]';
  for (const project of projects.length ? projects : [null]) {
    const identity = { conditionId: 'codex-orbit-mcp', instanceKey: `${project || 'global'}:${configPath}` };
    if (ok) clearImmediateAutonomyAlarm(db, identity);
    else recordImmediateAutonomyAlarm(db, { ...identity, project, entity: 'Codex Orbit tools',
      diagnosis: `Codex has no Orbit tools: ${reason} at ${endpoint}; entry: ${safeEntry.shape}; config: ${safeConfigPath}`,
      clearDiagnosis: 'Codex Orbit tools are available again.', metadata: { entry: safeEntry, configPath: safeConfigPath } });
  }
}

export async function probeCodexMcpEntry(entry, { signal = null } = {}) {
  if (entry?.command) return probeStdioMcpEntry(entry);
  const target = codexMcpMetadata(entry);
  const headers = entry.http_headers || entry.headers;
  let session;
  let activeCall = 'initialize';
  async function rpc(method, params) {
    const response = await fetch(target.url, { method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers,
      ...(session ? { 'Mcp-Session-Id': session } : {}),
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    // Match the existing entry's startup budget, rather than inventing a second budget.
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout((entry.startup_timeout_sec || 30) * 1000)])
      : AbortSignal.timeout((entry.startup_timeout_sec || 30) * 1000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    session = response.headers.get('mcp-session-id') || session;
    const text = await response.text();
    const data = text.split('\n').find(line => line.startsWith('data:'));
    const body = JSON.parse(data ? data.slice(5) : text);
    if (body.error) throw new Error(`${method} rejected`);
    return body.result;
  }
  try {
    const initialized = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'orbit-codex-self-test', version: '1' } });
    if (!initialized?.serverInfo) throw new Error('Initialize returned no server');
    activeCall = 'tools/list';
    const listed = await rpc('tools/list', {});
    assertRequiredOrbitAgentTools(listed);
    return { ok: true };
  } catch (error) {
    const detail = /^(HTTP \d+|Missing orbit_\w+|Initialize returned no server|\w+\/\w+ rejected)$/.test(error.message)
      ? error.message : 'Connection or handshake failed';
    return { ok: false, reason: `${detail} on ${activeCall}` };
  } finally {
    if (session && !entry.command) await fetch(target.url, { method: 'DELETE', headers: { ...headers, 'Mcp-Session-Id': session },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout((entry.startup_timeout_sec || 30) * 1000)])
        : AbortSignal.timeout((entry.startup_timeout_sec || 30) * 1000) }).catch(() => {});
  }
}

export async function checkRunnerOrbitMcpConnection({ entry, projectSlug, configPath, shape }) {
  const outcome = await probeCodexMcpEntry(entry);
  await recordCodexMcpOutcome({ ...outcome, entry, projectSlug, configPath });
  const connection = { ...codexMcpMetadata(entry, outcome.ok), ...outcome, shape };
  if (outcome.ok) console.log(`[${shape}] Orbit tools self-test passed`);
  return connection;
}

export async function checkCodexMcpConnection(options) {
  const outcome = await probeCodexMcpEntry(options.entry, { signal: options.signal });
  await recordCodexMcpOutcome({ ...options, ...outcome });
  if (outcome.ok) console.log('[codex-mcp] Orbit tools self-test passed');
  return { ...codexMcpMetadata(options.entry, outcome.ok), ...outcome };
}
