// #7179a — the MCP transport/dispatch boundary, not just the helpers.
//
// Every call below goes through the real executeMcpTool dispatcher returned by
// mountMcpServer, with a real git repository and real session worktrees. The
// original failure is reproduced first: repeated calls under fresh transport
// session ids used to provision a worktree each time and answer with a
// provisioning instruction instead of the requested handler's result.

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = mkdtempSync(join(tmpdir(), 'orbit-ws-dispatch-'));
const orbitConfigDir = join(root, 'orbit-config');
const projectRoot = join(root, 'project');
const otherProjectRoot = join(root, 'other-project');
const project = 'orbit-ws-dispatch';
const otherProject = 'orbit-ws-dispatch-other';

mkdirSync(orbitConfigDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;
process.env.ORBIT_COMPLETION_REGISTRATION_ENABLED = '1';
process.env.ORBIT_COMPLETION_REGISTRATION_PROJECTS = '*';

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (args) => execFileSync('git', ['-c', `core.hooksPath=${join(dir, '.test-hooks')}`, ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  git(['init', '-b', 'master']);
  git(['config', 'user.email', 'dispatch-test@example.com']);
  git(['config', 'user.name', 'Dispatch Test']);
  git(['config', 'commit.gpgsign', 'false']);
  // Keep the temporary repository hermetic when the host has a Git template
  // with project hooks that are intentionally absent from this fixture.
  mkdirSync(join(dir, '.test-hooks'), { recursive: true });
  git(['config', 'core.hooksPath', '.test-hooks']);
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  writeFileSync(join(dir, 'src', 'seed.js'), '// seed\n', 'utf8');
  writeFileSync(join(dir, 'node_modules', '.linked-dependency-proof'), 'canonical dependency tree\n', 'utf8');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.worktrees/\n', 'utf8');
  writeFileSync(join(dir, 'COMPLETION_LOG.md'), '# Completion Log\n', 'utf8');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }, null, 2), 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
}

initRepo(projectRoot);
initRepo(otherProjectRoot);

const projects = {
  [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', settings: {}, gitPublish: { mode: 'disabled' } },
  [otherProject]: { path: otherProjectRoot, completion_log: 'COMPLETION_LOG.md', settings: {}, gitPublish: { mode: 'disabled' } },
};
writeFileSync(join(orbitConfigDir, 'config.json'), JSON.stringify({ settings: {}, projects }, null, 2), 'utf8');

const queue = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { managedWorktreeRoots } = await import('../src/managed-worktree-locations.js');
await queue.initQueue();
const shellCalls = [];
const inlineNodeVaultSecret = ['inline', 'node', 'vault', 'secret', '983741'].join('-');
const inlineNodeVault = {
  secrets: {
    'inline-node-test': { service: 'inline-node-test', key: inlineNodeVaultSecret },
  },
};

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

const config = { settings: {}, projects };
const { executeMcpTool } = mountMcpServer({
  app: noopApp(),
  config,
  pkg: { version: '0.0.0-test' },
  _qaRegistry: {},
  _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {},
  spawnClaudeCode: () => {},
  activeCodeProcesses: new Map(),
  killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {},
  getSpawnEnv: () => ({}),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }),
  _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false,
  _isPromptLabelTaken: () => false,
  _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null,
  memtraceProxy: null,
  callSivants: async () => ({}),
  callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}),
  computePrimaryIsDeepSeek: () => false,
  parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'dispatch-test-node',
  isLocalhost: () => true,
  enrichWithColor: (value) => value,
  getProjectColor: () => null,
  applyPromptNumberToContent: (content) => content,
  detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}),
  getClaudePath: () => null,
  getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: (settings) => settings || {},
  promptReviewTierForComplexity: () => 'low',
  LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1,
  reserveNextPromptNumber: () => 1,
  executeShellExec: async (command, cwd, options = {}) => {
    shellCalls.push({ command, cwd, options });
    return {
      ok: true,
      cwd,
      stdout: command.includes('process.env.X') ? String(Boolean(options.env?.X)) : '',
      stderr: options.env?.X || '',
    };
  },
  getSecret: (service) => (service === 'inline-node-test' ? inlineNodeVaultSecret : null),
  loadVault: () => inlineNodeVault,
  setQueuePauseState: () => {},
  deployFns: {},
  notifyFns: {},
  requireDestructiveOpApproval: async () => ({ approved: false }),
  uiActionQueue: new Map(),
});

test.after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

function parse(result) {
  const text = result?.content?.[0]?.text;
  assert.equal(typeof text, 'string');
  try { return JSON.parse(text); }
  catch { return { _text: text }; }
}

