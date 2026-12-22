import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import vm from 'node:vm';
import { posix } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(tmpdir(), 'orbit-git-prerequisite-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_COUNT = '0';
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[core]\n hooksPath = /dev/null\n');
const configPath = join(process.env.ORBIT_CONFIG_DIR, 'config.json');
const { resolveGitExecution, getGitCapability, gitCapabilityFromResults, assertGitCapability } = await import('../src/git-capability.js');
const installedDirectory = dirname(resolveGitExecution().executable);
const unavailableDirectory = join(root, 'not-installed');
mkdirSync(unavailableDirectory);
const { loadConfig, saveConfig, mutateConfig, resetConfigCacheForTests } = await import('../src/config.js');
const { registerProject, getProjectGitSetupStatus, retryProjectGitSetup, PROJECT_REGISTRATION_SOURCES, projectGitSetupPresentation } = await import('../src/project-registration.js');
const { runGitInWorker, resetGitExecutorForTests, gitExecutorDiagnostics } = await import('../src/git-executor.js');
const { defaultRunGit, defaultRunGitAsync, prepareRunClaimContext, prepareRunClaimContextAsync } = await import('../src/worktree-run-isolation.js');
const { prepareLaunchClaimOffThread } = await import('../src/launch-worker-tasks.js');
const { installGitPrerequisite } = await import('../src/git-prerequisite-installer.js');
const { createOnboardingGitGate } = await import('../src/onboarding-git-gate.js');
const { mountOnboardingRoutes } = await import('../src/routes/onboarding.js');
const onboarding = await import('../src/apollo/onboarding-state.js');
const { persistGuidedOnboardingState } = await import('../src/apollo/onboarding-persistence.js');
const { createProjectFirstCommit, getProjectFirstCommitEligibility } = await import('../src/project-first-commit.js');
const queue = await import('../src/queue.js');
writeFileSync(configPath, JSON.stringify({ projects: {}, projectsRoot: root, settings: {} }));
await queue.initQueue();
const projectEntry = { settings: { worktree: { dependencyMode: 'none', nativeModules: [], nativeRuntime: 'node' } } };
const server = readFileSync('src/server.js', 'utf8');
const creations = server.slice(server.indexOf('  let pendingGuidedQubicCreation'), server.indexOf('\n  // Step 1.5', server.indexOf('  let pendingGuidedQubicCreation')));
const enqueues = server.slice(server.indexOf('  const guidedQubicBuildGate'), server.indexOf('\n  function _expectedGuidedTurnInputKind', server.indexOf('  const guidedQubicBuildGate')));
const approval = server.slice(server.indexOf('  async function _buildApprovedGuidedQubicTheme('), server.indexOf('\n  function _guidedRevisionCopy', server.indexOf('  async function _buildApprovedGuidedQubicTheme(')));
let sequence = 0;
function seed({ existing = false } = {}) {
  const projectsRoot = join(root, `projects-${++sequence}`);
  mkdirSync(projectsRoot);
  const qubicPath = join(projectsRoot, 'Qubic');
  if (existing) {
    mkdirSync(qubicPath); mkdirSync(join(qubicPath, 'context'));
    writeFileSync(join(qubicPath, 'index.html'), 'operator file — preserve');
    writeFileSync(join(qubicPath, 'ORBIT.md'), 'operator rules');
    writeFileSync(join(qubicPath, 'context/rules.md'), 'operator context');
    writeFileSync(join(qubicPath, 'COMPLETION_LOG.md'), '# Completions');
  }
  const cfg = { projectsRoot, projects: existing ? { qubic: { ...projectEntry, path: qubicPath,
    git: { state: 'unavailable', failureReason: 'Old missing Git diagnosis' } } } : {},
    settings: { onboardingPath: 'guided', onboardingMilestones: {}, apolloGuidedOnboarding: {
      version: 2, sessionId: `session-${sequence}`, currentStep: 'qubic_create',
      answers: { vibe: 'enchanted forest', object: 'mushroom', marks: null, icon: null, chatSurface: null }, buildPrompt: { status: 'idle' },
    } }, sivants: { loggedIn: true, name: 'Account User', email: 'account@example.invalid' } };
  writeFileSync(configPath, JSON.stringify(cfg)); resetConfigCacheForTests();
  return cfg;
}
function mount() {
  const routes = new Map();
  const app = { get: (path, ...handlers) => routes.set(`GET ${path}`, handlers.at(-1)),
    post: (path, ...handlers) => routes.set(`POST ${path}`, handlers.at(-1)) };
  const liveConfig = loadConfig();
  let runtime;
  const prerequisiteNarrations = [];
  const mounted = mountOnboardingRoutes({ app, config: liveConfig, pkg: {}, requireLocalhost() {}, requireLocalhostOrToken() {},
    broadcastDeployEvent() {}, getStartupVersion: () => 'test', __dirname: resolve('src'),
    narrateGitPrerequisite: capability => prerequisiteNarrations.push(capability),
    continueGuidedQubic: () => runtime._createGuidedQubicProjectStep(loadConfig()) });
  runtime = { ...onboarding, loadConfig, saveConfig, mutateConfig, getGitCapability, getProjectGitSetupStatus,
    retryProjectGitSetup, PROJECT_REGISTRATION_SOURCES, createOnboardingGitGate, assertGitCapability,
    sanitizeGitFailure: String, _installQubicProjectShared: mounted.installQubicProject,
    persistGuidedOnboardingState: mutator => persistGuidedOnboardingState({ loadConfig, saveConfig, mutateConfig, mutator }),
    _broadcastApolloGuidedState() {}, driveApolloOnboardingEvent() {}, broadcastDeployEvent() {}, log() {},
    _composeGuidedQubicBuildDraft: () => ({ payload: { theme: 'forest' }, readableTitle: 'Forest with mushroom', displayBody: 'First build', vibe: 'forest' }),
    queueEnqueue: queue.enqueue, BUILD_PROMPT_APPROVAL_SOURCE: 'approval-card', recordOnboardingStepAttempt() {}, recordBuildInputFingerprint() {} };
  vm.createContext(runtime); vm.runInContext(creations + enqueues + approval, runtime);
  return { runtime, mounted, prerequisiteNarrations, async invoke(action, extra = {}) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await routes.get('POST /api/onboarding/git-prerequisite')({ body: { action, ...extra } }, res);
    return res;
  }, async inspect() {
    const res = { json(value) { this.body = value; }, status() { return this; } };
    await routes.get('GET /api/onboarding/git-prerequisite')({}, res); return res.body;
  } };
}
function prepareApproval() {
  mutateConfig(cfg => { const gs = cfg.settings.apolloGuidedOnboarding;
    gs.currentStep = 'build_prompt_approval'; gs.buildPromptPrepared = true;
    gs.buildPrompt = { status: 'prepared', approvalId: 'approval-1' }; });
}
function countBuilds() { return queue.getDb().prepare("SELECT count(*) n FROM prompts WHERE project = 'qubic'").get().n; }
test.after(async () => {
  delete process.env.ORBIT_TEST_GIT_PATH;
  await resetGitExecutorForTests(); queue.getDb().close();
  rmSync(root, { recursive: true, force: true });
});

