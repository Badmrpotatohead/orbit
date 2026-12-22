import { readFile } from 'node:fs/promises';

import {
  classifyGuidedTurnIntentLLM,
} from '../src/apollo/onboarding-intent.js';

const fixtures = JSON.parse(await readFile(new URL('../tests/fixtures/apollo-guided-intent-golden.json', import.meta.url), 'utf8'));
const live = process.argv.includes('--live');

async function liveModelCall(body, { signal } = {}) {
  const url = process.env.ORBIT_GUIDED_INTENT_EVAL_URL;
  if (!url) throw new Error('ORBIT_GUIDED_INTENT_EVAL_URL is required with --live');
  const headers = { 'content-type': 'application/json' };
  if (process.env.ORBIT_GUIDED_INTENT_EVAL_TOKEN) {
    headers.authorization = `Bearer ${process.env.ORBIT_GUIDED_INTENT_EVAL_TOKEN}`;
  }
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!response.ok) throw new Error(`live eval HTTP ${response.status}`);
  return response.json();
}

let passed = 0;
for (const fixture of fixtures) {
  const modelCall = live
    ? liveModelCall
    : async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(fixture.modelOutput) }] } }] });
  try {
    const actual = await classifyGuidedTurnIntentLLM(fixture.userText, {
      currentStep: fixture.currentStep,
      expectedInputKind: fixture.expectedInputKind,
      question: fixture.name,
      modelCall,
    });
    const comparable = { kind: actual.kind, reason: actual.reason, content: actual.content };
    if (JSON.stringify(comparable) !== JSON.stringify(fixture.expected)) {
      throw new Error(`expected ${JSON.stringify(fixture.expected)}, received ${JSON.stringify(comparable)}`);
    }
    passed += 1;
    console.log(`PASS ${fixture.name}`);
  } catch (error) {
    console.error(`FAIL ${fixture.name}: ${error.message}`);
  }
}

console.log(`${passed}/${fixtures.length} guided intent fixtures passed (${live ? 'live' : 'recorded'} mode)`);
if (passed !== fixtures.length) process.exitCode = 1;
