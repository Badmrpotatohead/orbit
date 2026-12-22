// End-to-end MCP tool sweep:
// 1. Get the full tool list via /mcp (initialize → notif → tools/list)
// 2. For each tool, call it via /mcp-local with empty/minimal args
// 3. Categorize the response: success, validation_error, server_error,
//    referenceerror, network_error
// 4. Report any ReferenceError / TypeError — these are the latent bugs
const base = 'http://localhost:4853';

// Parse JSON-RPC body whether it arrives as raw JSON or as SSE
// (event: message\ndata: {...}). After #mcp-fix the /mcp tools/list always
// returns SSE so we extract the final data: line.
function parseRpcBody(text) {
  try { return JSON.parse(text); } catch {}
  const dataLines = text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
  for (const line of dataLines.reverse()) {
    try { return JSON.parse(line); } catch {}
  }
  return null;
}

async function callJson(path, body, headers = {}) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  const sid = r.headers.get('mcp-session-id');
  const text = await r.text();
  const data = parseRpcBody(text);
  return { status: r.status, sid, text, data };
}

async function getToolList() {
  const init = await callJson('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'sweep', version: '1.0' } } });
  if (!init.sid) throw new Error('initialize failed: ' + init.text.slice(0, 200));
  await callJson('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { 'mcp-session-id': init.sid });
  const list = await callJson('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { 'mcp-session-id': init.sid });
  if (!list.data?.result?.tools) throw new Error('tools/list failed: ' + list.text.slice(0, 200));
  return list.data.result.tools;
}

// Build minimal args for a tool from its inputSchema's required[] fields
function mockArgs(tool) {
  const schema = tool.inputSchema || {};
  const required = schema.required || [];
  const props = schema.properties || {};
  const args = {};
  for (const key of required) {
    const prop = props[key] || {};
    if (prop.type === 'string') args[key] = key === 'project' ? 'orbit' : (prop.enum?.[0] || '');
    else if (prop.type === 'number' || prop.type === 'integer') args[key] = 1;
    else if (prop.type === 'boolean') args[key] = false;
    else if (prop.type === 'array') args[key] = [];
    else if (prop.type === 'object') args[key] = {};
    else args[key] = null;
  }
  return args;
}

(async () => {
  const tools = await getToolList();
  console.log(`Found ${tools.length} tools. Calling each via /mcp-local…\n`);

  const results = { success: [], validation: [], reference_error: [], type_error: [], other_error: [], network: [] };

  for (const tool of tools) {
    const args = mockArgs(tool);
    let outcome, detail;
    try {
      const r = await fetch(base + '/mcp-local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/call', params: { name: tool.name, arguments: args } }),
      });
      const text = await r.text();
      const data = parseRpcBody(text);
      const isErr = data?.result?.isError === true || data?.error;
      const errMsg = (data?.error?.message || data?.error || data?.result?.content?.[0]?.text || data?.content?.[0]?.text || text || '').slice(0, 300);

      if (r.status === 200 && !isErr) {
        outcome = 'success'; detail = '';
      } else if (/is not defined|ReferenceError/i.test(errMsg)) {
        outcome = 'reference_error'; detail = errMsg;
      } else if (/TypeError|Cannot read|undefined is not a function/i.test(errMsg)) {
        outcome = 'type_error'; detail = errMsg;
      } else if (/required|missing|invalid|must be|expected/i.test(errMsg) && r.status < 500) {
        outcome = 'validation'; detail = errMsg.slice(0, 100);
      } else {
        outcome = 'other_error'; detail = `[${r.status}] ${errMsg.slice(0, 200)}`;
      }
    } catch (e) {
      outcome = 'network'; detail = e.message;
    }
    results[outcome].push({ name: tool.name, detail });
  }

  console.log('=== SUMMARY ===');
  console.log(`  success:          ${results.success.length}`);
  console.log(`  validation_error: ${results.validation.length}  (handler ran, args were incomplete — that's fine)`);
  console.log(`  other_error:      ${results.other_error.length}  (handler ran, business-logic error)`);
  console.log(`  REFERENCE_ERROR:  ${results.reference_error.length}  ⚠ undeclared identifier in handler`);
  console.log(`  TYPE_ERROR:       ${results.type_error.length}      ⚠ likely missing factory dep`);
  console.log(`  network:          ${results.network.length}`);

  if (results.reference_error.length > 0) {
    console.log('\n=== REFERENCE ERRORS (CRITICAL — fix these) ===');
    for (const r of results.reference_error) console.log('  • ' + r.name + ': ' + r.detail);
  }
  if (results.type_error.length > 0) {
    console.log('\n=== TYPE ERRORS (likely missing dep — investigate) ===');
    for (const r of results.type_error) console.log('  • ' + r.name + ': ' + r.detail);
  }
  if (results.other_error.length > 0 && results.other_error.length < 30) {
    console.log('\n=== Other errors (probably business-logic, scan for surprises) ===');
    for (const r of results.other_error.slice(0, 30)) console.log('  • ' + r.name + ': ' + r.detail);
  }
})().catch(e => { console.error('SWEEP FAILED:', e.message); process.exit(1); });
