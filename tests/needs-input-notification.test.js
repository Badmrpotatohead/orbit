import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { findIdleNeedsInputSentinel } from '../src/needs-input.js';

const source = readFileSync(new URL('../src/modules/needs-input-notification.js', import.meta.url), 'utf8');

function predicate() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'dangerously',
    url: 'http://localhost/',
  });
  dom.window.eval(source);
  return dom.window.orbitNeedsInputNotification.shouldShowNeedsInputNotification;
}

test('needs-input toast is driven by row state, not an SSE payload', () => {
  const shouldShow = predicate();
  assert.equal(shouldShow({ status: 'running', needs_input_question: null }), false);
  assert.equal(shouldShow({ status: 'running', needs_input_question: 'stale question' }), false);
  assert.equal(shouldShow({ status: 'awaiting_input', needs_input_question: 'Which port?' }), true);
  assert.equal(shouldShow({ status: 'needs_input', needs_input_question: null }), true);
  assert.equal(shouldShow({ status: 'completed', needs_input_question: 'Persisted question' }), false);
});

test('needs-input notices use the project, prompt number, and short description', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'dangerously',
    url: 'http://localhost/',
  });
  dom.window.eval(source);
  const notifications = dom.window.orbitNeedsInputNotification;
  const row = {
    prompt_number: '7270',
    content: '[Orbit] Prompt #7270 — A needs-input notice must identify the work\ncomplexity: low',
  };
  assert.equal(notifications.promptNumberFromRow(row), '7270');
  assert.equal(notifications.promptDescriptionFromRow(row), 'A needs-input notice must identify the work');
});

test('stream detector ignores echoed marker output but accepts the idle sentinel line', () => {
  const echoedOutput = [
    'command output: PTY_UNAVAILABLE_USER_MESSAGE',
    'command output: Codex did not accept this prompt',
    'src/server.js: {"orbit":"needs_input","question":"inside echoed file output"}',
    'PS>',
  ].join('\n');
  assert.equal(findIdleNeedsInputSentinel(echoedOutput), null);
  assert.equal(
    findIdleNeedsInputSentinel('{"orbit":"needs_input","question":"Which port should I use?"}')?.question,
    'Which port should I use?',
  );
});
