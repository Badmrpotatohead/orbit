#!/usr/bin/env node
// ── Diagnostic: direct Gemini API tool-call test ─────────────────────────
// PURPOSE: send a single documented `get_weather` function declaration directly
// to Google's generateContent endpoint (bypassing the Sivants Flash proxy)
// and confirm Gemini returns a real `functionCall` block. Useful as a sanity
// check on Gemini itself when Flash output looks wrong.
//
// WHEN TO RUN:
//   - You see `tool_code` Python pseudocode in Flash output and want to rule
//     out Gemini-side regressions before debugging Orbit/proxy.
//   - You're validating a new Gemini model ID for tool-calling support.
//
// USAGE:
//   GOOGLE_API_KEY=<key> node scripts/diagnostics/test-gemini-tools-direct.js [model] [bodyFile]
//   Default model: gemini-3.1-flash-lite
//
// EXPECTED OUTPUT: status 200, hasFunctionCall: true.
//
// RELATES TO: context/audits/audit-1476-flash-tool-code-root-cause.md

const API_KEY = process.env.GOOGLE_API_KEY;
if (!API_KEY) {
  console.error('GOOGLE_API_KEY env var required');
  process.exit(1);
}

const MODEL = process.argv[2] || 'gemini-3.1-flash-lite';
const PAYLOAD_FILE = process.argv[3]; // optional: load body from file

let body;
if (PAYLOAD_FILE) {
  const fs = await import('node:fs');
  body = JSON.parse(fs.readFileSync(PAYLOAD_FILE, 'utf8'));
  console.log('[diag] using payload from', PAYLOAD_FILE);
} else {
  body = {
    contents: [
      { role: 'user', parts: [{ text: "What's the weather in Tokyo?" }] }
    ],
    tools: [{
      functionDeclarations: [{
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: {
          type: 'OBJECT',
          properties: {
            location: { type: 'STRING', description: 'The city name' }
          },
          required: ['location']
        }
      }]
    }],
    toolConfig: {
      functionCallingConfig: { mode: 'AUTO' }
    }
  };
}

const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`;
console.log('[diag] POST', url.replace(API_KEY, '***'));
console.log('[diag] body:', JSON.stringify(body, null, 2).slice(0, 2000));

const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

console.log('[diag] status:', res.status);
const text = await res.text();

let json;
try { json = JSON.parse(text); } catch { json = null; }

if (!json) {
  console.log('[diag] raw response:', text.slice(0, 2000));
  process.exit(1);
}

console.log('[diag] full response:', JSON.stringify(json, null, 2).slice(0, 5000));

const parts = json?.candidates?.[0]?.content?.parts || [];
const hasFunctionCall = parts.some(p => p.functionCall);
const textPart = parts.map(p => p.text || '').join('');
const hasToolCode = /tool_code|```python|print\(/i.test(textPart);

console.log('\n========================================');
console.log('VERDICT:');
console.log('  hasFunctionCall:', hasFunctionCall);
console.log('  hasToolCode (in text):', hasToolCode);
console.log('  parts:', parts.map(p => Object.keys(p)).join(', '));
console.log('========================================');