/** Each call arrives on a brand-new transport session id, as a reconnect does. */
let transportCounter = 0;
function freshTransport() {
  transportCounter += 1;
  return { mcpSessionId: `transport-${transportCounter}-${randomUUID()}`, isSocketLocal: true };
}

function authenticatedConversation(sessionId = `conversation-${randomUUID()}`, tokenId = 'token-auto-binding') {
  return {
    mcpSessionId: sessionId,
    authenticatedTokenId: tokenId,
    authorization: { authority: 'operator', credentialKind: 'local-token', accountId: null, requestedProject: null, reason: 'valid operator token' },
    isSocketLocal: true,
  };
}

function logicalTask(taskId, tokenId = 'token-auto-binding') {
  return { ...authenticatedConversation(undefined, tokenId), logicalTaskId: taskId };
}

function sessionWorktrees(dir = projectRoot) {
  return managedWorktreeRoots(dir).flatMap(root => {
    const sessionsRoot = join(root, 'sessions');
    if (!existsSync(sessionsRoot)) return [];
    return readdirSync(sessionsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => entry.name);
  }).sort();
}

test('#7930 inline node evaluation is passed only to an authenticated bound workspace', async () => {
  shellCalls.length = 0;
  const operator = authenticatedConversation(undefined, 'inline-node-operator');
  const started = parse(await executeMcpTool(
    'orbit_start_worktree_session',
    { project, task: 'inline-node' },
    operator,
  ));
  assert.ok(started.working_session, JSON.stringify(started));

  const inSession = parse(await executeMcpTool(
    'orbit_exec_shell',
    {
      project,
      working_session: started.working_session,
      command: 'node -e "console.log(!!process.env.X)"',
      vaultEnv: { X: 'inline-node-test' },
    },
    authenticatedConversation(undefined, 'inline-node-operator'),
  ));
  assert.equal(inSession.error, undefined, JSON.stringify(inSession));
  assert.equal(shellCalls.at(-1).cwd, started.working_directory);
  assert.equal(shellCalls.at(-1).options.allowInlineNode, true);
  assert.equal(inSession.stdout, 'true');
  assert.equal(inSession.stderr, '[VAULT:inline-node-test]');
  assert.equal(JSON.stringify(inSession).includes(inlineNodeVaultSecret), false);

  const beforeRejected = shellCalls.length;
  const canonical = await executeMcpTool(
    'orbit_exec_shell',
    {
      project,
      working_session: started.working_session,
      cwd: projectRoot,
      command: 'node -e "console.log(1)"',
    },
    authenticatedConversation(undefined, 'inline-node-operator'),
  );
  assert.equal(canonical.isError, true);
  assert.equal(parse(canonical).error, 'working_session_path_outside_workspace');
  assert.equal(shellCalls.length, beforeRejected, 'canonical checkout must not execute inline node');

  const unauthenticated = await executeMcpTool(
    'orbit_exec_shell',
    { project, command: 'node -e "console.log(1)"' },
    freshTransport(),
  );
  assert.equal(shellCalls.at(-1).options.allowInlineNode, false, 'the executor must still reject inline node without an authenticated opt-in session');

  await executeMcpTool(
    'orbit_end_worktree_session',
    { project, working_session: started.working_session },
    authenticatedConversation(undefined, 'inline-node-operator'),
  );
});

const fixtureGit = (cwd, args) => execFileSync('git', ['-c', 'core.hooksPath=.no-hooks', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

test('#7008 finish is reachable through the authenticated connector and refuses a foreign session', async () => {
  const owner = authenticatedConversation(undefined, 'finish-7008-owner');
  const started = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'finish-7008' }, owner));
  const path = 'src/finish-owned.js';
  writeFileSync(join(started.working_directory, path), '// owned finish candidate\n');
  const args = { project, working_session: started.working_session, paths: [path], message: '[Fixture] Prompt #7008 — finish' };
  const foreign = await executeMcpTool('orbit_finish_worktree_session', args, authenticatedConversation(undefined, 'finish-7008-foreign'));
  assert.equal(foreign.isError, true);
  const missing = await executeMcpTool('orbit_finish_worktree_session', { ...args, working_session: '' }, owner);
  assert.equal(missing.isError, true);
  const preview = parse(await executeMcpTool('orbit_finish_worktree_session', args, owner));
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.hasChanges, true);
  const origin = join(root, 'finish-7008-origin.git');
  fixtureGit(root, ['init', '--bare', '-b', 'master', origin]);
  fixtureGit(projectRoot, ['remote', 'add', 'finish-7008', origin]);
  fixtureGit(projectRoot, ['push', 'finish-7008', 'master']);
  const oldPolicy = projects[project].gitPublish;
  projects[project].gitPublish = { mode: 'push-upstream', remote: 'finish-7008', branch: 'master' };
  try {
    const result = parse(await executeMcpTool('orbit_finish_worktree_session', { ...args, mode: 'finish', expected_head: preview.head }, owner));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(fixtureGit(origin, ['show', `master:${path}`]), '// owned finish candidate');
    assert.equal(result.completionRegistered, false);
  } finally {
    projects[project].gitPublish = oldPolicy;
    await executeMcpTool('orbit_end_worktree_session', { project, working_session: started.working_session }, owner);
  }
});

