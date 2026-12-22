import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { getCodingRunnerDefinition } from '../src/coding-runner-registry.js';
import { resolveHarnessExecutable } from '../src/agent-harness-runtime.js';
import {
  recordedLaunchEnvironment,
  recordingSupportFor,
  runnerReadiness,
  runnerReadinessMessage,
  structuredModeSupportFor,
} from '../src/agent-sessions/recorded-outcomes.js';

const PROVED_RUNNERS = ['codex', 'grok', 'opencode', 'antigravity'];

test('each proved runner resolves its own configured executable and never Claude', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-runner-launch-7125-'));
  try {
    for (const runnerId of PROVED_RUNNERS) {
      const definition = getCodingRunnerDefinition(runnerId);
      assert.ok(definition, `${runnerId} registry definition`);
      const executable = join(root, `${runnerId}.fixture`);
      writeFileSync(executable, 'fixture executable');
      const resolved = await resolveHarnessExecutable(definition, {
        configuredPath: executable,
        platform: process.platform,
      });
      assert.equal(resolved.command, executable, `${runnerId} command comes from its definition`);
      assert.notEqual(resolved.command, getCodingRunnerDefinition('claude').executableNames[0]);
      // #7150: a runner with committed ACP frames DOES get a conversation surface. What
      // this test is about is the executable, and the claim that still has to hold for
      // every runner is that it never inherits Claude's invocation.
      const support = structuredModeSupportFor(runnerId);
      assert.notEqual(support.transport, 'stream-json', `${runnerId} must not use Claude's protocol`);
      // #7641 widened the escape the #7150 note above describes: a runner may now reach a
      // conversation over a SECOND measured protocol (`codex app-server`) as well as ACP.
      // The claim under test is unchanged — the transport must be one Orbit measured for
      // THIS runner, never Claude's.
      if (support.supported) assert.ok(['acp', 'codex-app-server'].includes(support.transport),
        `${runnerId} must use a protocol measured for it, not an inherited one`);
      const launch = recordedLaunchEnvironment({ orbitDir: root, runnerId, baseEnv: {} });
      assert.ok(launch.env, `${runnerId} receives the recorded launch environment`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readiness and recording fixtures preserve the proved/unproved split', () => {
  const readiness = runnerReadiness();
  assert.deepEqual(
    readiness.map(candidate => candidate.runnerId),
    ['claude', 'codex', 'antigravity', 'grok', 'opencode'],
    'Agent Sessions exposes Claude plus the four supported non-Claude runners',
  );
  assert.equal(readiness.some(candidate => candidate.runnerId === 'codewhale'), false);
  for (const runnerId of PROVED_RUNNERS) {
    const entry = readiness.find(candidate => candidate.runnerId === runnerId);
    assert.equal(entry?.launchable, true, `${runnerId} is launchable`);
    assert.equal(recordingSupportFor(runnerId).supported, false, `${runnerId} is never recorded`);
  }
  assert.equal(runnerReadinessMessage('codewhale'), null);
  assert.equal(structuredModeSupportFor('codewhale').reason, 'structured-mode-unmeasured-for-runner');
});

test('Claude model launch keeps --model while non-Claude structured flags stay out of PTY launches', () => {
  const runtime = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');
  assert.match(runtime, /const modelArgs = requestedModel && !hasModelFlag\(args\)\s*\n\s*\? \[\.\.\.args, '--model', requestedModel\]/);
  assert.match(runtime, /const launchEnv = recordedLaunchEnvironment\(\{[\s\S]*runnerId: agentId/);
  // #7150 split this one expression in two. The Claude half is unchanged: its measured
  // flags EXTEND the ordinary launch args, so a chosen `--model` survives. An ACP
  // runner's invocation REPLACES them, because `acp` is a subcommand and a `--model`
  // after it is not one of its flags. Both halves are asserted so neither can quietly
  // become the other.
  assert.match(runtime, /structuredSupport\.excludesModelArgs === true/);
  assert.match(runtime, /\[\.\.\.withoutModelFlags\(args\), \.\.\.structuredSupport\.args\]/);
  assert.match(runtime, /\[\.\.\.modelArgs, \.\.\.structuredSupport\.args\]/);
  // And the behaviour behind the text: only Claude's support extends.
  assert.equal(structuredModeSupportFor('claude-code').excludesModelArgs, undefined);
  assert.equal(structuredModeSupportFor('opencode').excludesModelArgs, true);
});

test('renderer carries the chosen runner and model, and uses the same refusal and recording copy', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /agentId: String\(_apolloAgentSessionState\.selectedAgent \|\| 'claude-code'\)/);
  // The sentinel that means "no --model flag at all" (AGENT_DEFAULT_MODEL_ID in
  // runner-model-catalog.js) must never be forwarded to the CLI as a literal model id.
  // The launch id is the model the sheet displays, and Agent default is omitted.
  assert.match(dashboard, /const modelId = _apolloAgentSessionLaunchModelId\(/);
  assert.match(dashboard, /displayed === '__agent_default'/);
  assert.match(dashboard, /This Session will not be recorded: recording is not yet proved for \$\{selectedAgent\.label\}\./);
  assert.match(dashboard, /agent\.launchReason \|\|/);
  assert.match(dashboard, /session\.agentId \|\| session\.agentLabel/);
});
