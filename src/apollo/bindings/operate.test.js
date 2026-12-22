// ============================================================
// Orbit — Apollo Operate Bindings tests (Phase 3)
// ============================================================
// Run via: node --test src/apollo/bindings/operate.test.js
//
// Server and git bindings use injectables in tests. No test here invokes
// a real server process, sandbox, or git operation.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { isEnvelope, ok, failedRecoverable } from '../envelope.js';
import { withApolloContext } from '../context-storage.js';
import { BINDINGS } from '../registry.js';

// ── Shared fixtures ─────────────────────────────────────────────────────────

const CTX = { conversationId: 'test-conv-operate', turnId: 'test-turn-operate' };

const MOCK_CONFIG = {
  projects: {
    orbit: {
      path: 'C:/Sivants Projects/orbit',
      display_name: 'Orbit',
      servers: [
        { name: 'dev', command: 'npm start', port: 3000 },
      ],
    },
  },
};

const ALL = ['saveOnboardingChoices', 'setOnboardingPath', 'generateMcpSetupDoc', 'openOrbitFile', 'startServer', 'stopServer', 'createSandboxSession', 'promoteSandbox', 'discardSandbox', 'gitAddCommitPush', 'embedImage'];

let mod;

// Guard runner installed between gitAddCommitPush tests — throws if git is
// invoked outside an explicitly mocked test, preventing test bleed.
const GIT_GUARD = () => { throw new Error('_runGit called unexpectedly outside a mocked test'); };
const SERVER_START_GUARD = () => { throw new Error('_serverStart called unexpectedly outside a mocked test'); };
const SERVER_STOP_GUARD = () => { throw new Error('_serverStop called unexpectedly outside a mocked test'); };
const BUILD_FACTORY_GUARD = () => { throw new Error('_buildRunnerFactory called unexpectedly outside a mocked test'); };
const VERCEL_GUARD = () => { throw new Error('_vercelDeploy called unexpectedly outside a mocked test'); };
const RAILWAY_GUARD = () => { throw new Error('_railwayDeploy called unexpectedly outside a mocked test'); };
const SANDBOX_CREATE_GUARD = () => { throw new Error('_sandboxCreate called unexpectedly outside a mocked test'); };
const SANDBOX_DISCARD_GUARD = () => { throw new Error('_sandboxDiscard called unexpectedly outside a mocked test'); };
const SANDBOX_PROMOTE_GUARD = () => { throw new Error('_sandboxPromote called unexpectedly outside a mocked test'); };

/**
 * Builds a sequenced git mock for gitAddCommitPush. Records every call as
 * { args, cwd }; returns canned output keyed off the git subcommand.
 */
