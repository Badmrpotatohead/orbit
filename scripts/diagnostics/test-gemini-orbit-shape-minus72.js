#!/usr/bin/env node
// ── Diagnostic: bisect template — orbit minus index 72 ───────────────────
// PURPOSE: kept as a worked example of how to bisect the tool array when
// Google's 400 error message points at a specific `function_declarations[N]`
// index. Removes one tool by index and resends the remainder. In the
// audit-1476 incident this isolated `orbit_firestore_query` (index 72) and
// confirmed the other 106 tools all validated.
//
// WHEN TO RUN: as a template — copy and adapt the `splice(72, 1)` call to
// whatever index Gemini is complaining about. Keep removing/re-adding until
// you find the offender.
//
// USAGE:
//   GOOGLE_API_KEY=<key> node scripts/diagnostics/test-gemini-orbit-shape-minus72.js
//
// RELATES TO: context/audits/audit-1476-flash-tool-code-root-cause.md

import { formatToolsForProvider } from '../../src/tools.js';

const API_KEY = process.env.GOOGLE_API_KEY;
const MODEL = 'gemini-3.1-flash-lite';

const tools = formatToolsForProvider('google');
// Remove the offending tool to confirm it's the only one
const removed = tools[0].functionDeclarations.splice(72, 1);
console.log('[diag] removed:', removed[0].name);
console.log('[diag] remaining:', tools[0].functionDeclarations.length);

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

if (res.status !== 200) {
  console.log('[diag] error:', text.slice(0, 2000));
  process.exit(1);
}

const parts = json?.candidates?.[0]?.content?.parts || [];
const hasFunctionCall = parts.some(p => p.functionCall);
const fcNames = parts.filter(p => p.functionCall).map(p => p.functionCall.name);

console.log('[diag] response (truncated):', JSON.stringify(json, null, 2).slice(0, 2000));
console.log('\n=== VERDICT (orbit shape minus #72, sent direct to Gemini): ===');
console.log('  status: 200');
console.log('  hasFunctionCall:', hasFunctionCall);
console.log('  functionCall names:', fcNames.join(', '));
