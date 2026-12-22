import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });
const root = mkdtempSync(join(scratchRoot, 'config-provisioning-boundary-'));
const configDir = join(root, 'state');
const projectPath = join(root, 'peer-project');
mkdirSync(join(projectPath, '.git', 'info'), { recursive: true });
mkdirSync(configDir, { recursive: true });
writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'peer-project' }), 'utf8');
writeFileSync(join(projectPath, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');

const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = configDir;

const { loadConfig } = await import('../src/config.js');
const {
  auditIsolationPrerequisites,
  poolWorkerRuntime,
} = await import('../src/worktree-isolation-prerequisites.js');
const { reconcileProjectWorktreeScaffold } = await import('../src/project-worktree-scaffolding.js');
const { resolveIsolationClaimContext } = await import('../src/spawn/spawn-claude-code.js');

test.after(() => {
  if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  rmSync(root, { recursive: true, force: true });
});

test('loadConfig does not block a native-module-free peer on worker runtime metadata', () => {
  const workerRuntime = poolWorkerRuntime();
  const configuredRuntime = workerRuntime.type === 'electron' ? 'node' : 'electron';
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    port: 4853,
    projectsRoot: root,
    memtrace: { workspaceMode: 'parent', workspacePath: root },
    _handoffDefaultModeMigrationCompleted: true,
    projects: {
      peer: {
        path: projectPath,
        display_name: 'Peer',
        role: 'owned',
        handoffDefaultMode: 'inherit',
        nextPromptNumber: 1,
        settings: {
          worktree: {
            isolation: 'required',
            dependencyMode: 'pool',
            nativeRuntime: configuredRuntime,
            nativeModules: [],
            provision: { command: 'npm', args: ['ci'], timeoutMs: 900_000 },
            prepare: null,
            managedByOrbit: true,
            scaffoldVersion: 1,
          },
        },
      },
    },
  }), 'utf8');

  const config = loadConfig();
  const [readiness] = auditIsolationPrerequisites({
    projects: config.projects,
    workerRuntime,
  });

  assert.equal(readiness.slug, 'peer');
  assert.equal(readiness.provisionable, true);
  assert.equal(readiness.reason, 'dependency pool is missing; explicit operator provisioning is required');
  assert.equal(existsSync(join(projectPath, '.git', 'info', 'exclude')), false);
});

test('the queued-work provisioning boundary heals a legacy project scaffold explicitly', async () => {
  const legacyProject = { path: projectPath };
  let reconciliations = 0;
  let preparedProject = null;

  const result = await resolveIsolationClaimContext({
    captureStrandedWorkBeforeClaim: async () => {},
    completeHeldCommitsBeforeClaim: async () => ({ safeToClaim: true }),
    db: {},
    log: () => {},
    prepareRunClaimContext: async ({ projectEntry }) => {
      preparedProject = projectEntry;
      return { enabled: true, worktreeConfig: projectEntry.settings.worktree };
    },
    projectConfig: legacyProject,
    projectRoot: projectPath,
    reconcileProjectScaffold: ({ projectConfig, slug }) => {
      reconciliations += 1;
      reconcileProjectWorktreeScaffold(projectConfig, { scaffoldWhenMissing: true, slug });
      return projectConfig;
    },
    runIndexJanitor: async () => ({ ran: false }),
    slug: 'peer',
  });

  assert.equal(result.shouldContinue, true);
  assert.equal(reconciliations, 1);
  assert.equal(preparedProject, legacyProject);
  assert.equal(result.claimContext.worktreeConfig.dependencyMode, 'pool');
  assert.equal(legacyProject.settings.worktree.managedByOrbit, true);
});