function canonicalShippedCommit(label, file) {
  writeFileSync(join(projectRoot, 'src', file), `// ${label}\n`, 'utf8');
  fixtureGit(projectRoot, ['add', join('src', file)]);
  fixtureGit(projectRoot, ['commit', '-m', `[Fixture] Prompt #${label} — unrelated completion`]);
  return fixtureGit(projectRoot, ['rev-parse', 'HEAD']);
}

test('2026-10-06 a completion from another conversation of the same principal never finalizes a live session', async () => {
  const tokenId = 'token-shared-principal-incident';
  const started = parse(await executeMcpTool(
    'orbit_start_worktree_session',
    { project, task: 'live external work' },
    authenticatedConversation(undefined, tokenId),
  ));
  assert.equal(started.automatically_bound, undefined, JSON.stringify(started));
  const workspace = started.working_directory;
  writeFileSync(join(workspace, 'src', 'live-committed.js'), '// committed, not pushed\n', 'utf8');
  fixtureGit(workspace, ['add', 'src/live-committed.js']);
  fixtureGit(workspace, ['commit', '-m', '[Fixture] live session work']);
  const liveHead = fixtureGit(workspace, ['rev-parse', 'HEAD']);
  writeFileSync(join(workspace, 'src', 'in-progress.js'), '// uncommitted\n', 'utf8');

  for (const [label, file] of [['98034', 'unrelated-a.js'], ['98035', 'unrelated-b.js']]) {
    const commit = canonicalShippedCommit(label, file);
    const completed = parse(await executeMcpTool('orbit_register_completion', {
      project,
      prompt_label: label,
      status: 'Shipped',
      summary: 'Unrelated completion registered by another conversation.',
      commit_hash: commit,
      ...(label === '98035' ? { working_session: started.working_session } : {}),
    }, authenticatedConversation(undefined, tokenId)));
    assert.equal(completed.error, undefined, JSON.stringify(completed));
    assert.equal(completed.automatic_workspace_finalization, undefined, `no workspace is finalized without proof (${label})`);
  }

  assert.equal(existsSync(workspace), true, 'the live session worktree still exists');
  assert.equal(readFileSync(join(workspace, 'src', 'live-committed.js'), 'utf8'), '// committed, not pushed\n');
  assert.equal(readFileSync(join(workspace, 'src', 'in-progress.js'), 'utf8'), '// uncommitted\n');
  assert.equal(readFileSync(join(workspace, 'src', 'seed.js'), 'utf8').trim(), '// seed');
  assert.equal(fixtureGit(workspace, ['rev-parse', 'HEAD']), liveHead);
  const resumed = parse(await executeMcpTool(
    'orbit_resume_worktree_session',
    { project, working_session: started.working_session },
    authenticatedConversation(undefined, tokenId),
  ));
  assert.equal(resumed.resumed, true, 'the session is still active for its owner');
  // The id-less principal fallback of an ordinary end call is the owner's own
  // explicit act and is out of scope here; end by handle for cleanup.
  const ended = parse(await executeMcpTool(
    'orbit_end_worktree_session',
    { project, working_session: started.working_session },
    authenticatedConversation(undefined, tokenId),
  ));
  assert.equal(ended.ok, true, JSON.stringify(ended));
});