function makeGitMock(opts = {}) {
  const {
    branch = 'feature-branch',
    remote = 'origin',
    commitHash = 'abc1234',
    noRemote = false,
    failAdd = false,
    failCommit = false,
    failPush = false,
    pushError = null,
  } = opts;
  const calls = [];
  const fn = (args, cwd) => {
    if (!Array.isArray(args)) {
      throw new Error(`_runGit must receive an array, got ${typeof args}`);
    }
    calls.push({ args, cwd });
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return `${branch}\n`;
    if (args[0] === 'config') {
      if (noRemote) throw new Error('no upstream configured');
      return `${remote}\n`;
    }
    if (args[0] === 'add') {
      if (failAdd) throw new Error('pathspec did not match any files');
      return '';
    }
    if (args[0] === 'commit') {
      if (failCommit) throw new Error('nothing to commit, working tree clean');
      return '';
    }
    if (args[0] === 'rev-parse' && args[1] === '--short') return `${commitHash}\n`;
    if (args[0] === 'push') {
      if (failPush) throw (pushError || new Error('push failed'));
      return '';
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  };
  fn.calls = calls;
  return fn;
}

// ── Module load ─────────────────────────────────────────────────────────────

test('operate.js module loads without throwing (registry assertion passes)', async () => {
  mod = await import('./operate.js');
  mod._setServerStart(SERVER_START_GUARD);
  mod._setServerStop(SERVER_STOP_GUARD);
  mod._setBuildRunnerFactory(BUILD_FACTORY_GUARD);
  mod._setVercelDeploy(VERCEL_GUARD);
  mod._setRailwayDeploy(RAILWAY_GUARD);
  mod._setSandboxCreate(SANDBOX_CREATE_GUARD);
  mod._setSandboxDiscard(SANDBOX_DISCARD_GUARD);
  mod._setSandboxPromote(SANDBOX_PROMOTE_GUARD);
  // Default test state: no build is active unless a test overrides this.
  mod._setGetActiveBuild(() => null);
  for (const name of ALL) {
    assert.ok(mod[name], `${name} export exists`);
  }
});

test('all Operate exports are functions', async () => {
  const m = await import('./operate.js');
  for (const name of ALL) {
    assert.equal(typeof m[name], 'function', `${name} should be a function`);
  }
});

test('sanitizeOnboardingInput strips tags, truncates, and blocks hard profanity', async () => {
  const m = await import('./operate.js');
  assert.equal(m.sanitizeOnboardingInput('<script>alert(1)</script> neon'), 'alert(1) neon');
  assert.equal(m.sanitizeOnboardingInput('x'.repeat(300)).length, 200);
  assert.equal(m.sanitizeOnboardingInput('fuck pieces'), '[custom]');
});

test('saveOnboardingChoices persists sanitized choices only after all answers exist', async (t) => {
  const m = await import('./operate.js');
  let saved = null;
  m._setSaveConfig((cfg) => { saved = structuredClone(cfg); });
  t.after(() => m._setSaveConfig(() => {}));

  const incomplete = await withApolloContext(CTX, () =>
    m.saveOnboardingChoices({ projects: {} }, { choices: { pieces: 'x' } }));
  assert.equal(incomplete.status, 'failed_recoverable');
  assert.equal(saved, null);

  const cfg = { projects: {} };
  const result = await withApolloContext(CTX, () =>
    m.saveOnboardingChoices(cfg, {
      choices: {
        pieces: 'fuck',
        vibe: '<b>space arcade</b>',
        themeToggle: true,
        celebration: 'x'.repeat(300),
      },
    }));
  assert.equal(result.status, 'ok');
  assert.equal(saved.onboarding.pathChosen, 'guided');
  assert.equal(saved.settings.onboardingPath, 'guided');
  assert.equal(saved.onboarding.userChoices.pieces, '[custom]');
  assert.equal(saved.onboarding.userChoices.vibe, 'space arcade');
  assert.equal(saved.onboarding.userChoices.celebration.length, 200);

  const powerCfg = { projects: {} };
  const powerResult = await withApolloContext(CTX, () =>
    m.saveOnboardingChoices(powerCfg, {
      path: 'power',
      choices: {
        pieces: 'tiles',
        vibe: 'neon arcade',
        themeToggle: false,
        celebration: 'confetti',
      },
    }));
  assert.equal(powerResult.status, 'ok');
  assert.equal(saved.onboarding.pathChosen, 'power');
  assert.equal(saved.settings.onboardingPath, 'power');
});

test('generateMcpSetupDoc fails cleanly when active tunnel URL is missing', async () => {
  const m = await import('./operate.js');
  const result = await withApolloContext(CTX, () =>
    m.generateMcpSetupDoc({ projects: {}, tunnel: { url: null } }, { projectName: 'Orbit' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.match(result.reason, /MCP URL/i);
});

test('openOrbitFile rejects traversal input', async () => {
  const m = await import('./operate.js');
  const result = await withApolloContext(CTX, () =>
    m.openOrbitFile({ projects: {} }, { filename: '../../etc/passwd' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.match(result.reason, /Invalid filename/i);
});

test('setOnboardingPath persists power and guided path choices', async (t) => {
  const m = await import('./operate.js');
  let saved = null;
  m._setSaveConfig((cfg) => { saved = structuredClone(cfg); });
  t.after(() => m._setSaveConfig(() => {}));

  const result = await withApolloContext(CTX, () =>
    m.setOnboardingPath({ projects: {} }, { path: 'power' }));
  assert.equal(result.status, 'ok');
  assert.equal(saved.onboarding.pathChosen, 'power');
  assert.equal(saved.settings.onboardingPath, 'power');
});

// ── Server bindings — live implementation with mocked server runners ─────────

test('startServer(): success starts configured server and returns PID', async (t) => {
  const calls = [];
  mod._setServerStart(async (slug, name, serverConfig) => {
    calls.push({ slug, name, serverConfig });
    return { ok: true, pid: 12345 };
  });
  t.after(() => mod._setServerStart(SERVER_START_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.startServer(MOCK_CONFIG, { projectSlug: 'orbit', serverName: 'dev' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.started, true);
  assert.equal(result.data.pid, 12345);
  assert.equal(result.data.serverName, 'dev');
  assert.ok(result.summary.includes('dev'));
  assert.ok(result.summary.includes('12345'));
  assert.ok(!result.summary.includes('[STUB]'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].slug, 'orbit');
  assert.equal(calls[0].name, 'dev');
  assert.equal(calls[0].serverConfig._projectPath, 'C:/Sivants Projects/orbit');
});

test('startServer() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.startServer(MOCK_CONFIG, { serverName: 'dev' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'));
});

test('startServer() returns failed_recoverable when serverName is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.startServer(MOCK_CONFIG, { projectSlug: 'orbit' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('serverName'));
});

test('startServer() returns failed_recoverable for unknown project', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.startServer(MOCK_CONFIG, { projectSlug: 'nonexistent_xyz', serverName: 'dev' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('nonexistent_xyz'));
});

test('startServer() returns failed_recoverable when server config is not found', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.startServer(MOCK_CONFIG, { projectSlug: 'orbit', serverName: 'api' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('api'));
  assert.ok(result.reason.includes('Servers tab'));
});

test('startServer() returns failed_recoverable when server start fails', async (t) => {
  mod._setServerStart(async () => ({ ok: false, error: 'Port 3000 is already in use' }));
  t.after(() => mod._setServerStart(SERVER_START_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.startServer(MOCK_CONFIG, { projectSlug: 'orbit', serverName: 'dev' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('Port 3000 is already in use'));
});

test('stopServer(): success stops configured server', async (t) => {
  const calls = [];
  mod._setServerStop((slug, name) => {
    calls.push({ slug, name });
    return { ok: true };
  });
  t.after(() => mod._setServerStop(SERVER_STOP_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.stopServer(MOCK_CONFIG, { projectSlug: 'orbit', serverName: 'dev' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.stopped, true);
  assert.equal(result.data.serverName, 'dev');
  assert.ok(result.summary.includes('dev'));
  assert.ok(!result.summary.includes('[STUB]'));
  assert.deepEqual(calls, [{ slug: 'orbit', name: 'dev' }]);
});

test('stopServer() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.stopServer(MOCK_CONFIG, { serverName: 'dev' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'));
});

test('stopServer() returns failed_recoverable when serverName is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.stopServer(MOCK_CONFIG, { projectSlug: 'orbit' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('serverName'));
});

test('stopServer() returns failed_recoverable for unknown project', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.stopServer(MOCK_CONFIG, { projectSlug: 'nonexistent_xyz', serverName: 'dev' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('nonexistent_xyz'));
});

test('stopServer() returns failed_recoverable when server stop fails', async (t) => {
  mod._setServerStop(() => ({ ok: false, error: "Server 'dev' is not running" }));
  t.after(() => mod._setServerStop(SERVER_STOP_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.stopServer(MOCK_CONFIG, { projectSlug: 'orbit', serverName: 'dev' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes("Server 'dev' is not running"));
});

// ── Per-binding required-parameter validation ───────────────────────────────

// ── Sandbox lifecycle bindings — live, delegated to sandbox-lifecycle.js ─────
// Every test mocks via _setSandboxCreate / _setSandboxDiscard / _setSandbox-
// Promote. No test invokes the real lifecycle module, git, or the DB.

// createSandboxSession ───────────────────────────────────────────────────────

test('createSandboxSession(): success returns ok envelope with session', async (t) => {
  mod._setSandboxCreate(async () => ({
    ok: true,
    session: { id: 1, name: 'my-feature', branch: 'sandbox/my-feature', status: 'active' },
  }));
  t.after(() => mod._setSandboxCreate(SANDBOX_CREATE_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.createSandboxSession(MOCK_CONFIG, { projectSlug: 'orbit', name: 'my-feature' }));

  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.session.name, 'my-feature');
  assert.ok(!result.summary.includes('[STUB]'), 'summary has no [STUB] marker');
});

test('createSandboxSession() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.createSandboxSession(MOCK_CONFIG, { name: 'my-feature' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'), 'reason should mention projectSlug');
});

test('createSandboxSession() returns failed_recoverable when name is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.createSandboxSession(MOCK_CONFIG, { projectSlug: 'orbit' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('name'), 'reason should mention name');
});

test('createSandboxSession() returns failed_recoverable when lifecycle reports a conflict', async (t) => {
  mod._setSandboxCreate(async () => ({ ok: false, status: 409, error: 'already exists' }));
  t.after(() => mod._setSandboxCreate(SANDBOX_CREATE_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.createSandboxSession(MOCK_CONFIG, { projectSlug: 'orbit', name: 'my-feature' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('already exists'));
});

// discardSandbox ─────────────────────────────────────────────────────────────

test('discardSandbox(): success returns ok envelope with removed paths', async (t) => {
  mod._setSandboxDiscard(async () => ({
    ok: true,
    session: { id: 1, name: 'my-feature', status: 'discarded' },
    removedPaths: ['/x'],
    removedBranches: ['sandbox/x'],
  }));
  t.after(() => mod._setSandboxDiscard(SANDBOX_DISCARD_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.discardSandbox(MOCK_CONFIG, { projectSlug: 'orbit', sessionId: 1 }));

  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.data.removedPaths, ['/x']);
  assert.ok(!result.summary.includes('[STUB]'), 'summary has no [STUB] marker');
});

test('discardSandbox() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.discardSandbox(MOCK_CONFIG, { sessionId: 1 }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'), 'reason should mention projectSlug');
});

test('discardSandbox() returns failed_recoverable when sessionId is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.discardSandbox(MOCK_CONFIG, { projectSlug: 'orbit' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('sessionId'), 'reason should mention sessionId');
});

test('discardSandbox() returns failed_recoverable when lifecycle blocks discard', async (t) => {
  mod._setSandboxDiscard(async () => ({ ok: false, status: 409, error: 'prompt running' }));
  t.after(() => mod._setSandboxDiscard(SANDBOX_DISCARD_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.discardSandbox(MOCK_CONFIG, { projectSlug: 'orbit', sessionId: 1 }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('prompt running'));
});

// promoteSandbox ─────────────────────────────────────────────────────────────

test('promoteSandbox(): success returns ok envelope mentioning default branch', async (t) => {
  mod._setSandboxPromote(async () => ({
    ok: true,
    session: { id: 1, name: 'my-feature', status: 'promoted' },
    default_branch: 'main',
    live_status_warning: null,
  }));
  t.after(() => mod._setSandboxPromote(SANDBOX_PROMOTE_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.promoteSandbox(MOCK_CONFIG, { projectSlug: 'orbit', sessionId: 1 }));

  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.ok(result.summary.includes('main'), 'summary mentions default branch');
  assert.ok(!result.summary.includes('[STUB]'), 'summary has no [STUB] marker');
});

test('promoteSandbox(): merge conflict returns failed_recoverable mentioning conflict', async (t) => {
  mod._setSandboxPromote(async () => ({
    ok: false,
    conflict: true,
    promoteTmp: '/x',
    error: 'Two versions conflict',
  }));
  t.after(() => mod._setSandboxPromote(SANDBOX_PROMOTE_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.promoteSandbox(MOCK_CONFIG, { projectSlug: 'orbit', sessionId: 1 }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('conflict'), 'reason mentions conflict');
});

test('promoteSandbox() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.promoteSandbox(MOCK_CONFIG, { sessionId: 1 }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'), 'reason should mention projectSlug');
});

test('promoteSandbox() returns failed_recoverable when sessionId is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.promoteSandbox(MOCK_CONFIG, { projectSlug: 'orbit' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('sessionId'), 'reason should mention sessionId');
});

test('promoteSandbox() returns failed_recoverable when lifecycle blocks promote', async (t) => {
  mod._setSandboxPromote(async () => ({ ok: false, status: 409, error: 'not active' }));
  t.after(() => mod._setSandboxPromote(SANDBOX_PROMOTE_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.promoteSandbox(MOCK_CONFIG, { projectSlug: 'orbit', sessionId: 1 }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('not active'));
});

test('gitAddCommitPush() returns failed_recoverable when message is missing', async () => {
  const result = await withApolloContext(CTX, () => mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit' }));
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('message'), 'reason should mention message');
});

// ── gitAddCommitPush — live implementation (prompt #2065) ───────────────────
// Every test here mocks _runGit via _setRunGit. No test invokes real git.

test('gitAddCommitPush(): success path with paths omitted uses add -A', async (t) => {
  const git = makeGitMock({ branch: 'feature-branch', remote: 'origin', commitHash: 'abc1234' });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'commit msg' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.committed, true);
  assert.equal(result.data.pushed, true);
  assert.equal(result.data.commitHash, 'abc1234');
  assert.equal(result.data.branch, 'feature-branch');
  assert.equal(result.data.remote, 'origin');
  assert.ok(result.summary.includes('feature-branch'), 'summary mentions branch');
  assert.ok(result.summary.includes('abc1234'), 'summary mentions commit hash');
  const addCall = git.calls.find(c => c.args[0] === 'add');
  assert.deepEqual(addCall.args, ['add', '-A'], 'add -A when paths omitted');
});

test('gitAddCommitPush(): paths provided uses add -- <paths>', async (t) => {
  const git = makeGitMock();
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm', paths: ['a.js', 'b.js'] }));

  assert.equal(result.status, 'ok');
  const addCall = git.calls.find(c => c.args[0] === 'add');
  assert.deepEqual(addCall.args, ['add', '--', 'a.js', 'b.js']);
  assert.deepEqual(result.data.filesStaged, ['a.js', 'b.js']);
});

test('gitAddCommitPush(): allowProtectedBranch true on main succeeds', async (t) => {
  const git = makeGitMock({ branch: 'main' });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm', allowProtectedBranch: true }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.branch, 'main');
});

test('gitAddCommitPush(): branch main without override is blocked', async (t) => {
  const git = makeGitMock({ branch: 'main' });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('"main"'), 'reason mentions "main"');
  assert.ok(!git.calls.some(c => c.args[0] === 'add'), 'add not called');
  assert.ok(!git.calls.some(c => c.args[0] === 'commit'), 'commit not called');
  assert.ok(!git.calls.some(c => c.args[0] === 'push'), 'push not called');
});

test('gitAddCommitPush(): branch master without override is blocked', async (t) => {
  const git = makeGitMock({ branch: 'master' });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('"master"'), 'reason mentions "master"');
});

test('gitAddCommitPush(): branch feature/foo without override succeeds', async (t) => {
  const git = makeGitMock({ branch: 'feature/foo' });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.branch, 'feature/foo');
});

test('gitAddCommitPush(): git add failure → failed_recoverable, commit/push not called', async (t) => {
  const git = makeGitMock({ failAdd: true });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.summary.includes('Stage step failed'), 'summary says Stage step failed');
  assert.ok(!git.calls.some(c => c.args[0] === 'commit'), 'commit not called');
  assert.ok(!git.calls.some(c => c.args[0] === 'push'), 'push not called');
});

test('gitAddCommitPush(): git commit failure → failed_recoverable, push not called', async (t) => {
  const git = makeGitMock({ failCommit: true });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.summary.includes('Commit step failed'), 'summary says Commit step failed');
  assert.ok(!git.calls.some(c => c.args[0] === 'push'), 'push not called');
});

test('gitAddCommitPush(): git push rejected → failed_recoverable, recovery mentions git pull', async (t) => {
  const pushError = new Error('push rejected');
  pushError.stderr = '! [rejected]  main -> main (non-fast-forward)';
  const git = makeGitMock({ failPush: true, pushError });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.summary.includes('git pull'), 'recovery mentions git pull');
});

test('gitAddCommitPush(): git push non-conflict failure → recovery mentions remote access', async (t) => {
  const pushError = new Error('connection timed out');
  pushError.stderr = 'fatal: unable to access remote: connection timed out';
  const git = makeGitMock({ failPush: true, pushError });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.summary.includes('remote access'), 'recovery mentions remote access');
});

test('gitAddCommitPush(): failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { message: 'm' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'));
});