test('same process: missing Git through production executors, explicit install and identity, settled Qubic and exactly one build', async () => {
  seed(); process.env.ORBIT_TEST_GIT_PATH = unavailableDirectory;
  const { runtime, mounted, inspect, invoke } = mount();
  const probe = await runGitInWorker(root, ['--version']);
  assert.notEqual(probe.status, 0); // Start the executor before installation.
  await assert.rejects(prepareLaunchClaimOffThread({ db: queue.getDb(), projectRoot: root, projectEntry }), error => error.code === 'git_executable_absent');
  assert.throws(() => prepareRunClaimContext({ projectRoot: root, projectEntry }), error => error.code === 'git_executable_absent');
  assert.equal((await runtime._createGuidedQubicProjectStep(loadConfig())).capability.cause, 'executable_absent');
  assert.equal((await mounted.installQubicProject({ allowDuringGuidedCreate: true })).success, false);
  assert.equal(loadConfig().projects.qubic, undefined);
  assert.equal(countBuilds(), 0);
  assert.throws(() => installGitPrerequisite({ machineName: hostname() }), /Confirm/);
  assert.throws(() => installGitPrerequisite({ confirmed: true, machineName: 'another-machine' }), /Confirm/);
  let calls = 0;
  const installed = await installGitPrerequisite({ confirmed: true, machineName: hostname() }, {
    platform: 'win32', runInstaller: async (cmd, args) => {
      calls++; assert.equal(cmd, 'winget'); assert.deepEqual(args, ['install', '--id', 'Git.Git', '-e', '--source', 'winget']);
      process.env.ORBIT_TEST_GIT_PATH = installedDirectory; return { status: 0 };
    } });
  assert.equal(calls, 1); assert.equal(installed.capability.cause, 'identity_missing');
  assert.notEqual(installed.outcome, 'ready');
  assert.equal((await runGitInWorker(root, ['--version'])).status, 0);
  const beforeIdentity = await inspect();
  assert.equal(beforeIdentity.identity.name, 'Account User');
  assert.doesNotMatch(readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8'), /Account User/);
  assert.equal((await invoke('identity', { identity: { name: 'Chosen User', email: 'chosen@example.invalid' } })).statusCode, 400);
  assert.equal(loadConfig().projects.qubic, undefined);
  const saved = await invoke('identity', { identity: { confirmed: true, name: 'Chosen User', email: 'chosen@example.invalid' } });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.setup.setupReady, true, JSON.stringify(saved.body));
  assert.equal(loadConfig().settings.apolloGuidedOnboarding.currentStep, 'qubic_play_vanilla');
  const repo = loadConfig().projects.qubic.path;
  const scansBefore = gitExecutorDiagnostics();
  const scans = await Promise.all(Array.from({ length: 25 }, () => runGitInWorker(repo, ['status', '--porcelain'])));
  assert.ok(scans.every(result => result.status === 0));
  assert.equal(gitExecutorDiagnostics().coalescedReadCount - scansBefore.coalescedReadCount, 24);
  assert.equal(defaultRunGit(repo, ['log', '-1', '--format=%an <%ae>']).stdout, 'Chosen User <chosen@example.invalid>');
  assert.ok((await prepareLaunchClaimOffThread({ db: queue.getDb(), projectRoot: repo, projectEntry: loadConfig().projects.qubic })).baselineCommit);
  assert.ok((await prepareRunClaimContextAsync({ projectRoot: repo, projectEntry })).baselineCommit);
  prepareApproval(); const before = countBuilds();
  const [left, right] = await Promise.all([runtime._queueGuidedQubicBuildStep(loadConfig()), runtime._buildApprovedGuidedQubicTheme({ source: 'approval-card', approvalId: 'approval-1' })]);
  assert.equal(left.ok, true); assert.equal(right.id, left.queueRowId); assert.equal(countBuilds(), before + 1);
  await runtime._queueGuidedQubicBuildStep(loadConfig()); assert.equal(countBuilds(), before + 1);
});

