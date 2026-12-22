// Onboarding prompt #1 — "Launch Pirate Ship with captains hat" — failed in 0
// seconds on a tester's Windows machine with:
//
//   Provider authentication unavailable: C:\Users\sample-user\.claude\.credentials.json (absent).
//
// That prompt is the guided Qubic themed build: a deterministic server-side CSS
// merge that uses no coding agent and no model. The chain, confirmed in
// src/spawn/spawn-claude-code.js:
//
//   1. the pre-spawn provider credential gate (#7064) ran with only two
//      exemptions — a release-gate runner, and entry_type === 'build';
//   2. a themed build is entry_type 'prompt', so the gate ran;
//   3. with no model and no provider tag, resolveNativeHarnessRoute defaults
//      provider 'anthropic' -> runner 'claude';
//   4. inspectLaunchCredential (src/provider-launch-failure.js) reports the
//      absent ~/.claude/.credentials.json and the gate returns
//      { failed: true, reason: 'auth' };
//   5. the #1258 themed-build fast-path ~1500 lines below — whose own comment
//      says it "MUST run before any model/complexity/provider routing" — was
//      never reached.
//
// Every developer machine has that credential, so the gate passes there. It only
// bites a machine with no agent configured, which is every genuine first-run
// user, at the first prompt onboarding queues.
//
// The fix is one predicate — src/agentless-dispatch.js — consulted before any
// runner selection, credential inspection, or harness routing. This test drives
// the real gate: the anchored region is extracted verbatim from
// src/spawn/spawn-claude-code.js (that file is 8k lines and its impl is a
// closure over ~200 injected dependencies, so the gate is exercised through its
// anchor, same technique as tests/apollo-onboarding-build-settlement-gate.test.mjs).
// Against the pre-change source the anchor does not exist and extraction fails,
// which is itself the regression signal.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SPAWN_PATH = join(ROOT, 'src', 'spawn', 'spawn-claude-code.js');
const SERVER_PATH = join(ROOT, 'src', 'server.js');
const PREDICATE_PATH = join(ROOT, 'src', 'agentless-dispatch.js');
// #7571 — the anchored gate now reads `prompts.model` through the shared
// model-column authority, so the extracted module needs that import beside the
// predicate. It is the real module, never a stub: the rule under test is the
// rule production runs.
const MODEL_COLUMN_AUTHORITY_PATH = join(ROOT, 'src', 'model-column-authority.js');

const BEGIN = '// [orbit-test-anchor: agentless-credential-gate]';
const END = '// [/orbit-test-anchor: agentless-credential-gate]';

const spawnSource = readFileSync(SPAWN_PATH, 'utf8');
const serverSource = readFileSync(SERVER_PATH, 'utf8');