test('gitAddCommitPush(): failed_recoverable for unknown project', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'nonexistent_xyz', message: 'm' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('nonexistent_xyz'));
});

test('gitAddCommitPush(): no upstream configured falls back to origin', async (t) => {
  const git = makeGitMock({ noRemote: true });
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.remote, 'origin');
});

test('gitAddCommitPush(): all _runGit calls receive arrays, never interpolated strings', async (t) => {
  const git = makeGitMock();
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: 'm', paths: ['x.js'] }));

  assert.ok(git.calls.length > 0, 'git was invoked');
  for (const c of git.calls) {
    assert.ok(Array.isArray(c.args), `every _runGit call uses an array: ${JSON.stringify(c.args)}`);
  }
});

test('gitAddCommitPush(): message with shell metacharacters passed as literal array element', async (t) => {
  const git = makeGitMock();
  mod._setRunGit(git);
  t.after(() => mod._setRunGit(GIT_GUARD));

  const evil = 'fix"; rm -rf / $(whoami) & echo done';
  const result = await withApolloContext(CTX, () =>
    mod.gitAddCommitPush(MOCK_CONFIG, { projectSlug: 'orbit', message: evil }));

  assert.equal(result.status, 'ok');
  const commitCall = git.calls.find(c => c.args[0] === 'commit');
  assert.deepEqual(commitCall.args, ['commit', '-m', evil], 'message is a literal array element, not interpolated');
});

