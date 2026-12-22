import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import vm from 'node:vm';
import { parse } from 'acorn';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { resolveCodexExecutionCwd, applyCodexCwdGuard, isSanctionedProjectCwd } from '../src/coordinator-cwd.js';
import { prepareAgentCliSpawn, buildCodexExecArgs, queuedRuleDiscoveryArgs, memtraceConditionFromConfig } from '../src/agent-cli-spawn.js';
import { applyCodexRoutingToSpawn } from '../src/ai-routing.js';
import { codexRunEnvironment } from '../src/codex-run-runtime.js';
import { buildCommandAndEnv, selectExecutionRoot } from '../src/spawn/spawn-claude-code.js';
import { prepareRunClaimContextAsync, makeIsolationClaimHook, getRunLifecycle, provisionRunWorktreeAsync, chooseExecutionRoot, clearRunOwnerProcess, cleanupRunWorktree, defaultRunGit } from '../src/worktree-run-isolation.js';
import { projectRepositoryBoundary, repositoryPathAllowed } from '../src/project-repository-boundary.js';
import { assignedBranchForRun, resolveLinkedWorktreeGitBoundary, prepareLinkedWorktreeGitPolicy, preflightLinkedWorktreeGitAsync, linkedGitLaunchDecision } from '../src/linked-worktree-git-boundary.js';
import { recordedCoordinatorSubtaskBranch } from '../src/coordinator-subtask-settlement.js';
import { runNativeHarnessCanaryAsync } from '../src/native-harness-runners.js';
import { integrateRunCommitTransaction } from '../src/worktree-run-integration.js';
import { resolveRuntimeRuleContract } from '../src/project-rule-file-service.js';
import { provisionRunCommitRecorder } from '../src/run-commit-record.js';
import { composeQueuedAgentPrompt } from '../src/queued-prompt-composer.js';

