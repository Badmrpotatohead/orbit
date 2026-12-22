import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createIncrementalPtyScanner,
  detectInteractivePrompt,
  looksLikeAgentOutputLine,
} from '../src/pty-stream-scan-core.js';

// The exact source line Codex printed in Orbit #8667's diff, which failed that
// run closed as "Security prompt workspace-trust-gate requires operator trust".
const TRUST_RULE_SOURCE = String.raw`  { pattern: /\bdo you trust\b[^\n]{0,80}\b(?:folder|workspace|director(?:y|ies)|files)\b|\btrust\b[^\n]{0,40}\b(?:folder|workspace|directory)\b[^\n]{0,40}\bcontinue\b/i, response: 'y\r', label: 'workspace-trust-gate', trusted: true, once: false },`;

function trustMarkers(events) {
  return events.filter(event => event.metadata?.kind === 'interactive_prompt'
    && /trust-gate/.test(event.metadata.label || ''));
}

test('#8669 genuine trust dialogs still match the workspace trust gate', () => {
  const dialogs = [
    // Claude Code (older trust title, boxed)
    '╭──────────────────────────────╮\n│ Do you trust the files in this folder?\n│ ❯ 1. Yes, proceed\n│   2. No, exit\n╰──────────────────────────────╯',
    // Codex
    '> You are running Codex in C:\\work\\repo\n\n  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk of prompt injection.\n\n› 1. Yes, continue\n  2. No, quit',
    // Grok
    'Do you trust this folder?\n  Yes   No',
  ];
  for (const text of dialogs) {
    const match = detectInteractivePrompt(text);
    assert.equal(match?.label, 'workspace-trust-gate', text);
    assert.equal(match.trusted, true);
  }
  // Grok's runner-scoped rule is still first for grok.
  assert.equal(detectInteractivePrompt('Do you trust this folder?', { runner: 'grok' })?.label, 'grok-folder-trust-gate');
});

test('#8669 a rendered diff line carrying the trust regex source does not match', () => {
  const diffShapes = [
    TRUST_RULE_SOURCE,
    `   37 +${TRUST_RULE_SOURCE}`,
    `   37 -${TRUST_RULE_SOURCE}`,
    `+${TRUST_RULE_SOURCE.trim()}`,
    `-${TRUST_RULE_SOURCE.trim()}`,
    ` 37 │ ${TRUST_RULE_SOURCE.trim()}`,
    `src/pty-stream-scan-core.js:37:${TRUST_RULE_SOURCE.trim()}`,
  ];
  for (const line of diffShapes) {
    assert.equal(detectInteractivePrompt(line), null, line);
  }
});

test('#8669 quoted or fenced agent text about a trust prompt does not match', () => {
  assert.equal(detectInteractivePrompt('The CLI asks "Do you trust the files in this folder?" before starting.'), null);
  assert.equal(detectInteractivePrompt("I'll update the `do you trust this folder` wording in the rule."), null);
  assert.equal(detectInteractivePrompt('Here is the dialog:\n```\nDo you trust the files in this folder?\n```\nDone.'), null);
  // An apostrophe is not a quote: plain prose after one still reads as a dialog.
  assert.equal(detectInteractivePrompt("Don't panic. Do you trust the files in this folder?")?.label, 'workspace-trust-gate');
});

test('#8669 line classifier keeps dialog borders and numbered choices as dialog text', () => {
  assert.equal(looksLikeAgentOutputLine('│ Do you trust the files in this folder?'), false);
  assert.equal(looksLikeAgentOutputLine('  1. Yes, proceed'), false);
  assert.equal(looksLikeAgentOutputLine('  42 +   const x = 1;'), true);
  assert.equal(looksLikeAgentOutputLine(String.raw`/\bdo you trust\b/`), true);
});

test('#8669 the live scanner emits no trust marker for a streamed Codex diff, but does for a real dialog', () => {
  const diffScanner = createIncrementalPtyScanner({ sessionId: 'diff', agentLabel: 'codex' });
  const diff = [
    'diff --git a/src/pty-stream-scan-core.js b/src/pty-stream-scan-core.js',
    '@@ -34,7 +34,7 @@',
    `   37 -${TRUST_RULE_SOURCE}`,
    `   37 +${TRUST_RULE_SOURCE.replace('once: false', 'once: false, agentOutputGuard: true')}`,
    '',
  ].join('\n');
  assert.deepEqual(trustMarkers(diffScanner.push(diff, 1)), []);

  const dialogScanner = createIncrementalPtyScanner({ sessionId: 'dialog', agentLabel: 'codex' });
  const events = dialogScanner.push('\x1b[2J  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk.\n› 1. Yes, continue\n  2. No, quit\n', 1);
  const markers = trustMarkers(events);
  assert.ok(markers.length >= 1);
  assert.equal(markers[0].metadata.label, 'workspace-trust-gate');
  assert.equal(markers[0].metadata.trusted, true);
});