// ── Registry assertions ─────────────────────────────────────────────────────

// ── embedImage ───────────────────────────────────────────────────────────

test('embedImage(): injectable wrapper returns ok envelope when mocked', async (t) => {
  const calls = [];
  mod._setEmbedImage(async (config, p) => {
    calls.push({ config, p });
    return ok(
      { sourcePath: p.sourcePath, targetPath: p.targetPath, projectSlug: p.projectSlug },
      `Copied image to ${p.targetPath} in ${p.projectSlug}`,
    );
  });
  t.after(() => mod._setEmbedImage(mod._embedImageLive));

  const result = await withApolloContext(CTX, () =>
    mod.embedImage(MOCK_CONFIG, {
      projectSlug: 'orbit',
      sourcePath: '/proj/assets/gen/img.png',
      targetPath: 'assets/icons/app.png',
    }));

  assert.equal(result.status, 'ok');
  assert.ok(result.summary.includes('Copied image'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].p.projectSlug, 'orbit');
});

test('embedImage(): injectable wrapper returns failed_recoverable when mocked failure is returned', async (t) => {
  mod._setEmbedImage(async () => failedRecoverable('Source image not found', 'embedImage: source not found'));
  t.after(() => mod._setEmbedImage(mod._embedImageLive));

  const result = await withApolloContext(CTX, () =>
    mod.embedImage(MOCK_CONFIG, {
      projectSlug: 'orbit',
      sourcePath: '/nonexistent.png',
      targetPath: 'assets/icons/app.png',
    }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('Source image not found'));
});

test('embedImage(): live implementation copies source into the project and blocks escape paths', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-embed-'));
  const projectRoot = path.join(tmpRoot, 'project');
  const sourceDir = path.join(tmpRoot, 'source');
  const sourceFile = path.join(sourceDir, 'img.png');
  const targetFile = path.join(projectRoot, 'assets', 'icons', 'app.png');
  const escapeTarget = path.join(tmpRoot, 'escape.png');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(sourceFile, 'png-data');

  try {
    const config = { projects: { orbit: { path: projectRoot } } };

    const copyResult = await mod._embedImageLive(config, {
      projectSlug: 'orbit',
      sourcePath: sourceFile,
      targetPath: 'assets/icons/app.png',
    });

    assert.equal(copyResult.status, 'ok');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'png-data');

    const blockedResult = await mod._embedImageLive(config, {
      projectSlug: 'orbit',
      sourcePath: sourceFile,
      targetPath: escapeTarget,
    });

    assert.equal(blockedResult.status, 'failed_recoverable');
    assert.ok(blockedResult.reason.includes('Target path must be within the project directory'));
    assert.ok(!fs.existsSync(escapeTarget));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('embedImage(): live implementation returns failed_recoverable when source is missing', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-embed-'));
  const projectRoot = path.join(tmpRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });

  try {
    const config = { projects: { orbit: { path: projectRoot } } };
    const result = await mod._embedImageLive(config, {
      projectSlug: 'orbit',
      sourcePath: path.join(tmpRoot, 'missing.png'),
      targetPath: 'assets/icons/app.png',
    });

    assert.equal(result.status, 'failed_recoverable');
    assert.ok(result.reason.includes('Source image not found'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const OPERATE_BINDINGS = [
  'orbit.saveOnboardingChoices', 'orbit.setOnboardingPath',
  'orbit.startServer', 'orbit.stopServer', 'orbit.createSandboxSession',
  'orbit.promoteSandbox', 'orbit.discardSandbox', 'orbit.gitAddCommitPush',
  'orbit.generateMcpSetupDoc', 'orbit.embedImage',
];

test('all 7 Operate binding names are present in BINDINGS registry', () => {
  for (const name of OPERATE_BINDINGS) {
    assert.ok(BINDINGS[name], `Missing registry entry: ${name}`);
  }
});

test('all 7 Operate bindings have tier === "Operate"', () => {
  for (const name of OPERATE_BINDINGS) {
    assert.equal(BINDINGS[name].tier, 'Operate', `${name} should be Operate tier`);
  }
});

test('all 7 Operate bindings have batchable: false', () => {
  for (const name of OPERATE_BINDINGS) {
    assert.equal(BINDINGS[name].batchable, false, `${name} should not be batchable`);
  }
});

test('openFile is a non-batchable Read binding', () => {
  assert.equal(BINDINGS['orbit.openFile'].tier, 'Read');
  assert.equal(BINDINGS['orbit.openFile'].batchable, false);
  assert.equal(BINDINGS['orbit.openFile'].destructive, false);
});

test('promoteSandbox.affectsProduction === true', () => {
  assert.equal(BINDINGS['orbit.promoteSandbox'].affectsProduction, true);
});

test('gitAddCommitPush.affectsProduction === true', () => {
  assert.equal(BINDINGS['orbit.gitAddCommitPush'].affectsProduction, true);
});

test('gitAddCommitPush.destructive === true', () => {
  assert.equal(BINDINGS['orbit.gitAddCommitPush'].destructive, true);
});

test('promoteSandbox, discardSandbox, stopServer are destructive: true', () => {
  assert.equal(BINDINGS['orbit.promoteSandbox'].destructive, true);
  assert.equal(BINDINGS['orbit.discardSandbox'].destructive, true);
  assert.equal(BINDINGS['orbit.stopServer'].destructive, true);
});

test('startServer and createSandboxSession are destructive: false', () => {
  assert.equal(BINDINGS['orbit.startServer'].destructive, false);
  assert.equal(BINDINGS['orbit.createSandboxSession'].destructive, false);
});

// ════════════════════════════════════════════════════════════════════════
// Build tier — triggerBuild / triggerDeploy (prompt #2095)
// Every test mocks via injectables. No test invokes a real BuildRunner,
// vercelDeploy, or railwayDeploy.
// ════════════════════════════════════════════════════════════════════════

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

// Minimal EventEmitter-based BuildRunner mock.
function mockRunner(exitCode = 0, artifactPath = null, throwOnStart = null) {
  const runner = new EventEmitter();
  runner.start = async () => {
    if (throwOnStart) throw throwOnStart;
    await new Promise(r => setTimeout(r, 5));
    runner.emit('exit', exitCode, artifactPath, 100);
  };
  return runner;
}

// Mock runner that emits 'error' with NO 'exit' afterward.
function mockErrorRunner(err) {
  const runner = new EventEmitter();
  runner.start = async () => {
    await new Promise(r => setTimeout(r, 5));
    runner.emit('error', err);
  };
  return runner;
}

// Deploy-tier project configs. Each project carries only the integration
// keys relevant to its scenario.
const DEPLOY_CONFIG = {
  projects: {
    'vercel-proj':  { path: 'C:/x/vercel-proj',  vercelProjectId: 'prj_vercel' },
    'railway-proj': { path: 'C:/x/railway-proj', railwayProjectId: 'rp_1', railwayServiceId: 'rs_1', railwayEnvironmentId: 're_1' },
    'both-proj':    { path: 'C:/x/both-proj',    vercelProjectId: 'prj_both', railwayProjectId: 'rp_2', railwayServiceId: 'rs_2', railwayEnvironmentId: 're_2' },
    'no-deploy':    { path: 'C:/x/no-deploy' },
  },
};

// ── triggerBuild — exports ──────────────────────────────────────────────

test('triggerBuild and triggerDeploy exports exist and are functions', () => {
  assert.equal(typeof mod.triggerBuild, 'function');
  assert.equal(typeof mod.triggerDeploy, 'function');
  assert.equal(typeof mod.getBuildResult, 'function');
});

// ── triggerBuild — Dispatch cutover ─────────────────────────────────────

test('triggerBuild(): valid legacy request refuses with a Dispatch pointer and never constructs a runner', async (t) => {
  let factoryCalls = 0;
  mod._setBuildRunnerFactory(() => { factoryCalls++; return mockRunner(0, null); });
  t.after(() => mod._setBuildRunnerFactory(BUILD_FACTORY_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'orbit', platform: 'android-debug' }));

  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.match(result.reason, /Dispatch/);
  assert.equal(factoryCalls, 0);
});

// ── triggerBuild — validation ───────────────────────────────────────────

test('triggerBuild() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { platform: 'android-debug' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'));
});

test('triggerBuild() returns failed_recoverable when platform is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'orbit' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('platform'));
});

