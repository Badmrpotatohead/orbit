// qa-codex-mcp-compat.mjs — Codex MCP JSON-RPC compatibility gate
// Verifies the full MCP lifecycle that Codex's serde deserializer requires.
// Exit 0 = healthy. Exit 1 = malformed or unreachable.

const PORT = process.env.ORBIT_PORT || 4853;
const BASE = `http://localhost:${PORT}`;
const TIMEOUT_MS = 5000;
const KNOWN_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26'];

const start = Date.now();
const checks = [];
const failed = [];

function checkValue(name, pass, message) {
  const ok = !!pass;
  checks.push({ name, pass: ok, message: ok ? 'OK' : message });
  if (!ok) failed.push({ name, message });
  return ok;
}

function bail(environmentError) {
  console.log(JSON.stringify({
    script: 'qa-codex-mcp-compat',
    pass: false,
    checks,
    failed,
    skipped: false,
    environment_error: environmentError,
    duration_ms: Date.now() - start,
  }));
  process.exit(1);
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Request timed out after ${TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function mcpHeaders(sessionId) {
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (sessionId) h['Mcp-Session-Id'] = sessionId;
  return h;
}

async function postMcp(sessionId, body) {
  return fetchWithTimeout(`${BASE}/mcp-v2`, {
    method: 'POST',
    headers: mcpHeaders(sessionId),
    body: JSON.stringify(body),
  });
}

async function readMcpJson(res) {
  const text = await res.text();
  const trimmed = text.trim();
  if (!trimmed.startsWith('event:') && !trimmed.startsWith('data:')) {
    return JSON.parse(trimmed);
  }

  const dataLines = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length) {
    throw new Error('SSE response did not include a data line');
  }
  return JSON.parse(dataLines.join('\n'));
}

// ─── 1. Handshake: initialize ────────────────────────────────────────────────

let sessionId = null;

try {
  const res = await postMcp(null, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'qa-codex-mcp-compat', version: '1.0' },
    },
  });

  sessionId = res.headers.get('mcp-session-id');
  let data;
  try {
    data = await readMcpJson(res);
  } catch (parseErr) {
    checkValue('initialize response parses as JSON', false,
      `JSON parse failed: ${parseErr.message}`);
    bail('initialize response was not valid JSON');
  }

  const validEnvelope =
    data?.jsonrpc === '2.0' && data?.id === 1 && 'result' in data;
  if (!checkValue(
    'initialize returns valid JSON-RPC envelope',
    validEnvelope,
    `Expected {jsonrpc:"2.0",id:1,result:...}, got: ${JSON.stringify(data)?.slice(0, 200)}`,
  )) bail('initialize returned malformed JSON-RPC envelope');

  const proto = data?.result?.protocolVersion;
  checkValue(
    'protocolVersion is a known valid version',
    KNOWN_PROTOCOL_VERSIONS.includes(proto),
    `protocolVersion "${proto}" not in [${KNOWN_PROTOCOL_VERSIONS.join(', ')}]`,
  );

  checkValue(
    'capabilities object present',
    data?.result?.capabilities !== undefined && typeof data?.result?.capabilities === 'object',
    `capabilities missing or non-object: ${JSON.stringify(data?.result?.capabilities)}`,
  );

  checkValue(
    'mcp-session-id header present',
    !!sessionId,
    'initialize response missing mcp-session-id header',
  );

  if (!sessionId) bail('No mcp-session-id — cannot continue handshake');
} catch (err) {
  checkValue('initialize request succeeds', false, `initialize failed: ${err.message}`);
  bail(err.message);
}

// ─── 2. Handshake: initialized notification ──────────────────────────────────

try {
  await postMcp(sessionId, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  checkValue('initialized notification sent without error', true, 'OK');
} catch (err) {
  checkValue('initialized notification sent without error', false,
    `notification failed: ${err.message}`);
  bail(err.message);
}

// ─── 3. Tool verification: tools/list ───────────────────────────────────────

const REQUIRED_TOOLS = [
  'orbit_status',
  'orbit_get_completions',
  'orbit_queue_list',
  'orbit_server_status',
];

let registeredToolNames = [];

try {
  const res = await postMcp(sessionId, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  });

  let data;
  try {
    data = await readMcpJson(res);
  } catch (parseErr) {
    checkValue('tools/list response parses as JSON', false,
      `JSON parse failed: ${parseErr.message}`);
    bail('tools/list response was not valid JSON');
  }

  checkValue(
    'tools/list returns valid JSON-RPC envelope',
    data?.jsonrpc === '2.0' && data?.id === 2 && 'result' in data,
    `Expected {jsonrpc:"2.0",id:2,result:...}, got: ${JSON.stringify(data)?.slice(0, 200)}`,
  );

  const tools = data?.result?.tools;
  checkValue(
    'tools/list result contains non-empty tools array',
    Array.isArray(tools) && tools.length > 0,
    `tools array missing or empty: ${JSON.stringify(data?.result)?.slice(0, 200)}`,
  );

  if (Array.isArray(tools)) {
    registeredToolNames = tools.map(t => t.name);
    for (const name of REQUIRED_TOOLS) {
      checkValue(
        `${name} present in tools/list`,
        registeredToolNames.includes(name),
        `"${name}" not found in tools/list (${tools.length} tools registered)`,
      );
    }
  }
} catch (err) {
  checkValue('tools/list request succeeds', false, `tools/list failed: ${err.message}`);
}

// ─── 4. Tool calls: validate JSON-RPC response shape ────────────────────────

const toolCalls = [
  { name: 'orbit_status',          args: {},                                id: 3 },
  { name: 'orbit_get_completions', args: { project: 'orbit', count: 1 },   id: 4 },
  { name: 'orbit_queue_list',      args: { project: 'orbit' },              id: 5 },
  { name: 'orbit_server_status',   args: { project: 'orbit' },              id: 6 },
];

for (const { name, args, id } of toolCalls) {
  try {
    const res = await postMcp(sessionId, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });

    let data;
    try {
      data = await readMcpJson(res);
    } catch (parseErr) {
      checkValue(`${name} response parses as JSON`, false,
        `deserialization error: ${parseErr.message}`);
      continue;
    }

    const hasEnvelope =
      data?.jsonrpc === '2.0' &&
      data?.id === id &&
      ('result' in data || 'error' in data);

    checkValue(
      `${name} returns valid JSON-RPC envelope`,
      hasEnvelope,
      `${name} response not valid JSON-RPC: ${JSON.stringify(data)?.slice(0, 300)}`,
    );

    checkValue(
      `${name} result present (no error field)`,
      'result' in data && !('error' in data),
      `${name} returned error: ${JSON.stringify(data?.error)?.slice(0, 200)}`,
    );
  } catch (err) {
    checkValue(`${name} call succeeds`, false, `${name} call failed: ${err.message}`);
  }
}

// ─── Result ──────────────────────────────────────────────────────────────────

const pass = failed.length === 0;
console.log(JSON.stringify({
  script: 'qa-codex-mcp-compat',
  pass,
  checks,
  failed,
  skipped: false,
  environment_error: null,
  duration_ms: Date.now() - start,
}));
process.exit(pass ? 0 : 1);
