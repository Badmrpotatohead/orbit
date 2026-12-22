import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildPlainCompletionNote } from '../src/completion-note-plain.js';
import { INTEGRITY_CLASS } from '../src/completion-integrity.js';
import { COMPLETION_LOG_MISSING_ENTRY_CLASS } from '../src/integrity-flag-schema.js';
import {
  INTEGRITY_TRIAGE_FALLBACK_WORDING,
  INTEGRITY_TRIAGE_WORDING,
  plainIntegrityTriage,
} from '../src/integrity-triage-policy.js';
import { plainChatTitle } from '../src/routes/apollo-conversation-routes.js';
import { SIVANTS_DEEPSEEK_CALLTYPE_TIER, SIVANTS_MODEL_DEFAULTS, normalizeSivantsModelCallType } from '../src/config.js';
import { isRetiredApiUsageCallType } from '../src/api-usage-recorder.js';

const src = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('chat_title: the title is the first words of the first message, no model call', () => {
  assert.equal(plainChatTitle('Fix the login bug'), 'Fix the login bug');
  assert.equal(
    plainChatTitle('Please investigate why the dashboard sidebar flickers whenever a project is renamed'),
    'Please investigate why the dashboard sid…',
  );
  assert.doesNotMatch(src('../src/routes/apollo-conversation-routes.js'), /generateTitle|callSivants/);
});

test('qa_check completion note: plain-code note from the commit files, no model call', () => {
  assert.equal(buildPlainCompletionNote('Shipped', ['src/a.js', 'src/b.js']), 'Shipped. Files: src/a.js, src/b.js.');
  assert.equal(buildPlainCompletionNote('partial', []), 'Partial. Files: see commit.');
  const server = src('../src/server.js');
  assert.doesNotMatch(server, /synthesizeNoteFromDiff/);
  const floor = server.slice(server.indexOf('async function _applyCompletionNoteFloor'), server.indexOf('async function _runCompletionNoteBackfill'));
  assert.match(floor, /buildPlainCompletionNote\(/);
  assert.doesNotMatch(floor, /callSivants/);
});

test('integrity_triage: every existing problem type has wording, plus a generic fallback', () => {
  const classes = [...Object.values(INTEGRITY_CLASS), COMPLETION_LOG_MISSING_ENTRY_CLASS];
  for (const cls of classes) {
    assert.ok(INTEGRITY_TRIAGE_WORDING[cls], `missing wording for ${cls}`);
    const result = plainIntegrityTriage({ class: cls });
    assert.ok(result.triageText.trim().length > 20, `blank explanation for ${cls}`);
    assert.ok(result.triageAction.trim().length > 10, `blank action for ${cls}`);
  }
  const unknown = plainIntegrityTriage({ class: 'SOMETHING_NEW' });
  assert.equal(unknown.triageText, INTEGRITY_TRIAGE_FALLBACK_WORDING.text);
  assert.equal(plainIntegrityTriage({}).triageText, INTEGRITY_TRIAGE_FALLBACK_WORDING.text);
  // golden case
  assert.deepEqual(plainIntegrityTriage({ class: 'STUCK_PENDING' }), {
    triageText: 'The prompt has been waiting far longer than expected and never started, so the queue is probably not picking it up.',
    triageAction: 'Check the queue is not paused and a slot is free, then re-queue or cancel the row.',
    model: null,
    fallbackNote: null,
  });
  const server = src('../src/server.js');
  const fn = server.slice(server.indexOf('function callIntegrityTriage('), server.indexOf('export function applyAgentPreamble('));
  assert.doesNotMatch(fn, /callSivants|await /);
});

test('audit_extraction: raw extraction is the only path and callSivants is never invoked', () => {
  const audit = src('../src/audit-auto-queue.js');
  assert.doesNotMatch(audit, /callApolloForExtraction|audit_extraction'/);
  assert.match(audit, /apolloStatus = 'raw'/);
});

test('handoff_profile_update and handoff_readme_update are deleted', () => {
  const handoff = src('../src/handoff.js');
  assert.doesNotMatch(handoff, /autoUpdateProfile|autoUpdateReadme|handoff_profile_update|handoff_readme_update/);
  assert.doesNotMatch(src('../src/mcp-server.js'), /autoUpdateProfile|autoUpdateReadme/);
  assert.doesNotMatch(src('../src/server.js'), /autoUpdateProfile|autoUpdateReadme/);
});

test('replaced call types are gone from the dispatch tables and refused by the usage recorder', () => {
  for (const type of ['chat_title', 'integrity_triage', 'audit_extraction', 'handoff_profile_update', 'handoff_readme_update']) {
    assert.equal(type in SIVANTS_MODEL_DEFAULTS, false, `${type} still in SIVANTS_MODEL_DEFAULTS`);
    assert.equal(type in SIVANTS_DEEPSEEK_CALLTYPE_TIER, false, `${type} still in tier map`);
    assert.equal(isRetiredApiUsageCallType(type), true, `${type} not retired in recorder`);
  }
  assert.equal(normalizeSivantsModelCallType('chat-title'), 'chat-title');
});

test('model_discovery: the saved Anthropic key check is a free GET /v1/models, never a Messages request', async () => {
  const server = src('../src/server.js');
  const start = server.indexOf("if (service === 'anthropic') {", server.indexOf("'/vault/:service/test-and-save'"));
  const block = server.slice(start, server.indexOf("} else if (service === 'openai')", start));
  assert.match(block, /https:\/\/api\.anthropic\.com\/v1\/models/);
  assert.match(block, /method: 'GET'/);
  assert.doesNotMatch(block, /v1\/messages|'POST'|max_tokens|claude-haiku/);

  // Execute the exact request the handler builds against a stubbed fetch.
  const calls = [];
  const fetchStub = async (url, init) => { calls.push({ url, method: init.method }); return { status: 200 }; };
  const run = new Function('fetch', 'controller', 'key', `return (async () => { ${block.slice(block.indexOf('{') + 1, block.indexOf('testOk'))} return r; })();`);
  await run(fetchStub, new AbortController(), 'sk-ant-test');
  assert.deepEqual(calls, [{ url: 'https://api.anthropic.com/v1/models', method: 'GET' }]);
});
