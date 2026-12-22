// #8595 — a Full Access Claude Session launches in bypassPermissions.
// Run: node scripts/run-electron-node-test.mjs tests/agent-sessions-full-access-bypass-8595.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STRUCTURED_MODE_ARGS,
  structuredPermissionArgsFor,
} from '../src/agent-sessions/recorded-outcomes.js';
import { persistentSessionChrome } from '../src/agent-sessions/session-identity.js';

const BYPASS = ['--permission-mode', 'bypassPermissions'];

test('Full Access Claude launch args include --permission-mode bypassPermissions', () => {
  for (const id of ['claude', 'claude-code']) {
    assert.deepEqual([...structuredPermissionArgsFor(id, 'full_access')], BYPASS);
  }
});

test('Project Access and other runners do not get the flag', () => {
  assert.deepEqual([...structuredPermissionArgsFor('claude-code', 'project_access')], []);
  for (const id of ['codex', 'grok', 'opencode', 'antigravity', '']) {
    assert.deepEqual([...structuredPermissionArgsFor(id, 'full_access')], []);
  }
  // The measured invocation itself stays ask-first; the flag is added per launch.
  assert.equal(STRUCTURED_MODE_ARGS.includes('--permission-mode'), false);
});

test('the launch composition appends it only for a structured, non-review Full Access launch', () => {
  const source = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');
  assert.match(source, /structured && !apiReview && !nativeReview && !hasPermissionModeFlag\(args\)/);
  assert.match(source, /structuredPermissionArgsFor\(agentId, profileKind\)/);
});

test('the header chip says Full Access does not ask before tool calls', () => {
  const rows = (profileKind, structuredChannel) => persistentSessionChrome({
    projectName: 'p', workspacePath: 'w', profileKind, normalConfiguration: true,
    cliIdentity: 'Claude Code', runnerId: 'claude-code', processState: 'running',
    transcriptState: 'unrecorded', billingSource: null, structuredChannel,
  }).find((row) => row.id === 'profile').value;
  assert.match(rows('full_access', true), /does not ask before tool calls/);
  assert.equal(rows('project_access', true), 'Project Access');
});

test('a PreToolUse hook deny still blocks under bypassPermissions (recorded probe, 2026-11-28)', () => {
  // Measured with the installed CLI: `claude -p --settings <deny hook> --permission-mode
  // bypassPermissions` ran the hook (it logged its stdin) and the Bash command it denied
  // did not run (no file created). Hooks are independent of the launch flags, so the
  // dcg guard in ~/.claude/settings.json keeps its power to stop a command. A hook "ask"
  // is a permission request and still arrives on the --permission-prompt-tool stdio
  // stream, which Orbit's permission-broker carries to the Needs You path; that flag
  // is unchanged.
  assert.ok(STRUCTURED_MODE_ARGS.includes('--permission-prompt-tool'));
});