test('triggerBuild() returns failed_recoverable for unknown project', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'nonexistent_xyz', platform: 'android-debug' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('nonexistent_xyz'));
});

test('triggerBuild() returns failed_recoverable for invalid platform', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'orbit', platform: 'windows-exe' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('windows-exe'));
});

test('triggerBuild() sends supported legacy target names to the Dispatch tombstone', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'orbit', platform: 'ios-release' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.match(result.reason, /Dispatch/);
});

test('triggerBuild() tombstone never consults or invokes the legacy runner', async (t) => {
  let factoryCalls = 0;
  mod._setBuildRunnerFactory(() => { factoryCalls++; return mockRunner(); });
  mod._setGetActiveBuild(() => ({ projectSlug: 'orbit' }));
  t.after(() => {
    mod._setBuildRunnerFactory(BUILD_FACTORY_GUARD);
    mod._setGetActiveBuild(() => null);
  });

  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'orbit', platform: 'android-debug' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.match(result.reason, /Dispatch/);
  assert.equal(factoryCalls, 0, 'BuildRunner factory must not be called when a build is active');
});

// ── triggerBuild — terminal-path coverage ───────────────────────────────

test('triggerBuild(): retired error-runner seam cannot be reached', async (t) => {
  let factoryCalls = 0;
  mod._setBuildRunnerFactory(() => { factoryCalls++; return mockErrorRunner(new Error('runner blew up')); });
  t.after(() => mod._setBuildRunnerFactory(BUILD_FACTORY_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'orbit', platform: 'android-debug' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.match(result.reason, /Dispatch/);
  assert.equal(factoryCalls, 0);
});

test('triggerBuild(): retired start-rejection seam cannot be reached', async (t) => {
  let factoryCalls = 0;
  mod._setBuildRunnerFactory(() => { factoryCalls++; return mockRunner(0, null, new Error('start failed')); });
  t.after(() => mod._setBuildRunnerFactory(BUILD_FACTORY_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerBuild(MOCK_CONFIG, { projectSlug: 'orbit', platform: 'android-debug' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.match(result.reason, /Dispatch/);
  assert.equal(factoryCalls, 0);
});

// ── triggerDeploy — Vercel ──────────────────────────────────────────────

test('triggerDeploy(): Vercel success returns ok with provider data', async (t) => {
  mod._setVercelDeploy(async () => ({ success: true, deploymentId: 'dpl_abc', url: 'x.vercel.app', state: 'BUILDING' }));
  t.after(() => mod._setVercelDeploy(VERCEL_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'vercel-proj', target: 'vercel' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.provider, 'vercel');
  assert.equal(result.data.deploymentId, 'dpl_abc');
  assert.equal(result.data.state, 'BUILDING');
  assert.ok(result.summary.includes('dpl_abc'));
  assert.ok(!result.summary.includes('[STUB]'));
});

test('triggerDeploy(): Vercel error result returns failed_recoverable', async (t) => {
  mod._setVercelDeploy(async () => ({ error: 'no_previous_deployment', message: 'No prior deployment found.' }));
  t.after(() => mod._setVercelDeploy(VERCEL_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'vercel-proj', target: 'vercel' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('No prior deployment'));
});

test('triggerDeploy(): Vercel throws returns failed_recoverable', async (t) => {
  mod._setVercelDeploy(async () => { throw new Error('vercel api 500'); });
  t.after(() => mod._setVercelDeploy(VERCEL_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'vercel-proj', target: 'vercel' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('vercel api 500'));
});

// ── triggerDeploy — Railway ─────────────────────────────────────────────

test('triggerDeploy(): Railway success returns ok with provider data', async (t) => {
  mod._setRailwayDeploy(async () => ({ deployed: true, serviceId: 'svc_x', latest: { id: 'd1', status: 'DEPLOYING' } }));
  t.after(() => mod._setRailwayDeploy(RAILWAY_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'railway-proj', target: 'railway' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.provider, 'railway');
  assert.equal(result.data.deployed, true);
  assert.equal(result.data.serviceId, 'svc_x');
  assert.ok(!result.summary.includes('[STUB]'));
});

test('triggerDeploy(): Railway deployed:false returns failed_recoverable', async (t) => {
  mod._setRailwayDeploy(async () => ({ deployed: false }));
  t.after(() => mod._setRailwayDeploy(RAILWAY_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'railway-proj', target: 'railway' }));

  assert.equal(result.status, 'failed_recoverable');
});

test('triggerDeploy(): Railway throws returns failed_recoverable', async (t) => {
  mod._setRailwayDeploy(async () => { throw new Error('railway gql error'); });
  t.after(() => mod._setRailwayDeploy(RAILWAY_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'railway-proj', target: 'railway' }));

  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('railway gql error'));
});

// ── triggerDeploy — validation ──────────────────────────────────────────

test('triggerDeploy() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { target: 'vercel' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'));
});

test('triggerDeploy() returns failed_recoverable when target is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'vercel-proj' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('target'));
});

test('triggerDeploy() returns failed_recoverable for unknown project', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'nonexistent_xyz', target: 'vercel' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('nonexistent_xyz'));
});

test('triggerDeploy() returns failed_recoverable for unknown target', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'vercel-proj', target: 'heroku' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('heroku'));
});

