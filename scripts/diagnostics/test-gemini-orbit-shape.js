#!/usr/bin/env node
// ── Diagnostic: orbit's full tool array → Gemini ─────────────────────────
// PURPOSE: run orbit's EXACT outbound tool array (the same one
// `formatToolsForProvider('google')` produces at runtime) directly against
// Google's generateContent endpoint. If status is 400, the error message
// pinpoints the offending function declaration by index. If status is 200
// with hasFunctionCall:true, the schema layer is healthy and any `tool_code`
// regression is in a different layer (proxy, model, or context).
//
// WHEN TO RUN:
//   - You see `tool_code` Python pseudocode in Flash output.
//   - You added or modified a tool definition in src/tools.js and want to
//     regression-check before pushing.
//
// USAGE:
//   GOOGLE_API_KEY=<key> node scripts/diagnostics/test-gemini-orbit-shape.js
//
// EXPECTED OUTPUT (healthy): status 200, hasFunctionCall: true.
// FAILURE OUTPUT: status 400 with `function_declarations[N]` error — bisect
// from there to find the malformed schema.
//
// RELATES TO: context/audits/audit-1476-flash-tool-code-root-cause.md

import { formatToolsForProvider } from '../../src/tools.js';

const API_KEY = process.env.GOOGLE_API_KEY;
if (!API_KEY) { console.error('GOOGLE_API_KEY required'); process.exit(1); }
const MODEL = 'gemini-3.1-flash-lite';

const tools = formatToolsForProvider('google');
console.log('[diag] tools is array of length', tools.length);
console.log('[diag] tools[0].functionDeclarations length:', tools[0].functionDeclarations.length);
console.log('[diag] sample fn:', JSON.stringify(tools[0].functionDeclarations[0], null, 2));
const queueDecl = tools[0].functionDeclarations.find(d => d.name === 'orbit_queue_prompt');
console.log('[diag] orbit_queue_prompt decl present:', !!queueDecl);
if (queueDecl) console.log('[diag] orbit_queue_prompt schema sample:', JSON.stringify(queueDecl.parameters).slice(0, 400));

const body = {
  contents: [
    { role: 'user', parts: [{ text: 'Queue an orbit prompt for the orbit project that says "Test prompt" with complexity low.' }] }
  ],
  tools,
  toolConfig: { functionCallingConfig: { mode: 'AUTO' } }
};

const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`;
const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

console.log('[diag] status:', res.status);
const text = await res.text();
let json; try { json = JSON.parse(text); } catch { json = null; }

if (!json) { console.log('[diag] raw:', text.slice(0, 3000)); process.exit(1); }

if (res.status !== 200) {
  console.log('[diag] error:', JSON.stringify(json, null, 2).slice(0, 3000));
  process.exit(1);
}

const parts = json?.candidates?.[0]?.content?.parts || [];
const hasFunctionCall = parts.some(p => p.functionCall);
const textPart = parts.map(p => p.text || '').join('');
const hasToolCode = /tool_code|```python|print\(/i.test(textPart);

console.log('[diag] full response:', JSON.stringify(json, null, 2).slice(0, 4000));
console.log('\n========================================');
console.log('VERDICT (orbit shape, sent direct):');
console.log('  hasFunctionCall:', hasFunctionCall);
console.log('  hasToolCode:', hasToolCode);
console.log('  parts:', parts.map(p => Object.keys(p)).join(', '));
console.log('========================================');