// A naive substring search over this repo matches explanatory comments and has
// produced false "the code does X" results repeatedly. Every source assertion
// below runs against comment-stripped text.
function stripLineComments(source) {
  return source
    .split('\n')
    .map((line) => {
      if (line.trim().startsWith('//')) return '';
      // Only strip a trailing comment when the line carries no quoting that a
      // '//' could legitimately live inside.
      if (/['"`\\]/.test(line)) return line;
      const at = line.indexOf('//');
      return at === -1 ? line : line.slice(0, at);
    })
    .join('\n');
}

const spawnCode = stripLineComments(spawnSource);
const serverCode = stripLineComments(serverSource);

function extractGate() {
  const start = spawnSource.indexOf(BEGIN);
  const end = spawnSource.indexOf(END);
  assert.ok(
    start !== -1 && end > start,
    'src/spawn/spawn-claude-code.js must expose the agentless-credential-gate anchored region (resolveLaunchCredentialGate)',
  );
  const body = spawnSource.slice(start + BEGIN.length, end);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-agentless-gate-'));
  const file = join(dir, 'agentless-credential-gate.mjs');
  writeFileSync(
    file,
    `import { classifyRowDispatch } from ${JSON.stringify(pathToFileURL(PREDICATE_PATH).href)};\n`
    + `import { operatorModelColumn } from ${JSON.stringify(pathToFileURL(MODEL_COLUMN_AUTHORITY_PATH).href)};\n${body}\n`,
    'utf8',
  );
  return import(pathToFileURL(file).href);
}

const { resolveLaunchCredentialGate } = await extractGate();
const { classifyRowDispatch, rowRequiresCodingAgent } = await import(pathToFileURL(PREDICATE_PATH).href);

// ── The tester's machine: no Claude credential anywhere ─────────────────────

// The real detectors, so the row shapes under test are the real row shapes.
const { isQubicThemeBuild } = await import(pathToFileURL(join(ROOT, 'src', 'qubic-theme.js')).href);

// _parseOnboardingAction lives inside the createApp closure in src/server.js;
// this is that function verbatim (src/server.js ~56340) over the same titles.
const ONBOARDING_ACTION_TITLES = { 'embed-pieces': 1, 'embed-app': 1, 'unlock-worlds': 1 };
function parseOnboardingAction(content) {
  try {
    const p = typeof content === 'string' ? JSON.parse(content) : content;
    const a = p && typeof p.onboardingAction === 'string' ? p.onboardingAction : null;
    return a && ONBOARDING_ACTION_TITLES[a] ? a : null;
  } catch { return null; }
}

// The tester's onboarding prompt #1 payload shape: a themed build queued with no
// model, no provider tag, no complexity tag.
const PIRATE_SHIP_ROW = {
  id: 1,
  project: 'qubic',
  entry_type: 'prompt',
  model: null,
  metadata: '{"onboardingQubicBuild":true}',
  content: JSON.stringify({
    project: 'qubic',
    theme: { bg: '#0b1e2d', p1_color: '#e8c26a', mark_p1: '🏴‍☠️', description: 'Pirate Ship with captains hat' },
  }),
};

const NORMAL_AGENT_ROW = {
  id: 2,
  project: 'qubic',
  entry_type: 'prompt',
  model: null,
  metadata: '{}',
  content: 'Add a scoreboard to the Qubic board and commit it.',
};

function harness({ credentialPresent = false } = {}) {
  const calls = [];
  const record = (name) => calls.push(name);
  return {
    calls,
    deps: {
      slug: 'qubic',
      projectRoot: '/tmp/qubic',
      projectConfig: { settings: {} },
      config: { modelTiers: { medium: {} } },
      releaseGateRunner: null,
      isQubicThemeBuild,
      parseOnboardingAction,
      getSecret: () => { record('getSecret'); return null; },
      deepseekVaultService: 'deepseek',
      parseContentTagFull: () => { record('parseContentTagFull'); return {}; },
      parseComplexityLevel: () => { record('parseComplexityLevel'); return 'medium'; },
      resolveValidatedTierModel: () => { record('resolveValidatedTierModel'); return { allowed: false }; },
      resolveNativeHarnessRoute: () => {
        record('resolveNativeHarnessRoute');
        // No model, no tag -> provider 'anthropic' -> runner 'claude'.
        return { runner: 'claude', provider: 'anthropic' };
      },
      providerForModelStrict: () => null,
      modelBoundProviders: new Set(),
      resolveProviderFromModel: () => 'anthropic',
      resolveRunnerForProvider: () => 'claude',
      resolveHarnessRoute: async () => { record('resolveHarnessRoute'); return { ok: true, harnessId: 'claude' }; },
      providerCredentialPreflight: async (_slug, _row, opts) => {
        record(`providerCredentialPreflight:${opts.runner}`);
        if (credentialPresent) return { ok: true, env: { CLAUDE_CONFIG_DIR: '/x' } };
        return {
          ok: false,
          failureClass: 'auth',
          message: 'Provider authentication unavailable: C:\\Users\\sample-user\\.claude\\.credentials.json (absent).',
        };
      },
    },
  };
}

// ── The exact live failure ──────────────────────────────────────────────────

test('the Qubic themed build dispatches with no credential inspection and no runner or harness resolution', async () => {
  const h = harness({ credentialPresent: false });
  const gate = await resolveLaunchCredentialGate({ row: PIRATE_SHIP_ROW, ...h.deps });

  assert.equal(gate.ok, true, 'onboarding prompt #1 must not fail on a machine with no Claude credential');
  assert.equal(gate.skipped, true);
  assert.equal(gate.executor, 'qubic-themed-build');
  assert.equal(gate.env, null);

  assert.deepEqual(h.calls, [], 'the deterministic themed build must inspect no credential and resolve no runner, harness, tier or model');
});

test('the predicate is consulted BEFORE runner selection — routing that throws is never reached', async () => {
  // Ordering is precisely what regressed, so assert it structurally: if any
  // runner/harness/credential resolution ran before the predicate, this throws.
  const h = harness();
  h.deps.resolveNativeHarnessRoute = () => { throw new Error('runner selection must not run for an agentless row'); };
  h.deps.resolveHarnessRoute = async () => { throw new Error('harness routing must not run for an agentless row'); };
  h.deps.parseContentTagFull = () => { throw new Error('tier resolution must not run for an agentless row'); };
  h.deps.providerCredentialPreflight = async () => { throw new Error('credential inspection must not run for an agentless row'); };

  const gate = await resolveLaunchCredentialGate({ row: PIRATE_SHIP_ROW, ...h.deps });
  assert.equal(gate.ok, true);
  assert.equal(gate.skipped, true);
});

test('for an agent-backed row the predicate still runs first, then routing, then the credential inspection', async () => {
  const h = harness({ credentialPresent: true });
  await resolveLaunchCredentialGate({ row: NORMAL_AGENT_ROW, ...h.deps });
  const route = h.calls.indexOf('resolveNativeHarnessRoute');
  const preflight = h.calls.findIndex(c => c.startsWith('providerCredentialPreflight'));
  assert.ok(route !== -1 && preflight !== -1, `expected routing and preflight, got ${JSON.stringify(h.calls)}`);
  assert.ok(route < preflight, 'the credential inspection must follow runner selection');
});

// ── The gate stays intact for runs that genuinely spawn an agent ────────────

test('a normal agent-backed row on the SAME credential-less machine still fails the credential gate', async () => {
  const h = harness({ credentialPresent: false });
  const gate = await resolveLaunchCredentialGate({ row: NORMAL_AGENT_ROW, ...h.deps });

  assert.equal(gate.ok, false, 'a real Claude run on an unauthenticated machine must still fail early');
  assert.equal(gate.skipped, false);
  assert.equal(gate.executor, 'agent');
  assert.ok(h.calls.includes('providerCredentialPreflight:claude'), `expected the claude credential inspection, got ${JSON.stringify(h.calls)}`);
});

test('an authenticated machine passes the gate and carries the spawn env through', async () => {
  const h = harness({ credentialPresent: true });
  const gate = await resolveLaunchCredentialGate({ row: NORMAL_AGENT_ROW, ...h.deps });
  assert.equal(gate.ok, true);
  assert.equal(gate.skipped, false);
  assert.deepEqual(gate.env, { CLAUDE_CONFIG_DIR: '/x' });
  assert.equal(gate.runner, 'claude');
});

test('a release-gate runner is still exempt, and without inspecting a credential', async () => {
  const h = harness({ credentialPresent: false });
  h.deps.releaseGateRunner = { configDir: '/tmp/gate' };
  const gate = await resolveLaunchCredentialGate({ row: NORMAL_AGENT_ROW, ...h.deps });
  assert.equal(gate.ok, true);
  assert.equal(gate.executor, 'release-gate-runner');
  assert.deepEqual(h.calls, []);
});

// ── The predicate itself: every agentless dispatch path in the spawn file ───

test('classifyRowDispatch covers every agentless executor and nothing else', () => {
  const deps = { isQubicThemeBuild, parseOnboardingAction };
  const agentless = (row) => classifyRowDispatch({ ...row }, deps);

  assert.equal(agentless(PIRATE_SHIP_ROW).executor, 'qubic-themed-build');
  // Flat theme payload (the shape onboarding actually queues for some worlds).
  assert.equal(agentless({ ...PIRATE_SHIP_ROW, content: '{"bg":"#000","p1_color":"#fff"}' }).executor, 'qubic-themed-build');

  for (const action of ['embed-pieces', 'embed-app', 'unlock-worlds']) {
    const c = agentless({ project: 'qubic', entry_type: 'prompt', content: JSON.stringify({ onboardingAction: action }) });
    assert.equal(c.requiresCodingAgent, false, `${action} runs a deterministic handler, no agent`);
    assert.equal(c.executor, 'qubic-onboarding-action');
  }

  assert.equal(agentless({ project: 'qubic', entry_type: 'build', content: 'ship it' }).executor, 'fastlane-build');
  for (const type of ['file_write', 'file_delete']) {
    assert.equal(agentless({ project: 'orbit', entry_type: 'prompt', metadata: { type }, content: 'x' }).requiresCodingAgent, false);
  }

  // An ordinary prompt — including one whose content merely mentions a theme —
  // must still be treated as agent-backed.
  assert.equal(rowRequiresCodingAgent(NORMAL_AGENT_ROW, deps), true);
  assert.equal(rowRequiresCodingAgent({ project: 'qubic', entry_type: 'prompt', content: '{"prompt":"make a pirate theme","bg":"#000","p1_color":"#fff"}' }, deps), true);
  // A themed payload for a project other than qubic has no themed-build executor.
  assert.equal(rowRequiresCodingAgent({ project: 'orbit', entry_type: 'prompt', content: PIRATE_SHIP_ROW.content }, deps), true);
  // Missing detectors must never be read as "agentless".
  assert.equal(rowRequiresCodingAgent(PIRATE_SHIP_ROW, {}), true);
});

// ── Wiring that cannot be extracted, asserted against comment-stripped source ─

test('the credential gate no longer carries its own entry_type exemption', () => {
  assert.ok(
    !/preClaimRow\.entry_type !== 'build'\s*\n?\s*&&\s*typeof dependencies\.providerCredentialPreflight/.test(spawnCode),
    'the two-clause credential-gate condition must be replaced by the predicate',
  );
  assert.ok(spawnCode.includes('resolveLaunchCredentialGate({'), 'the launch path must call the anchored gate');
});

test('inside the gate, classifyRowDispatch precedes every routing and credential call', () => {
  const start = spawnCode.indexOf('export async function resolveLaunchCredentialGate');
  assert.ok(start !== -1);
  const body = spawnCode.slice(start, spawnCode.indexOf('\n}\n', start));
  const classify = body.indexOf('classifyRowDispatch(');
  assert.ok(classify !== -1, 'the gate must consult the predicate');
  for (const later of ['parseContentTagFull(', 'resolveRoute(', 'resolveHarness(', 'providerCredentialPreflight(']) {
    const at = body.indexOf(later);
    assert.ok(at !== -1, `expected ${later} inside the gate`);
    assert.ok(classify < at, `${later} must not run before the agentless predicate`);
  }
});

test('the harness preflight (#6449) is gated by the same predicate, not by entry_type', () => {
  assert.ok(spawnCode.includes('if (preClaimRow?.id && _rowRequiresCodingAgent) {'),
    'the pre-claim agent-harness preflight must be gated by the predicate');
  assert.ok(!spawnCode.includes("preClaimRow.entry_type !== 'build'"),
    "no launch gate should still carry a bare entry_type !== 'build' exemption");
});

test('the release gate and the launch path share one predicate', () => {
  assert.ok(/releaseGateAcceptsQueueEntry:\s*\(entry\)\s*=>\s*rowRequiresCodingAgent\(/.test(serverCode),
    'releaseGateAcceptsQueueEntry must delegate to the shared predicate');
  assert.ok(serverCode.includes("from './agentless-dispatch.js'"), 'src/server.js must import the shared predicate');
  assert.ok(spawnCode.includes("from '../agentless-dispatch.js'"), 'the spawn path must import the shared predicate');
});