test('#7179a QA stress: one working session across 24 fresh transport ids is one worktree that runs the real handlers', async () => {
  const started = parse(await executeMcpTool(
    'orbit_start_worktree_session',
    { project, task: 'stress-24-reconnects' },
    freshTransport(),
  ));
  assert.match(started.working_session, /^ows_/);
  assert.ok(started.working_directory);
  assert.equal(sessionWorktrees().length, 1);

  const RECONNECTS = 24;
  for (let reconnect = 0; reconnect < RECONNECTS; reconnect += 1) {
    // A fresh transport session id per call is exactly what the failing client
    // produced. The handle is the only thing carried across.
    const written = parse(await executeMcpTool(
      'orbit_write_file',
      {
        working_session: started.working_session,
        path: join(started.working_directory, 'src', `reconnect-${reconnect}.js`),
        content: `// reconnect ${reconnect}\n`,
      },
      freshTransport(),
    ));
    assert.equal(written.auto_provisioned_session_worktree, undefined);
    assert.equal(written.error, undefined, `reconnect ${reconnect} must execute the requested handler`);
    assert.ok(existsSync(join(started.working_directory, 'src', `reconnect-${reconnect}.js`)), `reconnect ${reconnect} wrote its file`);
  }

  assert.equal(sessionWorktrees().length, 1, `${RECONNECTS} reconnects produced exactly one worktree`);
  assert.equal(existsSync(join(projectRoot, 'src', 'reconnect-0.js')), false, 'nothing landed in the canonical checkout');

  // Resume across another fresh transport re-attaches instead of provisioning.
  const resumed = parse(await executeMcpTool(
    'orbit_resume_worktree_session',
    { working_session: started.working_session, project },
    freshTransport(),
  ));
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.working_directory, started.working_directory);
  assert.equal(sessionWorktrees().length, 1);
});

test('#7179a same-label tasks, different projects and different callers stay isolated', async () => {
  const before = sessionWorktrees().length;

  const taskA = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'isolation-a' }, freshTransport()));
  const taskB = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'isolation-a' }, freshTransport()));
  assert.notEqual(taskA.working_directory, taskB.working_directory);
  assert.notEqual(taskA.working_session, taskB.working_session);
  assert.equal(taskA.reused, false);
  assert.equal(taskB.reused, false);
  assert.equal(sessionWorktrees().length, before + 2, 'two tasks for one caller and project are two isolated worktrees');

  for (const task of [taskA, taskB]) {
    const resumed = parse(await executeMcpTool(
      'orbit_resume_worktree_session',
      { working_session: task.working_session, project },
      freshTransport(),
    ));
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.working_directory, task.working_directory);
  }
  const escaped = await executeMcpTool('orbit_write_file', {
    working_session: taskB.working_session,
    path: join(taskA.working_directory, 'src', 'same-label-escape.js'),
    content: '// must not land\n',
  }, freshTransport());
  assert.equal(escaped.isError, true);
  assert.equal(parse(escaped).error, 'working_session_path_outside_workspace');
  assert.equal(existsSync(join(taskA.working_directory, 'src', 'same-label-escape.js')), false);
  assert.equal(sessionWorktrees().length, before + 2, 'handle resumption never provisions another workspace');

  const other = parse(await executeMcpTool(
    'orbit_start_worktree_session',
    { project: otherProject, task: 'isolation-a' },
    freshTransport(),
  ));
  assert.equal(sessionWorktrees(otherProjectRoot).length, 1, 'a different project gets its own worktree');
  assert.equal(sessionWorktrees().length, before + 2, 'and does not add one to the first project');

  // A different authenticated caller cannot attach to another caller's session
  // even when it names an identical task label.
  const foreignCaller = {
    ...freshTransport(),
    authenticatedTokenId: 'token-foreign',
    authorization: { authority: 'operator', credentialKind: 'local-token', accountId: null, requestedProject: null, reason: 'valid operator token' },
  };
  const crossed = parse(await executeMcpTool(
    'orbit_resume_worktree_session',
    { working_session: taskA.working_session, project },
    foreignCaller,
  ));
  assert.equal(crossed.error, 'working_session_caller_mismatch');
  assert.equal(String(crossed.message).includes(taskA.working_directory), false, 'the refusal leaks no other session detail');

  const foreignStart = parse(await executeMcpTool(
    'orbit_start_worktree_session',
    { project, task: 'isolation-a' },
    foreignCaller,
  ));
  assert.notEqual(foreignStart.working_directory, taskA.working_directory, 'an identical task label from another caller is a separate workspace');

  for (const handle of [taskA, taskB, other, foreignStart]) {
    await executeMcpTool('orbit_end_worktree_session', { working_session: handle.working_session }, freshTransport());
  }
});

test('#7179a control-plane calls and read-only handoff create zero worktrees across fresh transports', async () => {
  const before = sessionWorktrees().length;

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const handoff = parse(await executeMcpTool('orbit_handoff', { mode: 'read', project }, freshTransport()));
    assert.equal(handoff.auto_provisioned_session_worktree, undefined);
    assert.equal(handoff.error, undefined);

    const settings = parse(await executeMcpTool(
      'orbit_get_project_settings',
      { project },
      freshTransport(),
    ));
    assert.equal(settings.auto_provisioned_session_worktree, undefined);
  }

  assert.equal(sessionWorktrees().length, before, 'read-only and control-plane calls provisioned nothing');
});