test('existing failed Qubic: Retry and Continue preserve files and answers, supersede stale failure, enqueue once', async () => {
  seed({ existing: true }); const { runtime, invoke } = mount();
  const beforePath = loadConfig().projects.qubic.path;
  const answers = JSON.stringify(loadConfig().settings.apolloGuidedOnboarding.answers);
  const [a, b] = await Promise.all([invoke('retry'), invoke('continue')]);
  assert.equal(a.body.setup.setupReady, true); assert.equal(b.body.setup.setupReady, true);
  assert.equal(readFileSync(join(beforePath, 'index.html'), 'utf8'), 'operator file — preserve');
  assert.equal(JSON.stringify(loadConfig().settings.apolloGuidedOnboarding.answers), answers);
  assert.equal(loadConfig().projects.qubic.git.failureReason, null);
  prepareApproval(); const before = countBuilds();
  await Promise.all([runtime._queueGuidedQubicBuildStep(loadConfig()), runtime._queueGuidedQubicBuildStep(loadConfig())]);
  assert.equal(countBuilds(), before + 1);
});

test('outer succeeded with setupReady false and credential gate cannot advance or enqueue', async () => {
  seed({ existing: true }); const project = loadConfig().projects.qubic;
  writeFileSync(join(project.path, 'client-secret.txt'), 'operator credential file');
  const registration = registerProject({ slug: 'qubic', path: project.path, source: PROJECT_REGISTRATION_SOURCES.GUIDED_QUBIC });
  const settled = await registration.settlement;
  assert.equal(settled.status, 'succeeded'); assert.equal(settled.result.setupReady, false);
  assert.equal(settled.result.failureStage, 'secret_gate');
  const { runtime } = mount(); const before = countBuilds();
  const creation = await runtime._createGuidedQubicProjectStep(loadConfig());
  assert.equal(creation.ok, false); assert.equal(loadConfig().settings.apolloGuidedOnboarding.currentStep, 'qubic_create');
  prepareApproval(); assert.equal((await runtime._queueGuidedQubicBuildStep(loadConfig())).ok, false);
  assert.equal(countBuilds(), before);
});

