import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });
const root = mkdtempSync(join(scratchRoot, 'orbit-registration-5695-'));
const configDir = join(root, 'orbit-config');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;

const configPath = join(configDir, 'config.json');
const configModule = await import('../src/config.js');
const registrationModule = await import('../src/project-registration.js');
const scaffoldModule = await import('../src/project-scaffold.js');

const {
  mutateConfig,
  patchProject,
} = configModule;
const {
  PROJECT_REGISTRATION_SOURCES,
  finalizeProjectRegistration,
  getPendingRegistrationSettlementCountForTests,
  registerProject,
} = registrationModule;

test.after(() => rmSync(root, { recursive: true, force: true }));

function resetConfig(value = {}) {
  writeFileSync(configPath, JSON.stringify({
    port: 4853,
    settings: { onboardingMilestones: {} },
    projects: {},
    ...value,
  }, null, 2), 'utf8');
}

function diskConfig() {
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

function input(slug, path, source = PROJECT_REGISTRATION_SOURCES.NEW_LOCAL_IMPORT) {
  return { slug, path, displayName: `Display ${slug}`, source };
}

test('one shared config lock preserves milestone and project patch changes in both orderings', () => {
  const projectPath = join(root, 'lock-project');
  const initial = { path: projectPath, display_name: 'Lock Project', handoffDefaultMode: 'inherit' };

  resetConfig({ projects: { lock: initial } });
  mutateConfig((config) => { config.settings.onboardingMilestones.firstProjectImported = true; });
  patchProject('lock', { memtraceRepoId: 'repo-after-milestone' });
  let saved = diskConfig();
  assert.equal(saved.settings.onboardingMilestones.firstProjectImported, true);
  assert.equal(saved.projects.lock.memtraceRepoId, 'repo-after-milestone');

  resetConfig({ projects: { lock: initial } });
  patchProject('lock', { memtraceRepoId: 'repo-before-milestone' });
  mutateConfig((config) => { config.settings.onboardingMilestones.firstProjectImported = true; });
  saved = diskConfig();
  assert.equal(saved.settings.onboardingMilestones.firstProjectImported, true);
  assert.equal(saved.projects.lock.memtraceRepoId, 'repo-before-milestone');
});

test('canonical registration owns normalization, defaults, ids, colors, unknown fields, and duplicate semantics', async () => {
  resetConfig();
  const projectPath = join(root, 'canonical-project');
  const first = registerProject(input('Canonical Project', projectPath));
  assert.match(first.record.id, /^project_[0-9a-f-]{36}$/);
  assert.equal(first.record.path, resolve(projectPath));
  assert.equal(first.record.display_name, 'Display Canonical Project');
  assert.equal(first.record.context_dir, 'context');
  assert.equal(first.record.completion_log, 'COMPLETION_LOG.md');
  assert.equal(first.record.status, 'active');
  assert.equal(first.record.progress, 0);
  assert.equal(first.record.nextPromptNumber, 1);
  assert.equal(first.record.handoffDefaultMode, 'inherit');
  assert.equal(first.record.role, 'owned');
  assert.equal(first.record.colorIndex, 0);
  assert.equal(first.record.memtraceRepoId, null);
  assert.deepEqual(first.record.settings.worktree, {
    isolation: 'required',
    dependencyMode: 'none',
    nativeRuntime: 'node',
    nativeModules: [],
    provision: null,
    prepare: null,
    managedByOrbit: true,
    scaffoldVersion: 1,
  });

  const same = registerProject(input('canonical project', join(projectPath, '.')));
  assert.deepEqual(same.record, first.record);
  assert.equal(Object.keys(diskConfig().projects).length, 1);

  const beforeConflict = readFileSync(configPath, 'utf8');
  assert.throws(
    () => registerProject(input('canonical-project', join(root, 'different-path'))),
    /different path/,
  );
  assert.equal(readFileSync(configPath, 'utf8'), beforeConflict);
  assert.throws(
    () => registerProject(input('another-slug', projectPath)),
    /already registered as 'canonical-project'/,
  );
  assert.equal(readFileSync(configPath, 'utf8'), beforeConflict);
  assert.throws(
    () => registerProject({ ...input('unknown', join(root, 'unknown')), callerRecord: {} }),
    /Unknown project registration field/,
  );

  await Promise.all([first.settlement, same.settlement]);
});

test('registration refuses a project ID that was retired by removal', () => {
  const retiredId = 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  resetConfig({ retiredProjectIds: [retiredId] });
  assert.throws(
    () => registerProject({ ...input('retired-project', join(root, 'retired-project')), projectId: retiredId }),
    /has been retired and cannot be registered/,
  );
  assert.equal(diskConfig().projects['retired-project'], undefined);
});

test('registration selects a deterministic dependency pool when an npm lockfile exists', async () => {
  resetConfig();
  const projectPath = join(root, 'npm-locked-project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'npm-locked-project' }), 'utf8');
  writeFileSync(join(projectPath, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');

  const registration = registerProject(input('npm-locked-project', projectPath));
  assert.deepEqual(registration.record.settings.worktree, {
    isolation: 'required',
    dependencyMode: 'pool',
    nativeRuntime: 'node',
    nativeModules: [],
    provision: { command: 'npm', args: ['ci'], timeoutMs: 900_000 },
    prepare: null,
    managedByOrbit: true,
    scaffoldVersion: 1,
  });
  await registration.settlement;
});

test('#6460 registration preserves configured published and workspace branch identities', async () => {
  resetConfig();
  const projectPath = join(root, 'workspace-branch-project');
  const registration = registerProject({
    ...input('workspace-branch-project', projectPath),
    gitPublish: { mode: 'commit-only', branch: 'published/arbitrary-v3' },
    workspaceBranch: 'developer/arbitrary-v3',
  });
  assert.equal(registration.record.gitPublish.branch, 'published/arbitrary-v3');
  assert.equal(registration.record.settings.worktree.workspaceBranch, 'developer/arbitrary-v3');
  const repeated = registerProject(input('workspace-branch-project', projectPath));
  assert.equal(repeated.record.settings.worktree.workspaceBranch, 'developer/arbitrary-v3');
  await Promise.all([registration.settlement, repeated.settlement]);
});

test('settlement resolves after success and failure, distinguishes repeated attempts, and cleans up', async () => {
  resetConfig();
  const projectPath = join(root, 'settlement-project');
  let releaseFirst;
  let releaseSecond;
  const firstGate = new Promise((resolvePromise) => { releaseFirst = resolvePromise; });
  const secondGate = new Promise((resolvePromise) => { releaseSecond = resolvePromise; });
  let calls = 0;
  const finalize = (_slug, registrationId) => {
    calls += 1;
    return (calls === 1 ? firstGate : secondGate).then(() => ({ registrationId }));
  };

  const first = registerProject(input('repeat', projectPath), { finalize });
  const second = registerProject(input('repeat', projectPath), { finalize });
  assert.notEqual(first.registrationId, second.registrationId);
  assert.equal(getPendingRegistrationSettlementCountForTests(), 2);
  releaseSecond();
  const secondTerminal = await second.settlement;
  assert.equal(secondTerminal.status, 'succeeded');
  assert.equal(secondTerminal.registrationId, second.registrationId);
  releaseFirst();
  const firstTerminal = await first.settlement;
  assert.equal(firstTerminal.registrationId, first.registrationId);

  const failed = registerProject(input('repeat', projectPath), {
    finalize: async () => { throw new Error('finalizer exploded'); },
  });
  const failureTerminal = await failed.settlement;
  assert.equal(failureTerminal.status, 'failed');
  assert.equal(failureTerminal.error, 'finalizer exploded');
  assert.equal(getPendingRegistrationSettlementCountForTests(), 0);
});

test('six-funnel behavioral matrix uses the same coordinator-owned canonical record', async () => {
  resetConfig();
  const matrix = [
    ['New / local Import', PROJECT_REGISTRATION_SOURCES.NEW_LOCAL_IMPORT],
    ['Qubic onboarding', PROJECT_REGISTRATION_SOURCES.QUBIC_ONBOARDING],
    ['Guided Qubic', PROJECT_REGISTRATION_SOURCES.GUIDED_QUBIC],
    ['MCP create-project', PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT],
    ['Cross-node import', PROJECT_REGISTRATION_SOURCES.CROSS_NODE_IMPORT],
    ['CLI', PROJECT_REGISTRATION_SOURCES.CLI],
  ];
  const settlements = [];
  matrix.forEach(([name, source], index) => {
    const nodeMetadata = source === PROJECT_REGISTRATION_SOURCES.CROSS_NODE_IMPORT
      ? { sourceNode: 'Remote Mac', sourceNodeId: 'node-remote', color: '#123456', colorIndex: 5 }
      : {};
    const result = registerProject({
      slug: `Funnel ${index + 1}`,
      path: join(root, `funnel-${index + 1}`),
      displayName: name,
      source,
      ...nodeMetadata,
    });
    assert.match(result.record.id, /^project_/);
    assert.equal(result.record.display_name, name);
    assert.equal(result.record.context_dir, 'context');
    assert.equal(result.record.status, 'active');
    if (source === PROJECT_REGISTRATION_SOURCES.CROSS_NODE_IMPORT) {
      assert.equal(result.record.sourceNode, 'Remote Mac');
      assert.equal(result.record.sourceNodeId, 'node-remote');
      assert.equal(result.record.color, '#123456');
      assert.equal(result.record.colorIndex, 5);
    }
    settlements.push(result.settlement);
  });
  assert.equal(Object.keys(diskConfig().projects).length, 6);
  await Promise.all(settlements);
});

test('all six production funnels name the shared coordinator and Qubic awaits phase one only', () => {
  const settings = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  const onboarding = readFileSync(new URL('../src/routes/onboarding.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const scaffold = readFileSync(new URL('../src/project-scaffold.js', import.meta.url), 'utf8');
  const cli = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');

  assert.match(settings, /registerProject\([\s\S]*PROJECT_REGISTRATION_SOURCES\.NEW_LOCAL_IMPORT/);
  assert.match(onboarding, /registerProject\([\s\S]*PROJECT_REGISTRATION_SOURCES\.QUBIC_ONBOARDING/);
  assert.match(server, /await _installQubicProjectShared\?\.\([\s\S]*PROJECT_REGISTRATION_SOURCES\.GUIDED_QUBIC/);
  assert.match(scaffold, /registerProject\([\s\S]*PROJECT_REGISTRATION_SOURCES\.MCP_CREATE_PROJECT/);
  assert.match(server, /registerProject\([\s\S]*PROJECT_REGISTRATION_SOURCES\.CROSS_NODE_IMPORT/);
  assert.match(cli, /registerProject\([\s\S]*PROJECT_REGISTRATION_SOURCES\.CLI/);

  const scaffoldAt = onboarding.indexOf("scaffoldProject(qubicDir, 'Qubic'");
  const registerAt = onboarding.indexOf('const registration = registerProject(registrationInput)', scaffoldAt);
  assert.ok(scaffoldAt >= 0 && registerAt > scaffoldAt, 'Qubic must scaffold fully before phase-one registration');
  assert.match(server, /async function _createGuidedQubicProjectStep/);
  assert.doesNotMatch(server, /void _installQubicProjectShared/);
  assert.doesNotMatch(server, /await .*\.settlement/);
});

test('registration failure preserves prepared files and reaches the MCP caller', async () => {
  resetConfig({
    projects: {
      collision: { path: join(root, 'registered-elsewhere'), handoffDefaultMode: 'inherit' },
    },
  });
  const preparedPath = join(root, 'preserved-scaffold');
  await assert.rejects(
    scaffoldModule.createRegisteredProject({
      slug: 'collision',
      name: 'Collision',
      projectPath: preparedPath,
      initializeGit: false,
    }),
    /different path/,
  );
  assert.equal(existsSync(preparedPath), true);
});

test('the old config insertion primitive stays private and finalization keeps Git writes out of the coordinator', () => {
  const configSource = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  const registrationSource = readFileSync(new URL('../src/project-registration.js', import.meta.url), 'utf8');
  assert.doesNotMatch(configSource, /export function addProject/);
  assert.equal(configModule.addProject, undefined);
  assert.doesNotMatch(registrationSource, /child_process|initGitIfNeeded|setupLocalGit/);
  assert.match(registrationSource, /discoverProjectGit/);
  assert.match(registrationSource, /patchProject\(slug, \(current\)/);
  assert.doesNotMatch(finalizeProjectRegistration.toString(), /loadConfig|mutateConfig/);
  assert.deepEqual(finalizeProjectRegistration('noop', 'registration-1'), {
    status: 'succeeded', slug: 'noop', registrationId: 'registration-1',
  });
});