test('#7178c project settings use the config store without provisioning and preserve dotted keys', async () => {
  const before = sessionWorktrees().length;
  const previousFetch = globalThis.fetch;
  const storedSettings = {};
  const requests = [];

  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method || 'GET';
    requests.push({ method, pathname: parsed.pathname, body: options.body ? JSON.parse(options.body) : null });

    if (method === 'GET' && parsed.pathname === `/api/projects/${project}/settings`) {
      return new Response(JSON.stringify({ success: true, project, settings: { ...storedSettings } }), { status: 200 });
    }
    if (method === 'POST' && parsed.pathname === `/projects/${project}/settings`) {
      const body = JSON.parse(options.body);
      const [key, value] = Object.entries(body.settings || {})[0] || [];
      if (key === 'findings.briefing' && !['on', 'off', 'alternate'].includes(value)) {
        return new Response(JSON.stringify({ ok: false, error: 'findings.briefing must be "on", "off", or "alternate".' }), { status: 400 });
      }
      storedSettings[key] = value;
      return new Response(JSON.stringify({ ok: true, settings: { ...storedSettings } }), { status: 200 });
    }
    if (method === 'POST' && parsed.pathname === `/api/projects/${project}/settings`) {
      const body = JSON.parse(options.body);
      if (body.key === 'path') {
        return new Response(JSON.stringify({ success: false, error: 'Cannot overwrite protected key: path' }), { status: 200 });
      }
    }
    throw new Error(`unexpected settings request: ${method} ${parsed.pathname}`);
  };

  try {
    const written = parse(await executeMcpTool(
      'orbit_set_project_setting',
      { project, key: 'findings.briefing', value: 'alternate' },
      freshTransport(),
    ));
    assert.equal(written.ok, true);
    assert.deepEqual(requests[0], {
      method: 'POST',
      pathname: `/projects/${project}/settings`,
      body: { settings: { 'findings.briefing': 'alternate' } },
    });

    const readBack = parse(await executeMcpTool('orbit_get_project_settings', { project }, freshTransport()));
    assert.equal(readBack.settings['findings.briefing'], 'alternate');

    const invalid = await executeMcpTool(
      'orbit_set_project_setting',
      { project, key: 'findings.briefing', value: 'sometimes' },
      freshTransport(),
    );
    assert.equal(invalid.isError, true);
    assert.match(parse(invalid).error, /on.*off.*alternate/);
    assert.equal(parse(await executeMcpTool('orbit_get_project_settings', { project }, freshTransport())).settings['findings.briefing'], 'alternate');

    const protectedWrite = await executeMcpTool(
      'orbit_set_project_setting',
      { project, key: 'path', value: 'C:/unsafe' },
      freshTransport(),
    );
    assert.equal(protectedWrite.isError, true);
    assert.match(parse(protectedWrite).error, /protected key: path/);
    assert.equal(sessionWorktrees().length, before, 'config-store writes created no worktree');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('#7179a repeated completion registration reaches its validated handler with no duplicate rows and no worktree', async () => {
  const before = sessionWorktrees().length;
  const promptLabel = '99179a';
  const registration = {
    project,
    prompt_label: promptLabel,
    status: 'Failed',
    summary: 'Completion registration must reach its own handler.',
  };

  const outcomes = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const body = parse(await executeMcpTool('orbit_register_completion', registration, freshTransport()));
    assert.equal(body.auto_provisioned_session_worktree, undefined, 'registration must never be answered with a provisioning instruction');
    assert.equal(body.error, undefined, `registration attempt ${attempt} reached the validated handler`);
    outcomes.push(body.action);
  }

  assert.equal(outcomes[0], 'inserted', 'the first registration inserts');
  assert.deepEqual(
    [...new Set(outcomes.slice(1))],
    ['noop'],
    'every repeat is suppressed as already-registered rather than inserting again',
  );

  const rows = queue.getDb()
    .prepare('SELECT COUNT(*) AS n FROM completion_registrations WHERE project = ? AND requested_prompt_label = ?')
    .all(project, promptLabel);
  assert.equal(rows[0].n, 1, 'six registrations under six transports left exactly one completion row');
  assert.equal(sessionWorktrees().length, before, 'completion registration provisioned no worktree');

  // Registration is bookkeeping, never publication.
  const registered = queue.getDb()
    .prepare('SELECT resolved_state FROM completion_registrations WHERE project = ? AND requested_prompt_label = ?')
    .get(project, promptLabel);
  assert.notEqual(registered.resolved_state, 'published');
});

test('#7179a a valid handle still refuses a canonical-checkout write, and ending closes only that session', async () => {
  const keep = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'end-keep' }, freshTransport()));
  const close = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'end-close' }, freshTransport()));

  const canonicalWrite = await executeMcpTool(
    'orbit_write_file',
    {
      working_session: close.working_session,
      path: join(projectRoot, 'src', 'canonical-escape.js'),
      content: '// must not land\n',
    },
    freshTransport(),
  );
  assert.equal(canonicalWrite.isError, true);
  assert.equal(parse(canonicalWrite).error, 'working_session_path_outside_workspace');
  assert.equal(existsSync(join(projectRoot, 'src', 'canonical-escape.js')), false);

  // Unintegrated work is parked, never dropped.
  writeFileSync(join(close.working_directory, 'src', 'unintegrated.js'), '// work in progress\n', 'utf8');
  const ended = parse(await executeMcpTool(
    'orbit_end_worktree_session',
    { working_session: close.working_session },
    freshTransport(),
  ));
  assert.equal(ended.ok, true);
  assert.ok(Array.isArray(ended.changedPaths) && ended.changedPaths.length > 0, 'the dirty path was inventoried');
  assert.equal(ended.parked?.ok, true, 'unintegrated work was parked under a salvage ref before removal');

  const stale = parse(await executeMcpTool(
    'orbit_resume_worktree_session',
    { working_session: close.working_session },
    freshTransport(),
  ));
  assert.equal(stale.error, 'working_session_ended');

  const survivor = parse(await executeMcpTool(
    'orbit_resume_worktree_session',
    { working_session: keep.working_session },
    freshTransport(),
  ));
  assert.equal(survivor.resumed, true);
  assert.ok(existsSync(keep.working_directory), 'ending one session left the other session\'s workspace intact');

  await executeMcpTool('orbit_end_worktree_session', { working_session: keep.working_session }, freshTransport());
});