test('returning during pending setup shares continuation; a reset or moved step prevents late enqueue', async () => {
  for (const change of ['return', 'reset', 'moved']) {
    const cfg = seed(); prepareApproval(); const before = countBuilds();
    let release; const pending = new Promise(resolve => { release = resolve; });
    const gate = createOnboardingGitGate({ readConfig: loadConfig, capability: getGitCapability,
      setupStatus: async () => { await pending; return { setupReady: true }; } });
    const continuation = () => queue.enqueue('qubic', '{}', { onboardingQubicBuild: true }, 'pending_approval');
    const first = gate(loadConfig(), continuation);
    const returning = gate(loadConfig(), continuation); assert.equal(first, returning);
    if (change === 'reset') seed();
    if (change === 'moved') mutateConfig(disk => { disk.settings.apolloGuidedOnboarding.currentStep = 'foundation_agent'; });
    release(); const result = await first;
    if (change === 'return') assert.equal(countBuilds(), before + 1);
    else { assert.equal(result.reason, 'onboarding-moved'); assert.equal(countBuilds(), before); }
    assert.ok(cfg.settings.apolloGuidedOnboarding.sessionId);
  }
});

test('project setup finishing after reset or a moved step preserves the new onboarding state', async () => {
  for (const change of ['reset', 'moved']) {
    seed({ existing: true });
    const { runtime } = mount();
    let release, entered;
    const waiting = new Promise(resolve => { release = resolve; });
    const arrived = new Promise(resolve => { entered = resolve; });
    runtime.retryProjectGitSetup = async slug => { entered(); await waiting; return retryProjectGitSetup(slug); };
    const creation = runtime._createGuidedQubicProjectStep(loadConfig());
    await arrived;
    const before = countBuilds();
    if (change === 'reset') mutateConfig(disk => { disk.settings.apolloGuidedOnboarding = { version: 2, sessionId: 'new-session', currentStep: 'opening' }; });
    else mutateConfig(disk => { disk.settings.apolloGuidedOnboarding.currentStep = 'foundation_agent'; });
    release();
    const result = await creation;
    assert.equal(result.reason, 'onboarding-moved');
    assert.equal(loadConfig().settings.apolloGuidedOnboarding.currentStep, change === 'reset' ? 'opening' : 'foundation_agent');
    assert.equal(countBuilds(), before);
  }
});

test('installer missing, declined, download failed and manual completion leave queue unchanged', async () => {
  const before = countBuilds();
  for (const [result, outcome] of [[{ status: -1, error: { code: 'ENOENT' } }, 'installer_missing'],
    [{ status: -2147023673, stderr: 'User cancelled elevation' }, 'cancelled'],
    [{ status: 1, stderr: 'download network failure' }, 'download_failed'], [{ status: 0 }, 'manual_completion']]) {
    const installed = await installGitPrerequisite({ confirmed: true, machineName: hostname() }, {
      platform: 'win32', runInstaller: async () => result, probe: async () => ({ cause: 'executable_absent', ready: false }) });
    assert.equal(installed.outcome, outcome); assert.equal(countBuilds(), before);
  }
});

