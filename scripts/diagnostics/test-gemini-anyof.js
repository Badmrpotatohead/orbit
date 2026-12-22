#!/usr/bin/env node
// ── Diagnostic: anyOf support in Gemini tool schemas ─────────────────────
// PURPOSE: confirm that Gemini's OpenAPI subset accepts `anyOf` for primitive
// value unions. The audit-1476 fix uses
//   value: { anyOf: [{type:'string'},{type:'number'},{type:'boolean'},{type:'array',items:{type:'string'}}] }
// for orbit_firestore_query.where[].value, so callers can pass typed values
// without JSON-encoding. Run this if you want to rely on anyOf in any new
// tool definition; if Google ever stops accepting anyOf, the fallback is
// { type: 'string' } with a JSON-encoding note in the description.
//
// WHEN TO RUN: before introducing a new tool that depends on anyOf, or if
// you're investigating a 400 error pointing at an anyOf node.
//
// USAGE:
//   GOOGLE_API_KEY=<key> node scripts/diagnostics/test-gemini-anyof.js
//
// EXPECTED OUTPUT: status 200, functionCall.args.where contains typed values
// (string, number, etc.) — not stringified JSON.
//
// RELATES TO: context/audits/audit-1476-flash-tool-code-root-cause.md

const API_KEY = process.env.GOOGLE_API_KEY;
const MODEL = 'gemini-3.1-flash-lite';

const body = {
  contents: [{ role: 'user', parts: [{ text: "Query users where status equals 'active' and age is greater than 18." }] }],
  tools: [{
    functionDeclarations: [{
      name: 'firestore_query',
      description: 'Query Firestore.',
      parameters: {
        type: 'object',
        properties: {
          collection: { type: 'string' },
          where: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                field: { type: 'string' },
                op: { type: 'string', enum: ['==','!=','<','<=','>','>=','in','not-in','array-contains','array-contains-any'] },
                value: {
                  anyOf: [
                    { type: 'string' },
                    { type: 'number' },
                    { type: 'boolean' },
                    { type: 'array', items: { type: 'string' } }
                  ]
                }
              },
              required: ['field','op','value']
            }
          }
        },
        required: ['collection']
      }
    }]
  }],
  toolConfig: { functionCallingConfig: { mode: 'AUTO' } }
};

const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`;
const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const text = await res.text();
console.log('status:', res.status);
console.log(text.slice(0, 2500));