test('#7179a a working session survives an Orbit restart and the registration store never holds a handle', async () => {
  const started = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'restart-survivor' }, freshTransport()));
  const storePath = join(orbitConfigDir, 'mcp-working-sessions.json');
  const store = readFileSync(storePath, 'utf8');
  assert.equal(store.includes(started.working_session), false, 'the persisted store holds only digests');

  // A second mounted server over the same store is what a restarted Orbit has.
  const restarted = mountMcpServer({
    app: noopApp(),
    config,
    pkg: { version: '0.0.0-test' },
    _qaRegistry: {},
    _internalServerToken: 'test-token',
    broadcastDeployEvent: () => {},
    spawnClaudeCode: () => {},
    activeCodeProcesses: new Map(),
    killProcessTree: () => {},
    _kickOffMemtracePreflight: () => {},
    getSpawnEnv: () => ({}),
    getRemoteMcpDevBypassStatus: () => ({ active: false }),
    _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }),
    _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
    shouldEscalateLowPromptReview: () => false,
    _isPromptLabelTaken: () => false,
    _isPromptNumberTaken: () => false,
    _findAvailablePromptSuffix: () => null,
    memtraceProxy: null,
    callSivants: async () => ({}),
    callGeminiReview: async () => ({}),
    callReviewFallback: async () => ({}),
    computePrimaryIsDeepSeek: () => false,
    parseComplexityLevel: () => 'low',
    getLocalNodeName: () => 'dispatch-test-node',
    isLocalhost: () => true,
    enrichWithColor: (value) => value,
    getProjectColor: () => null,
    applyPromptNumberToContent: (content) => content,
    detectClaudeFailure: () => null,
    runOauthDebugTest: async () => ({}),
    getClaudePath: () => null,
    getCachedOauthSecret: () => null,
    normalizePromptReviewSettings: (settings) => settings || {},
    promptReviewTierForComplexity: () => 'low',
    LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
    getNextPromptNumber: () => 1,
    reserveNextPromptNumber: () => 1,
    executeShellExec: async (command, cwd) => ({ cwd }),
    setQueuePauseState: () => {},
    deployFns: {},
    notifyFns: {},
    requireDestructiveOpApproval: async () => ({ approved: false }),
    uiActionQueue: new Map(),
  });

  const before = sessionWorktrees().length;
  const resumed = parse(await restarted.executeMcpTool(
    'orbit_resume_worktree_session',
    { working_session: started.working_session, project },
    freshTransport(),
  ));
  assert.equal(resumed.resumed, true, 'a valid handle resumes after a restart');
  assert.equal(resumed.working_directory, started.working_directory);

  const ordinary = parse(await restarted.executeMcpTool(
    'orbit_exec_shell', { project, command: 'npm run perf:journeys' }, freshTransport(),
  ));
  assert.equal(ordinary.cwd, projectRoot, 'persisted sessions do not change the registered checkout after restart');

  const written = parse(await restarted.executeMcpTool(
    'orbit_write_file',
    {
      working_session: started.working_session,
      path: join(started.working_directory, 'src', 'after-restart.js'),
      content: '// after restart\n',
    },
    freshTransport(),
  ));
  assert.equal(written.error, undefined);
  assert.equal(sessionWorktrees().length, before, 'resuming after a restart provisioned nothing');

  // The orphan sweep asks this before reclaiming an abandoned workspace. After
  // a restart the owner pid is dead and no transport is connected, so without a
  // registration claim the sweep would delete work the handle still reaches.
  const owner = JSON.parse(readFileSync(join(started.working_directory, '.orbit-session-owner.json'), 'utf8'));
  assert.equal(restarted.isMcpSessionWorktreeClaimed('external-agent', owner.sessionId), true);
  assert.equal(restarted.isMcpSessionWorktreeClaimed('external-agent', 'ws-not-registered'), false);

  await restarted.executeMcpTool('orbit_end_worktree_session', { working_session: started.working_session }, freshTransport());
  assert.equal(restarted.isMcpSessionWorktreeClaimed('external-agent', owner.sessionId), false, 'an ended session releases its claim');
});