test('existing Git identity wins over account prefill and is never written without confirmation', async () => {
  seed(); const globalConfig = readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8');
  try {
    writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Existing Git Name\n[core]\n hooksPath = /dev/null\n');
    const { inspect, invoke } = mount();
    const state = await inspect();
    assert.equal(state.identity.name, 'Existing Git Name'); assert.equal(state.identity.email, 'account@example.invalid');
    assert.doesNotMatch(readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8'), /account@example/);
    assert.equal((await invoke('identity', { identity: { name: 'Account User', email: 'account@example.invalid' } })).statusCode, 400);
    assert.match(readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8'), /Existing Git Name/);
    assert.equal(loadConfig().projects.qubic, undefined);
  } finally { writeFileSync(process.env.GIT_CONFIG_GLOBAL, globalConfig); }
});

test('identity form announces its waiting state once and rejects email-shaped account names', async () => {
  const globalConfig = readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8');
  try {
    writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[core]\n hooksPath = /dev/null\n');
    for (const name of ['', 'account@example.invalid', 'account', 'ACCOUNT']) {
      seed();
      mutateConfig(cfg => { cfg.sivants.name = name; });
      const { inspect, prerequisiteNarrations } = mount();
      assert.equal((await inspect()).identity.name, '');
      await inspect();
      assert.equal(prerequisiteNarrations.length, 1);
      assert.equal(prerequisiteNarrations[0].cause, 'identity_missing');
    }
    seed();
    const { runtime } = mount();
    const events = [];
    runtime.driveApolloOnboardingEvent = (event, context) => events.push({ event, context });
    const result = await runtime._createGuidedQubicProjectStep(loadConfig());
    assert.equal(result.step, 'git_prerequisite');
    assert.equal(loadConfig().projects.qubic, undefined);
    assert.equal(events[0].context.capability.cause, 'identity_missing');
    const driverStart = server.indexOf('  async function _advanceGuidedQubicBuildPhase(');
    const driverEnd = server.indexOf('    if (!answers)', driverStart);
    Object.assign(runtime, {
      normalizeGuidedBuildAnswers: () => null,
      mapGuidedTurnIntentToStepAction: intent => intent.kind === 'proceed' ? 'advance' : 'hold',
    });
    vm.runInContext(server.slice(driverStart, driverEnd) + '\n  }', runtime);
    for (const kind of ['proceed', 'hold']) {
      const blocked = await runtime._advanceGuidedQubicBuildPhase(loadConfig(), { turnIntent: { kind } });
      assert.equal(blocked.step, 'git_prerequisite');
      assert.equal(loadConfig().settings.apolloGuidedOnboarding.currentStep, 'qubic_create');
      assert.equal(loadConfig().projects.qubic, undefined);
    }
    assert.match(server, /_adv.step === 'git_prerequisite'/);
    assert.match(server, /Enter the name and email you want on your saved changes in the panel on the right/);
  } finally { writeFileSync(process.env.GIT_CONFIG_GLOBAL, globalConfig); }
});

test('the first-commit HTTP action rejects absent Git and recovers the same row after prerequisites are ready', async () => {
  const cfg = seed({ existing: true }); const projectRoot = cfg.projects.qubic.path;
  assert.equal(defaultRunGit(projectRoot, ['init', '-b', 'main']).ok, true);
  const id = queue.enqueue('qubic', '[Orbit] Prompt #8123 — fixture', null, 'pending');
  queue.recordLaunchDeferral(id, { gate: 'claim-context', reason: 'Git missing', terminalReason: { state: 'LAUNCH_FAILED', reason: 'git_executable_absent', retryable: false } });
  const source = readFileSync('src/routes/queue.js', 'utf8');
  const start = source.indexOf("  app.post('/queue/:project/:id/first-commit'");
  const end = source.indexOf('\n  app.get(', start);
  let handler;
  const context = { app: { post: (_path, _auth, callback) => { handler = callback; } }, requireLocalhostOrToken() {},
    queueGetById: queue.getById, getDb: queue.getDb, config: cfg, recoveryProjectRoot: () => projectRoot,
    assertGitCapability, getGitCapability, createProjectFirstCommit, prepareRunClaimContextAsync, broadcastDeployEvent() {} };
  vm.runInNewContext(source.slice(start, end), context);
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  process.env.ORBIT_TEST_GIT_PATH = unavailableDirectory;
  const refused = response(); await handler({ params: { project: 'qubic', id } }, refused);
  assert.equal(refused.statusCode, 409); assert.match(refused.body.error, /isn't installed/);
  assert.equal(queue.getById(id).status, 'launch_failed');
  process.env.ORBIT_TEST_GIT_PATH = installedDirectory;
  const accepted = response(); await handler({ params: { project: 'qubic', id } }, accepted);
  assert.equal(accepted.statusCode, 200, JSON.stringify(accepted.body)); assert.equal(accepted.body.created, true);
  assert.equal(JSON.parse(queue.getById(id).terminal_reason).reason, 'project_first_commit_ready');
  assert.equal(defaultRunGit(projectRoot, ['rev-list', '--count', 'HEAD']).stdout, '1');
});

test('execution failures are observed failures; first-commit route and launch use the same prerequisites', async () => {
  const before = countBuilds();
  const broken = gitCapabilityFromResults({ executable: 'present' }, { status: 128, stderr: 'observed failure password=hidden' });
  assert.equal(broken.cause, 'execution_failed'); assert.match(broken.message, /observed failure/);
  assert.doesNotMatch(broken.message, /isn't installed|hidden/);
  const brokenDirectory = join(root, 'broken-git'); mkdirSync(brokenDirectory);
  writeFileSync(join(brokenDirectory, process.platform === 'win32' ? 'git.exe' : 'git'), 'invalid executable');
  process.env.ORBIT_TEST_GIT_PATH = brokenDirectory;
  const observed = await getGitCapability();
  assert.equal(observed.cause, 'execution_failed');
  assert.doesNotMatch(observed.message, /isn't installed/);
  await assert.rejects(prepareRunClaimContextAsync({ projectRoot: root, projectEntry }), error => error.code === 'git_execution_failed');
  assert.equal(countBuilds(), before);
  process.env.ORBIT_TEST_GIT_PATH = installedDirectory;
  const cfg = seed({ existing: true }); const repo = cfg.projects.qubic.path;
  assert.equal(defaultRunGit(repo, ['init', '-b', 'main']).ok, true);
  process.env.ORBIT_TEST_GIT_PATH = unavailableDirectory;
  assert.equal((await getProjectFirstCommitEligibility(repo)).eligible, false);
  await assert.rejects(createProjectFirstCommit(repo), error => error.code === 'git_executable_absent');
  process.env.ORBIT_TEST_GIT_PATH = installedDirectory;
  assert.equal((await getProjectFirstCommitEligibility(repo)).eligible, true);
  const status = await createProjectFirstCommit(repo); assert.equal(status.created, true);
  assert.equal((await getProjectFirstCommitEligibility(repo)).eligible, false);
  assert.equal(defaultRunGit(repo, ['rev-list', '--count', 'HEAD']).stdout, '1');
  const original = readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8');
  writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[core]\n hooksPath = /dev/null\n');
  assert.equal((await getGitCapability()).cause, 'identity_missing');
  assert.equal((await getProjectFirstCommitEligibility(repo)).eligible, false);
  await assert.rejects(createProjectFirstCommit(repo), error => error.code === 'git_identity_missing');
  writeFileSync(process.env.GIT_CONFIG_GLOBAL, original);
});

test('Git executor timeouts are transient while real Git failures keep their existing classification', async () => {
  const timeout = Object.assign(new Error('git --version timed out after 30000ms; diagnostics={"waitingOn":"git-process"}'), { code: 'ETIMEDOUT' });
  const versionTimeout = await getGitCapability({ directory: root, refresh: false, runGit: async () => { throw timeout; } });
  assert.equal(versionTimeout.cause, 'execution_timeout');
  assert.match(versionTimeout.message, /Git was too slow to answer while Orbit was busy/);
  assert.throws(() => assertGitCapability(versionTimeout), error => {
    assert.equal(error.code, 'git_execution_timeout');
    assert.equal(error.retryable, true);
    assert.equal(error.terminalReason.retryable, true);
    assert.doesNotMatch(error.message, /Repair Git configuration/);
    return true;
  });

  let identityProbe = 0;
  const identityTimeout = await getGitCapability({ directory: root, refresh: false, runGit: async (_cwd, args) => {
    if (args[0] === '--version') return { status: 0, stdout: 'git version test' };
    identityProbe++;
    throw timeout;
  } });
  assert.equal(identityProbe, 1);
  assert.equal(identityTimeout.cause, 'execution_timeout');
  assert.throws(() => assertGitCapability(identityTimeout), error => error.retryable === true);

  const launchId = queue.enqueue('git-timeout-launch', '[Orbit] Prompt #8464 — Git timeout retry', null, 'pending');
  const attemptId = 'git-capability-timeout-launch-attempt';
  queue.getDb().prepare("UPDATE prompts SET status = 'launching', launch_state = 'claimed', launch_attempt_id = ?, claimed_by = 'test-launcher' WHERE id = ?")
    .run(attemptId, launchId);
  const { createLaunchStageDeadlineController } = await import('../src/launch-stage-deadline.js');
  let timerCallback = null;
  let rejectProbe;
  const controller = createLaunchStageDeadlineController({
    rowId: launchId,
    launchAttemptId: attemptId,
    persistStage: () => ({ changed: true }),
    persistTimeout: () => ({ changed: true }),
    setTimer: callback => { timerCallback = callback; return { unref() {} }; },
    clearTimer: () => {},
  });
  const launchOperation = controller.run('git_identity_acl', () => new Promise((_resolve, reject) => { rejectProbe = reject; }), { timeoutMs: 7 });
  while (!timerCallback || !rejectProbe) await new Promise(resolve => setImmediate(resolve));
  timerCallback();
  await Promise.resolve();
  rejectProbe(Object.assign(new Error(identityTimeout.message), { code: 'ETIMEDOUT', retryable: true }));
  let launchStageTimeout;
  await assert.rejects(launchOperation, error => {
    launchStageTimeout = error;
    assert.equal(error.code, 'LAUNCH_STAGE_TIMEOUT');
    assert.equal(error.operationSettled, true);
    assert.equal(error.operationError?.code, 'ETIMEDOUT');
    assert.equal(error.operationError?.retryable, true);
    return true;
  });
  const launchResult = queue.recordLaunchAttemptFailure(launchId, identityTimeout.message, {
    launchAttemptId: attemptId,
    claimedBy: 'test-launcher',
    failureStage: 'git_identity_acl',
    failureClass: 'stage_timeout',
    operationSettled: true,
    hardFailureSignal: false,
    maxAttempts: 3,
    baseBackoffMs: 1,
    maxBackoffMs: 1,
    now: new Date('2026-09-11T00:00:00.000Z'),
  });
  assert.equal(launchResult.changed, true);
  assert.equal(queue.getById(launchId).status, 'retrying');
  assert.equal(queue.getById(launchId).launch_state, 'retry_scheduled');
  assert.equal(queue.getById(launchId).hard_provisioning_failure_streak, 0);
  const launcherSource = readFileSync('src/server.js', 'utf8');
  const timeoutSettlement = launcherSource.slice(launcherSource.indexOf('async function _settleTimedOutLaunchClaim'), launcherSource.indexOf('async function _failUnregisteredLaunchClaim'));
  assert.match(timeoutSettlement, /operationError\?\.retryable !== true/);
  assert.match(timeoutSettlement, /hardFailureSignal,/);

  const nonTimeout = await getGitCapability({ directory: root, refresh: false, runGit: async () => {
    throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
  } });
  assert.equal(nonTimeout.cause, 'execution_failed');
  assert.throws(() => assertGitCapability(nonTimeout), error => error.retryable === false && error.code === 'git_execution_failed');
});

test('macOS discovery skips the installer-triggering Git shim and rechecks selected developer tools', () => {
  let toolsInstalled = false;
  const calls = [];
  const selected = '/custom/Developer/usr/bin/git';
  const context = { module: { exports: {} }, process: { platform: 'darwin', env: { PATH: '/usr/bin:/bin' } },
    require(name) {
      if (name === 'node:fs') return { statSync(path) {
        if (path === '/usr/bin/git' || (toolsInstalled && path === selected)) return { isFile: () => true };
        throw new Error('not installed');
      } };
      if (name === 'node:path') return posix;
      if (name === 'node:os') return { homedir: () => '/Users/example' };
      if (name === 'node:async_hooks') return { AsyncLocalStorage };
      throw new Error(`unexpected ${name}`);
    } };
  vm.runInNewContext(readFileSync('src/git-execution-contract.cjs', 'utf8'), context);
  const contract = context.module.exports;
  contract.setGitEnvironmentReader((command, args) => {
    calls.push([command, Array.from(args)]);
    if (!toolsInstalled) throw new Error('developer tools missing');
    return '/custom/Developer\n';
  });
  assert.equal(contract.resolveGitExecution().executable, null);
  toolsInstalled = true;
  contract.refreshGitEnvironment();
  const execution = contract.resolveGitExecution();
  assert.equal(execution.executable, selected);
  assert.equal(execution.env.PATH.split(':')[0], '/custom/Developer/usr/bin');
  assert.ok(calls.every(([command, args]) => command === '/usr/bin/xcode-select' && args.length === 1 && args[0] === '-p'));
});

test('healthy build-only, adopted and nested contracts remain ready; UI controls require explicit actions', async () => {
  const inheritedIndex = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = 'must-not-be-restored';
  assert.equal(resolveGitExecution({ PATH: process.env.PATH }).env.GIT_INDEX_FILE, undefined);
  if (inheritedIndex === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = inheritedIndex;
  assert.equal(projectGitSetupPresentation({ state: 'adopted' }).setupReady, true);
  assert.equal(projectGitSetupPresentation({ state: 'nested_parent_repo', head: 'a'.repeat(40) }).setupReady, true);
  assert.equal(projectGitSetupPresentation({ state: 'nested_parent_repo' }).setupReady, false);
  const cfg = seed({ existing: true });
  cfg.settings.apolloGuidedOnboarding.qubicProjectShown = true;
  cfg.settings.apolloGuidedOnboarding.stepEvidence = { qubic_project_scaffold_valid: { met: true } };
  assert.equal(onboarding.deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding).currentStep, 'qubic_create');
  mutateConfig(disk => { disk.projects.qubic.role = 'build-only'; });
  process.env.ORBIT_TEST_GIT_PATH = unavailableDirectory;
  assert.equal((await getProjectGitSetupStatus('qubic')).setupReady, true);
  process.env.ORBIT_TEST_GIT_PATH = installedDirectory;
  const html = readFileSync('src/dashboard.html', 'utf8');
  const start = html.indexOf('function _onboardingGitPrerequisiteHtml(');
  const end = html.indexOf('\nasync function _onboardingGitAction', start);
  const ui = { esc: String, escJsAttr: String }; vm.runInNewContext(html.slice(start, end), ui);
  const cap = gitCapabilityFromResults({ executable: null });
  assert.match(ui._onboardingGitPrerequisiteHtml({ capability: cap }), /Install Git on|Download Git/);
  assert.match(ui._onboardingGitPrerequisiteHtml({ capability: cap }), /data-machine-name=/);
  assert.doesNotMatch(html.slice(html.indexOf('function _npwStep2()'), html.indexOf('async function _npwBuildScaffold()')), /You don't need it to use Orbit/);
  assert.match(html.slice(html.indexOf('async function _npwDetect()'), html.indexOf('async function _npwDetect()') + 1500), /api\/onboarding\/git-prerequisite/);
  assert.match(ui._onboardingGitPrerequisiteHtml({ capability: { ...cap, cause: 'identity_missing' }, identity: { name: 'Existing Name' } }), /Existing Name|Save and continue/);
  const wizard = { _npw: { slug: 'example', localPath: root, step: 4 }, window: {},
    _npwRerender() {}, _npwSelectedScaffoldFiles: () => [], userSafeErrorMessage: String,
    fetch: async url => ({ json: async () => url === '/projects/create'
      ? { ok: false, setup: { setupReady: false, capability: cap }, error: cap.message }
      : { capability: cap, identity: { name: 'Account Name' } } }) };
  const createStart = html.indexOf('async function _npwCreate()');
  vm.runInNewContext(html.slice(createStart, html.indexOf('\n// ── Step 5:', createStart)), wizard);
  await wizard._npwCreate();
  assert.equal(wizard._npw.gitSetup.capability.cause, 'executable_absent');
  assert.equal(wizard._npw.gitSetup.identity.name, 'Account Name');
  assert.notEqual(wizard._npw.created, true);
  assert.ok(existsSync(cfg.projects.qubic.path));
});

test('both Git card placements use scoped controls and theme-aware styling', () => {
  const html = readFileSync('src/dashboard.html', 'utf8');
  const css = readFileSync('src/modules/onboarding-git-prerequisite.css', 'utf8');
  const start = html.indexOf('function _onboardingGitPrerequisiteHtml(');
  const ui = { esc: String, escJsAttr: String };
  vm.runInNewContext(html.slice(start, html.indexOf('\nasync function _onboardingGitAction', start)), ui);
  for (const slug of ['', 'new-project']) {
    const card = ui._onboardingGitPrerequisiteHtml({ capability: {
      cause: 'identity_missing', machineName: 'test', message: 'Set your identity',
    }, identity: { email: 'account@example.invalid' } }, slug);
    assert.match(card, /class="onboarding-git-prerequisite"/);
    assert.match(card, /placeholder="Your name"/);
    assert.match(card, /class="onboarding-git-prerequisite-action"/);
    assert.match(card, /role="alert"/);
  }
  assert.match(html, /href="\/modules\/onboarding-git-prerequisite.css"/);
  assert.match(css, /flex-direction: column/);
  assert.match(css, /width: 100%/);
  assert.match(css, /font-size: 13.5px/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  const tokens = readFileSync('src/theme-tokens.css', 'utf8');
  for (const token of ['primary', 'on-primary', 'surface', 'on-surface', 'outline-variant', 'error']) {
    assert.ok(tokens.includes(`--theme-color-${token}:`));
  }
  assert.match(tokens, /:root.dark/);
});
