#!/usr/bin/env node
// ── Diagnostic: hit api.sivants.com/flash/proxy directly ─────────────────
// PURPOSE: send orbit's exact tool array via the Sivants Flash proxy
// (api.sivants.com/flash/proxy) and look at the response. If the response
// has functionCall blocks, the proxy is fine. If it's text containing
// `tool_code`, the proxy is dropping/mangling tools before they reach
// Google.
//
// USAGE:
//   SIVANTS_JWT=<jwt> node scripts/diagnostics/test-flash-proxy.js
//
// RELATES TO: context/audits/audit-1476-flash-tool-code-root-cause.md

import { formatToolsForProvider } from '../../src/tools.js';

const JWT = process.env.SIVANTS_JWT;
if (!JWT) { console.error('SIVANTS_JWT required'); process.exit(1); }

const tools = formatToolsForProvider('google');
const body = {
  model: 'gemini-3.1-flash-lite',
  messages: [
    { role: 'user', parts: [{ text: 'Queue an orbit prompt for the orbit project that says "Test prompt" with complexity low. Use the orbit_queue_prompt tool.' }] }
  ],
  max_tokens: 256,
  thinking_level: 'minimal',
  system: 'You are Flash, the Orbit assistant. You have access to MCP tools including orbit_queue_prompt. Call tools directly via function calls — never write Python pseudocode.',
  tools,
  toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
};

console.log('[diag] tools count:', tools[0].functionDeclarations.length);
console.log('[diag] sending to api.sivants.com/flash/proxy...');

const res = await fetch('https://api.sivants.com/flash/proxy', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${JWT}` },
  body: JSON.stringify(body),
});

console.log('[diag] status:', res.status);
const text = await res.text();
let data; try { data = JSON.parse(text); } catch { data = null; }

if (!data) { console.log('[diag] non-JSON response:', text.slice(0, 2000)); process.exit(1); }

console.log('[diag] response (first 3000 chars):');
console.log(JSON.stringify(data, null, 2).slice(0, 3000));

const parts = data?.candidates?.[0]?.content?.parts || [];
const hasFunctionCall = parts.some(p => p.functionCall);
const textBody = parts.map(p => p.text || '').join('');
const hasToolCode = /tool_code|```python|print\s*\(/i.test(textBody);

console.log('\n=== VERDICT (proxy behavior) ===');
console.log('  parts shape:', parts.map(p => Object.keys(p)).join(', '));
console.log('  hasFunctionCall:', hasFunctionCall);
console.log('  hasToolCode in text:', hasToolCode);
console.log('  text preview:', textBody.slice(0, 500));
