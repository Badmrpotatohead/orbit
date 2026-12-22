// Prompt #8579 — dropped AI jobs are deleted, not switched off, and old usage
// rows keep their call-type labels while nothing new is recorded under them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  INTERNAL_BACKGROUND_CALL_TYPES,
  RETIRED_API_USAGE_CALL_TYPES,
  isRetiredApiUsageCallType,
  recordApiUsageRowWithCostGuard,
} from '../src/api-usage-recorder.js';
import {
  SIVANTS_DEEPSEEK_CALLTYPE_TIER,
  SIVANTS_HAIKU_HELPER_CALL_TYPES,
  SIVANTS_MODEL_DEFAULTS,
  normalizeSivantsModelCallType,
} from '../src/config.js';
import { formatBuildNotes } from '../src/discord-build-digest.js';

const root = process.cwd();
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const RETIRED = ['apollo_autopsy', 'note_enrichment', 'weekly_changelog', 'dashboard_gemini_proxy', 'onboarding_reaction', 'qubic_match', 'qubic_theme'];

test('retired call types keep their history labels but cannot be recorded again', () => {
  for (const callType of RETIRED) {
    assert.ok(RETIRED_API_USAGE_CALL_TYPES.has(callType), `${callType} is listed as retired`);
    assert.equal(isRetiredApiUsageCallType(callType.replace(/_/g, '-')), true);
  }
  // Old rows still classify the same way they did when they were written.
  for (const label of ['apollo_autopsy', 'note_enrichment', 'weekly_changelog', 'dashboard_gemini_proxy', 'onboarding_reaction']) {
    assert.ok(INTERNAL_BACKGROUND_CALL_TYPES.has(label), `${label} history label kept`);
  }
  const rows = [];
  const logs = [];
  const deps = {
    pricing: {},
    calculateCost: () => 0,
    recordApiUsage: (row) => rows.push(row),
    log: (line) => logs.push(line),
    now: () => 1,
  };
  recordApiUsageRowWithCostGuard({ model: 'gpt-6-luna', callType: 'note_enrichment', promptTokens: 1 }, deps);
  recordApiUsageRowWithCostGuard({ model: 'gpt-6-luna', callType: 'weekly-changelog', promptTokens: 1 }, deps);
  assert.equal(rows.length, 0, 'nothing new is recorded under a retired call type');
  assert.equal(logs.length, 2);
  // The meeting assistant's live call type is not retired.
  recordApiUsageRowWithCostGuard({ model: 'claude-haiku-5-5', callType: 'apollo_chat', promptTokens: 1 }, deps);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].call_type, 'apollo_chat');
});

test('retired call types are no longer routable model call types', () => {
  for (const callType of RETIRED) {
    assert.ok(!Object.hasOwn(SIVANTS_MODEL_DEFAULTS, callType), `${callType} removed from SIVANTS_MODEL_DEFAULTS`);
    assert.ok(!Object.hasOwn(SIVANTS_DEEPSEEK_CALLTYPE_TIER, callType), `${callType} removed from the tier map`);
    assert.ok(!SIVANTS_HAIKU_HELPER_CALL_TYPES.includes(callType), `${callType} removed from helper call types`);
    assert.equal(normalizeSivantsModelCallType(callType.replace(/_/g, '-')), callType.replace(/_/g, '-'), `${callType} alias removed`);
  }
  assert.ok(Object.hasOwn(SIVANTS_MODEL_DEFAULTS, 'apollo_chat'), 'apollo_chat stays for the meeting assistant');
});

test('no source still dispatches a retired job', () => {
  const server = read('src/server.js');
  for (const callType of RETIRED) {
    assert.doesNotMatch(server, new RegExp(`callType: '${callType}'`), `server.js still bills ${callType}`);
    assert.doesNotMatch(server, new RegExp(`callSivants\\('${callType}'`), `server.js still calls ${callType}`);
  }
  assert.doesNotMatch(server, /function generateWeeklyChangelog|maybeFireMondayChangelog/);
  assert.doesNotMatch(server, /_enrichCompletionNotes|_scheduleCompletionEnrichment|callSivantsRelayFlash/);
  assert.doesNotMatch(server, /function runAutoValidation|queueAutoValidationBackgroundTask/);
  assert.ok(!existsSync(join(root, 'src', 'auto-validation-parser.js')));
  assert.ok(!existsSync(join(root, 'src', 'auto-validation-rules.js')));
  assert.doesNotMatch(read('src/routes/queue.js'), /\/changelog\/generate|\/apollo\/gemini|dashboard_gemini_proxy/);
  assert.doesNotMatch(read('src/discord-build-digest.js'), /callSivants|weekly_changelog/);
});

test('the Discord digest is a plain list of shipped prompt subjects', () => {
  const notes = formatBuildNotes([
    { project: 'orbit', prompt_number: '1', description: 'First change' },
    { project: 'orbit-mobile', prompt_number: null, description: 'Second change' },
  ]);
  assert.equal(notes, '🛠️ **Build notes**\n• First change (#1)\n• Second change');
  assert.equal(formatBuildNotes([]), null);
});