test('#7866 MCP operator preview and grant reach the bound worker across transports without exposing vault values', async () => {
  const worker = () => ({
    ...freshTransport(), authenticatedTokenId: 'vault-worker-token',
    authorization: { authority: 'project-agent', credentialKind: 'project-token', requestedProject: project },
  });
  assert.equal(parse(await executeMcpTool('orbit_vault_get', { service: 'foreplay', unmask: true }, worker())).error,
    'mcp_authority_forbidden');
  assert.equal(parse(await executeMcpTool('orbit_vault_search', { query: 'foreplay' }, worker())).error,
    'mcp_authority_forbidden');
  const operator = () => ({
    ...freshTransport(), authenticatedTokenId: 'operator-token',
    authorization: { authority: 'operator', credentialKind: 'operator-token', requestedProject: null },
  });
  const started = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'vault-proof' }, worker()));
  assert.ok(started.working_session, JSON.stringify(started));
  assert.equal(parse(await executeMcpTool('orbit_run_script', {
    project, script_name: 'ready', working_session: started.working_session,
    vaultEnv: { FOREPLAY_API_KEY: 'foreplay' },
  }, worker())).error, 'mcp_authority_forbidden');
  writeFileSync(join(started.working_directory, 'ready.mjs'), 'process.stdout.write("ready")\n');
  const queueId = queue.enqueue(project, 'Operator approved trial', null, 'running');
  const request = {
    project, queue_row_id: queueId, working_session: started.working_session,
    steps: [{ command: 'node ready.mjs', vaultEnv: { FOREPLAY_API_KEY: 'foreplay-missing-test' } }],
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  const preview = parse(await executeMcpTool('orbit_vault_delegate_exec', { ...request, confirm: false }, operator()));
  assert.equal(preview.preview, true, JSON.stringify(preview));
  assert.equal(preview.project, project);
  assert.equal(preview.working_session, started.working_session);
  assert.equal(preview.steps[0].vaultEnv.FOREPLAY_API_KEY, 'foreplay-missing-test');
  assert.equal(parse(await executeMcpTool('orbit_vault_delegate_exec', { ...request, confirm: true }, worker())).error,
    'mcp_authority_forbidden');
  const approved = parse(await executeMcpTool('orbit_vault_delegate_exec', { ...request, confirm: true }, operator()));
  assert.ok(approved.grant, JSON.stringify(approved));
  const args = { project, queue_row_id: queueId, command: 'node ready.mjs',
    working_session: started.working_session, vaultEnv: request.steps[0].vaultEnv, vault_step: 1 };
  const before = shellCalls.length;
  assert.equal(parse(await executeMcpTool('orbit_exec_shell', args, worker())).error, 'vault_grant_missing');
  const first = parse(await executeMcpTool('orbit_exec_shell', { ...args, vault_grant: approved.grant }, worker()));
  assert.equal(first.error, 'vault_grant_provider_failure', JSON.stringify(first));
  assert.equal(shellCalls.length, before, 'missing provider secret must fail before child launch');
  assert.equal(parse(await executeMcpTool('orbit_exec_shell', { ...args, vault_grant: approved.grant }, worker())).error,
    'vault_grant_replay');
  const persisted = readFileSync(join(orbitConfigDir, 'vault-exec-delegations.json'), 'utf8');
  assert.equal(persisted.includes(approved.grant), false);
  await executeMcpTool('orbit_end_worktree_session', { project, working_session: started.working_session }, worker());
});