test('triggerDeploy() returns failed_recoverable when vercelProjectId not configured', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'railway-proj', target: 'vercel' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('Vercel'));
});

test('triggerDeploy() returns failed_recoverable when Railway IDs incomplete', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'vercel-proj', target: 'railway' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('Railway'));
});

// ── triggerDeploy — auto resolution ─────────────────────────────────────

test('triggerDeploy(): auto resolves to Vercel when only vercelProjectId configured', async (t) => {
  let vercelCalled = false;
  mod._setVercelDeploy(async () => { vercelCalled = true; return { success: true, deploymentId: 'dpl_auto', url: 'u', state: 'BUILDING' }; });
  t.after(() => mod._setVercelDeploy(VERCEL_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'vercel-proj', target: 'auto' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.provider, 'vercel');
  assert.ok(vercelCalled);
});

test('triggerDeploy(): auto resolves to Railway when only railway IDs configured', async (t) => {
  let railwayCalled = false;
  mod._setRailwayDeploy(async () => { railwayCalled = true; return { deployed: true, serviceId: 'svc_auto', latest: null }; });
  t.after(() => mod._setRailwayDeploy(RAILWAY_GUARD));

  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'railway-proj', target: 'auto' }));

  assert.equal(result.status, 'ok');
  assert.equal(result.data.provider, 'railway');
  assert.ok(railwayCalled);
});

test('triggerDeploy(): auto returns failed_recoverable when neither provider configured', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.triggerDeploy(DEPLOY_CONFIG, { projectSlug: 'no-deploy', target: 'auto' }));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('No deploy provider'));
});

// ── Build-tier registry assertions ──────────────────────────────────────

test('triggerBuild and triggerDeploy have affectsProduction: true', () => {
  assert.equal(BINDINGS['orbit.triggerBuild'].affectsProduction, true);
  assert.equal(BINDINGS['orbit.triggerDeploy'].affectsProduction, true);
});

test('triggerBuild and triggerDeploy have batchable: false', () => {
  assert.equal(BINDINGS['orbit.triggerBuild'].batchable, false);
  assert.equal(BINDINGS['orbit.triggerDeploy'].batchable, false);
});