// Execute the actual launch call sites, not a reconstruction that supplies the
// expected cwd to the resolver/probe. AST slices isolate the production stages
// from server startup, credentials and UI; real filesystem/Git/policy helpers run.
const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const nodes = [];
function walk(node, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (node.type) nodes.push({ node, parent });
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(child => walk(child, node));
    else if (value && typeof value === 'object') walk(value, node);
  }
}
walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
function unique(predicate) {
  const matches = nodes.filter(({ node }) => predicate(node));
  assert.equal(matches.length, 1, 'production launch stage must be unambiguous');
  return matches[0];
}
function declaration(name) {
  return unique(node => node.type === 'VariableDeclaration' && node.declarations.some(item => item.id.name === name));
}
function code(node) { return source.slice(node.start, node.end); }
function run(context, text) { return vm.runInContext(text, context); }
function runDeclaration(context, name) { return run(context, code(declaration(name).node)); }
function call(name, predicate = () => true) {
  return unique(node => node.type === 'CallExpression' && node.callee.name === name && predicate(node)).node;
}

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
function cleanEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT || 0); i++) {
    delete env[`GIT_CONFIG_KEY_${i}`]; delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  return env;
}
function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: cleanEnv(), encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
}
function fixture(nested = true) {
  const root = mkdtempSync(join(scratch, 'codex-nested-launch-'));
  const repo = join(root, 'StudioAnchor');
  const project = nested ? join(repo, 'TellSafe') : repo;
  mkdirSync(project, { recursive: true });
  mkdirSync(join(project, 'context'));
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(project, 'app.txt'), 'base\n');
  writeFileSync(join(project, 'context', 'rules.md'), 'TellSafe coding rules\n');
  if (nested) {
    writeFileSync(join(repo, 'parent.txt'), 'canonical parent\n');
    mkdirSync(join(repo, 'Sibling'));
    writeFileSync(join(repo, 'Sibling', 'app.txt'), 'canonical sibling\n');
  }
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base']);
  if (nested) writeFileSync(join(repo, 'parent.txt'), 'dirty canonical parent\n');
  const db = new DatabaseSync(join(root, 'queue.sqlite'));
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, content TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER, launch_state TEXT,
    commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT, terminal_reason TEXT,
    report_status TEXT, report_summary TEXT, prompt_number TEXT, authoritative_prompt_number TEXT)`);
  return { root, repo, project, db, close() {
    db.close(); assert.ok(root.startsWith(scratch)); rmSync(root, { recursive: true, force: true });
  } };
}
async function provision(f, id) {
  f.db.prepare("INSERT INTO prompts (id, project, status, content, metadata, prompt_number) VALUES (?, 'tellsafe', 'running', 'Update app.', '{}', '7991a')").run(id);
  const context = await prepareRunClaimContextAsync({ projectRoot: f.project,
    projectEntry: { settings: { worktree: { dependencyMode: 'none', nativeModules: [] } } },
    candidateRow: f.db.prepare('SELECT * FROM prompts WHERE id=?').get(id) });
  makeIsolationClaimHook({ slug: 'tellsafe', projectRoot: f.project, ...context })(f.db, id);
  const ownership = getRunLifecycle(f.db, id).ownership;
  const provisioned = await provisionRunWorktreeAsync({ db: f.db, projectRoot: f.project, ownership });
  return { ownership, provisioned };
}

async function launchStages(f, ownership, { coordinatorOverride = null, coordinatorId = null, coordinatorSubtaskId = null, legacyCwdOverride = false } = {}) {
  const row = { id: Number(ownership.queueRowId), prompt_number: '7991a', coordinator_id: coordinatorId };
  const observed = { logs: [], canary: null, headless: null, pty: null };
  const context = vm.createContext({
    row, slug: 'tellsafe', projectRoot: f.project, projectConfig: { path: f.project },
    rowMetadata: { worktreeRunOwnership: ownership },
    _antigravityWorktree: null, _antigravityClaim: null, _chainCtx: null, _sandboxCtx: null,
    assignedBranchForRun, recordedCoordinatorSubtaskBranch,
    getSubtaskByQueueEntryId: () => (
      coordinatorId != null && coordinatorSubtaskId != null
        ? { id: coordinatorSubtaskId, queue_entry_id: Number(ownership.queueRowId) }
        : null
    ),
    _coordinatorCwdOverride: coordinatorOverride, _isolatedRunWorktree: ownership.worktreePath,
    _isoChooseExecutionRoot: chooseExecutionRoot, selectExecutionRoot,
    log: text => observed.logs.push(text), queueMergeMetadata() {}, realpathSync,
    resolveCodexExecutionCwd, applyCodexCwdGuard, _codexCwdInfo: null,
    _verifiedHarnessPreflight: null, _isoRegistrationOwnership: ownership, _commitRecorder: null,
    _linkedGitPolicy: null, _linkedGitDiagnostics: null,
    resolveHarnessAuthority: () => ({ executionBoundary: 'workspace-only', requestedPosture: 'full-access' }),
    loadConfig: () => ({}),
    _linkedGitLaunch: runner => linkedGitLaunchDecision({ linked: true, runner, executionBoundary: 'workspace-only', platform: 'darwin' }),
    prepareLinkedWorktreeGitPolicy: options => prepareLinkedWorktreeGitPolicy({ ...options, platform: 'darwin' }),
    AGENT_BROWSER_PRELOAD_PATH: join(f.root, 'preload.cjs'), AGENT_BROWSER_HELPER_PATH: join(f.root, 'helper.mjs'),
    dirname, basename, join, projectRepositoryBoundary, resolveLinkedWorktreeGitBoundary,
    auditBypass: false, isolatedSmokeRunnerEnabled: false, buildCommandAndEnv, prepareAgentCliSpawn,
    _runLaunchStage: async (stage, operation) => operation(),
    failLaunchSetup: reason => assert.fail(reason), releaseLock() {}, sessionId: 'launch-fixture',
    // The PTY launch call names the prompt log's raw transcript (#8034). This
    // slice runs without the prompt log writer the enclosing function creates.
    logWriter: null,
    preflightLinkedWorktreeGitAsync: options => preflightLinkedWorktreeGitAsync({ ...options, runCanaryAsync: invocation => {
      observed.canary = invocation;
      // Exercise the real Codex canary adapter and its EOF/argv shape. Substitute
      // only the native CLI process with a child running the reversible Git probe.
      return runNativeHarnessCanaryAsync({ ...invocation, spawnImpl: (command, args, spawnOptions) => {
        assert.equal(command, 'codex');
        assert.equal(args[0], 'exec');
        assert.equal(args[args.indexOf('--cd') + 1], invocation.cwd);
        assert.match(args.at(-1), /Permission and Git metadata canary only/);
        assert.equal(spawnOptions.stdio[0], 'ignore');
        assert.equal(spawnOptions.cwd, invocation.cwd);
        return nativeSpawn(process.execPath, [invocation.gitMetadataProbe.scriptPath], { ...spawnOptions, env: { ...cleanEnv(), ELECTRON_RUN_AS_NODE: '1' } });
      } });
    } }),
    _credentialSpawnEnv: cleanEnv(), _protectedRunEnv: {}, _complexity: 'high',
    buildCodexExecArgs, queuedRuleDiscoveryArgs, memtraceConditionFromConfig, applyCodexRoutingToSpawn, codexRunEnvironment,
    config: { memtrace: { enabled: false } }, effectiveModel: 'gpt-6.1-sol', codexReasoningEffort: 'high',
    _codexLastMessagePath: null, _codexRouting: null, _codexPretrustFailed: false,
    codexBin: 'codex', _codexSpawnBin: 'codex', _codexJsPath: null,
    _codexRunAnchor: 'ORBIT_CODEX_RUN_ANCHOR:fixture', _quotaProviderKey: () => 'codex',
    _assertSpawnEligible() {}, _ensureChildObservation() {}, _handleEarlyQuotaDetected() {},
    spawnAgentCli: config => { observed.headless = config; return {}; },
    spawnAgentPtyAsChild: async config => { observed.pty = config; return {}; },
  });
  runDeclaration(context, '_executionRoot');
  const canonical = declaration('_canonicalRoot');
  const next = canonical.parent.body[canonical.parent.body.indexOf(canonical.node) + 1];
  run(context, code(canonical.node) + '\n' + code(next));
  let cwdCall = code(call('resolveCodexExecutionCwd'));
  if (legacyCwdOverride) cwdCall = cwdCall.replace('cwdOverride: _canonicalRoot', 'cwdOverride: _isolatedRunWorktree');
  run(context, `_codexCwdInfo = ${cwdCall};`);
  assert.equal(run(context, '_codexCwdInfo.ok'), true);
  runDeclaration(context, 'codexCwd');
  const cwd = run(context, 'codexCwd');
  runDeclaration(context, '_linkedGitBoundary');
  const boundary = run(context, '_linkedGitBoundary');
  assert.equal(boundary.ok, true, boundary.reason);
  runDeclaration(context, '_codexInheritedEnv');
  runDeclaration(context, '_codexBaseArgs');
  runDeclaration(context, '_codexHeadlessRouting');
  runDeclaration(context, 'codexArgs');
  runDeclaration(context, '_codexRoutedEnv');
  context._codexAgentEffectiveContent = 'Approved fixture task';
  run(context, 'codexArgs.push(_codexAgentEffectiveContent);');
  context._codexSpawnArgs = run(context, 'codexArgs');
  runDeclaration(context, '_codexHeadlessEnv');
  runDeclaration(context, '_probeLinkedGitLaunch');
  // The production adapter removes the full-access bypass before applying the
  // linked Git profile. Execute that real block and probe call as well.
  const sandbox = unique(node => node.type === 'IfStatement' && code(node.test) === '_codexLinkedGit.sandboxed').node;
  context._codexLinkedGit = context._linkedGitLaunch('codex');
  context.dropMcpEnabledOverrides = (await import('../src/agent-cli-spawn.js')).dropMcpEnabledOverrides;
  run(context, code(sandbox));
  const probe = call('_probeLinkedGitLaunch', node => node.arguments[0].properties.some(p => p.key?.name === 'runner' && p.value.value === 'codex'));
  const result = await run(context, `(async () => ${code(probe)})()`);
  assert.equal(result.ok, true, result.reason);
  runDeclaration(context, 'spawnCodexHeadless');
  run(context, 'spawnCodexHeadless();');
  runDeclaration(context, '_codexPtyAuthorityArgs');
  runDeclaration(context, '_ptyCodexInteractiveArgs');
  runDeclaration(context, '_routedPtyCodexArgs');
  context._codexOrbitOverride = null;
  run(context, '_routedPtyCodexArgs.push(_codexAgentEffectiveContent);');
  runDeclaration(context, '_ptyCodexArgs');
  const ptyCall = call('spawnAgentPtyAsChild', node => node.arguments[0].properties.some(p => p.key?.name === 'agentLabel' && p.value.value === 'codex'));
  await run(context, `(async () => ${code(ptyCall)})()`);
  run(context, '_linkedGitPolicy.cleanup();');
  return { cwd, observed, context, boundary };
}
const { spawn: nativeSpawn } = await import('node:child_process');

test('Darwin nested-parent Codex launch preserves the execution cwd through resolver, guard, canary, PTY/headless, prompt and recorder', async () => {
  const f = fixture();
  try {
    const { ownership, provisioned } = await provision(f, 1455);
    assert.equal(ownership.repositoryRoot, realpathSync.native(f.repo));
    assert.equal(ownership.projectRelativePath, 'TellSafe');
    assert.equal(provisioned.worktreePath, ownership.worktreePath);
    const { cwd, observed, context, boundary } = await launchStages(f, ownership);
    assert.equal(cwd, realpathSync.native(join(ownership.worktreePath, 'TellSafe')));
    assert.equal(existsSync(join(cwd, '.git')), false);
    assert.equal(observed.canary.cwd, cwd);
    assert.equal(observed.headless.cwd, cwd);
    assert.equal(observed.headless.options.cwd, cwd);
    assert.equal(observed.pty.cwd, cwd);
    for (const invocation of [observed.canary, observed.headless, observed.pty]) {
      assert.equal(invocation.args[invocation.args.indexOf('--cd') + 1], cwd);
      for (const key of ['PWD', 'INIT_CWD', 'ORBIT_PROJECT_ROOT', 'ORBIT_CODEX_CWD']) {
        assert.equal((invocation.env || invocation.options.env)[key], cwd);
      }
      assert.ok(invocation.args.includes('project_doc_max_bytes=0'));
      assert.ok(invocation.args.includes('approval_policy="never"'));
      assert.ok(invocation.args.some(arg => arg.includes('extends=":workspace"')));
      assert.ok(!invocation.args.includes('--dangerously-bypass-approvals-and-sandbox'));
    }
    assert.equal(observed.pty.args.includes('exec'), false);
    assert.deepEqual(boundary.writeRoots, [cwd]);
    assert.equal(repositoryPathAllowed('parent.txt', ownership), false);
    assert.equal(repositoryPathAllowed('Sibling/app.txt', ownership), false);
    assert.equal(repositoryPathAllowed('TellSafe/app.txt', ownership), true);
    const promptCall = call('composeQueuedAgentPrompt');
    context.composeQueuedAgentPrompt = composeQueuedAgentPrompt;
    context._finalEffectiveContent = 'Update app.';
    context._promptCompositionOptions = { isCodeSession: true };
    context.applyAgentPreamble = (config, root, content, slug) => {
      assert.equal(realpathSync.native(root), cwd);
      assert.equal(slug, 'tellsafe');
      const contract = resolveRuntimeRuleContract({ projectConfig: config, projectPath: root, slug, runner: 'codex', executionOnly: true });
      assert.equal(contract.decision, 'execution-only');
      assert.ok(contract.injectedBlock.content.includes(`Work only in ${root}`));
      assert.equal(readFileSync(join(root, 'context', 'rules.md'), 'utf8'), 'TellSafe coding rules\n');
      return contract.injectedBlock.content + content;
    };
    assert.match(run(context, code(promptCall)).payload, /Before editing, read context\/rules.md/);
    context.provisionRunCommitRecorder = async options => (await provisionRunCommitRecorder({ ...options, recordsRoot: join(f.root, 'records') }));
    context._commitRecordIdentity = { baselineCommit: ownership.baselineCommit, runToken: ownership.runToken, runBranch: ownership.runBranch };
    context.queueDb = join(f.root, 'queue.sqlite');
    const recorder = await run(context, code(call('provisionRunCommitRecorder')));
    const request = JSON.parse(readFileSync(join(recorder.runDir, 'request.json'), 'utf8'));
    assert.equal(realpathSync.native(request.worktreePath), cwd);
    assert.equal(request.project, 'tellsafe');
    assert.equal(request.queueRowId, 1455);
    assert.equal(request.repositoryScope.projectRelativePath, 'TellSafe');
    writeFileSync(join(cwd, 'app.txt'), 'updated\n');
    git(cwd, ['add', '--', 'app.txt']);
    assert.equal(git(cwd, ['diff', '--cached', '--name-only']), 'TellSafe/app.txt');
    git(cwd, ['commit', '-m', '[TellSafe] Prompt #7991a — fixture']);
    assert.equal(git(cwd, ['rev-parse', '--show-toplevel']).replaceAll('\\', '/'), realpathSync.native(ownership.worktreePath).replaceAll('\\', '/'));
    f.db.prepare('UPDATE prompts SET commit_verified_hash=? WHERE id=1455').run(git(cwd, ['rev-parse', 'HEAD']));
    clearRunOwnerProcess(f.db, 1455);
    const integrated = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.project, queueRowId: 1455, cleanupBranch: false, runGit: defaultRunGit });
    assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));
    const cleanup = await cleanupRunWorktree({ db: f.db, projectRoot: f.project, queueRowId: 1455,
      ownerIsLive: false, detectPersistentServices: async () => [], detectWorktreeProcesses: async () => [], runGit: defaultRunGit });
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.equal(readFileSync(join(f.repo, 'parent.txt'), 'utf8'), 'dirty canonical parent\n');
    assert.equal(readFileSync(join(f.repo, 'Sibling', 'app.txt'), 'utf8'), 'canonical sibling\n');
    assert.equal(readFileSync(join(f.project, 'app.txt'), 'utf8'), 'updated\n');
    assert.ok(existsSync(join(f.repo, '.git', 'HEAD')));
  } finally { f.close(); }
});

test('standalone and coordinator worktrees retain their assigned launch cwd', async () => {
  const f = fixture(false);
  try {
    const { ownership } = await provision(f, 1460);
    const { cwd } = await launchStages(f, ownership, { coordinatorOverride: ownership.worktreePath });
    assert.equal(cwd, realpathSync.native(ownership.worktreePath));
    clearRunOwnerProcess(f.db, 1460);
    const cleanup = await cleanupRunWorktree({ db: f.db, projectRoot: f.project, queueRowId: 1460, ownerIsLive: false,
      detectPersistentServices: async () => [], detectWorktreeProcesses: async () => [], runGit: defaultRunGit });
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
    const coordinator = join(f.project, '.worktrees', 'coord-66-sub-259');
    git(f.repo, ['worktree', 'add', '-b', 'coord-66-sub-259', coordinator, 'master']);
    const coordinatorOwnership = { ...ownership, queueRowId: 1461, worktreePath: coordinator };
    const coordinatorLaunch = await launchStages(f, coordinatorOwnership, { coordinatorOverride: coordinator, coordinatorId: 66, coordinatorSubtaskId: 259 });
    assert.equal(coordinatorLaunch.cwd, realpathSync.native(coordinator));
    git(f.repo, ['worktree', 'remove', '--force', coordinator]);
  } finally { f.close(); }
});

test('guard canonicalizes sanctioned aliases and refuses escaped worktree aliases', () => {
  const f = fixture();
  const alias = join(f.root, 'project-alias');
  const escape = join(f.project, '.worktrees', 'escape');
  try {
    symlinkSync(f.project, alias, process.platform === 'win32' ? 'junction' : 'dir');
    mkdirSync(join(f.project, '.worktrees', 'run-q1455', 'TellSafe'), { recursive: true });
    const target = join(f.project, '.worktrees', 'run-q1455', 'TellSafe');
    const result = resolveCodexExecutionCwd({ rowId: 1455, slug: 'tellsafe', projectConfig: { path: alias }, cwdOverride: target });
    assert.equal(applyCodexCwdGuard({ registeredProjectRoot: result.resolvedPath, intendedCwd: result.spawnCwd }), realpathSync.native(target));
    symlinkSync(f.root, escape, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(isSanctionedProjectCwd(f.project, escape), false);
    assert.equal(applyCodexCwdGuard({ registeredProjectRoot: f.project, intendedCwd: escape }), f.project);
  } finally {
    if (existsSync(escape)) unlinkSync(escape);
    if (existsSync(alias)) unlinkSync(alias);
    f.close();
  }
});

test('linked Git identity stays exact and diagnoses each malformed invocation before any canary', async () => {
  const f = fixture();
  try {
    const { ownership } = await provision(f, 1456);
    const cwd = realpathSync.native(join(ownership.worktreePath, 'TellSafe'));
    const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: ownership.worktreePath, repositoryRoot: f.repo, projectPath: cwd, queueRowId: 1456 });
    for (const [patch, cause] of [
      [{ cwd: ownership.worktreePath }, 'cwd mismatch'],
      [{ cwd: join(f.root, 'missing') }, 'cwd cannot be resolved'],
      [{ executablePath: null }, 'missing executable'],
      [{ runner: null }, 'missing runner'],
      [{ args: 'exec' }, 'args must be an array'],
    ]) {
      const result = await preflightLinkedWorktreeGitAsync({ boundary, queueRowId: 1456,
        launch: { runner: 'codex', executablePath: 'codex', args: ['exec'], cwd, ...patch },
        runCanaryAsync: () => assert.fail('invalid invocation must never start a canary') });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'runner-invocation-invalid');
      assert.ok(result.reason.includes(cause), result.reason);
      assert.equal(result.diagnostics.expectedCwd, cwd);
      for (const key of ['actual_cwd=', 'runner=', 'executable_present=', 'args_are_array=']) assert.ok(result.reason.includes(key));
    }
  } finally { f.close(); }
});


test('the launch composition reproduces the live rejection with the old worktree-root override', async () => {
  const f = fixture();
  try {
    const { ownership } = await provision(f, 1457);
    await assert.rejects(launchStages(f, ownership, { legacyCwdOverride: true }), /cwd mismatch.*expected_cwd=.*TellSafe/);
  } finally { f.close(); }
});