test('MCP shell fetch refreshes configured remote-tracking refs without changing the checkout', async () => {
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const owner = () => authenticatedConversation(undefined, 'git-fetch-operator');
  const invoke = async (command, extra = {}) => parse(await executeMcpTool(
    'orbit_exec_shell', { project, command, ...extra }, owner(),
  ));
  const before = git(projectRoot, ['rev-parse', 'HEAD']);
  const upstream = git(otherProjectRoot, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'MCP fetch fixture']);
  const branch = 'refs/heads/mcp-fetch-fixture';
  const trackingRef = 'refs/remotes/origin/mcp-fetch-fixture';
  git(otherProjectRoot, ['update-ref', branch, upstream]);
  git(projectRoot, ['remote', 'add', 'origin', otherProjectRoot]);
  try {
    assert.throws(() => git(projectRoot, ['rev-parse', '--verify', trackingRef]));
    for (const command of [
      'git fetch --all',
      'git fetch origin master:master',
      'git fetch elsewhere',
      'git fetch https://example.invalid/repo.git',
    ]) {
      assert.match((await invoke(command)).error, /configured remote/, command);
    }
    assert.match((await invoke('git fetch', { cwd: otherProjectRoot })).error, /registered project/);
    assert.equal((await invoke('git fetch')).ok, true);
    assert.equal(git(projectRoot, ['rev-parse', trackingRef]), upstream);
    assert.equal(git(projectRoot, ['rev-parse', 'HEAD']), before);
    assert.equal((await invoke('git fetch origin')).ok, true);
  } finally {
    git(projectRoot, ['remote', 'remove', 'origin']);
    git(otherProjectRoot, ['update-ref', '-d', branch, upstream]);
  }
});

test('#8199 stateless calls use the registered checkout even after explicit start, resume, and missing persisted workspace', async () => {
  const owner = () => authenticatedConversation(undefined, 'canonical-path-operator');
  const started = parse(await executeMcpTool('orbit_start_worktree_session', { project, task: 'opt-in' }, owner()));
  assert.ok(started.working_session);
  const before = sessionWorktrees().length;
  for (let i = 0; i < 100; i += 1) {
    const options = i % 2 ? { ...owner(), logicalTaskId: 'real-task' } : owner();
    const result = parse(await executeMcpTool('orbit_exec_shell', { project, command: 'npm run perf:journeys' }, options));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(shellCalls.at(-1).cwd, projectRoot);
    assert.equal(sessionWorktrees().length, before);
  }
  await executeMcpTool('orbit_resume_worktree_session', { project, working_session: started.working_session }, owner());
  const file = 'canonical-path-proof.txt';
  const written = parse(await executeMcpTool('orbit_write_file', { project, path: file, content: 'registered checkout' }, owner()));
  assert.equal(written.written, true, JSON.stringify(written));
  assert.equal(readFileSync(join(projectRoot, file), 'utf8'), 'registered checkout');
  const read = await executeMcpTool('orbit_read_file', { project, path: file }, owner());
  assert.equal(read.isError, undefined);
  assert.ok(read.content[0].text.includes('registered checkout'));
  const isolated = parse(await executeMcpTool('orbit_exec_shell', { project, command: 'git status --short', working_session: started.working_session }, owner()));
  assert.equal(isolated.cwd, started.working_directory, 'read and write shell effects agree for an explicit handle');
  const sessionWrite = parse(await executeMcpTool('orbit_write_file', { project, path: 'opt-in-proof.txt', content: 'isolated checkout', working_session: started.working_session }, owner()));
  assert.equal(sessionWrite.written, true, JSON.stringify(sessionWrite));
  const sessionRead = await executeMcpTool('orbit_read_file', { project, path: 'opt-in-proof.txt', working_session: started.working_session }, owner());
  assert.ok(sessionRead.content[0].text.includes('isolated checkout'), JSON.stringify(sessionRead));
  assert.equal(existsSync(join(projectRoot, 'opt-in-proof.txt')), false);
  // Simulate the reported defect: a persisted registration points at a missing checkout.
  const missingPath = `${started.working_directory}-missing`;
  renameSync(started.working_directory, missingPath);
  const ordinary = parse(await executeMcpTool('orbit_exec_shell', { project, command: 'npm run perf:journeys' }, owner()));
  assert.equal(ordinary.cwd, projectRoot);
  const explicit = parse(await executeMcpTool('orbit_exec_shell', { project, command: 'npm run perf:journeys', working_session: started.working_session }, owner()));
  assert.equal(explicit.error, 'working_session_worktree_missing');
  renameSync(missingPath, started.working_directory);
  await executeMcpTool('orbit_end_worktree_session', { working_session: started.working_session }, owner());
});
