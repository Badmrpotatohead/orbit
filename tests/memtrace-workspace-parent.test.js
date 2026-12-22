import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import {
  buildMemtraceWorkspaceLaunchConfig,
  detectMemtraceWorkspaceMismatch,
  findMemtraceRepoByProjectPath,
  normalizeMemtracePath,
  resolveMemtraceRepoIdFromRepos,
  resolveMemtraceWorkspaceSettings,
  validateMemtraceWorkspaceIdentity,
} from '../src/memtrace-workspace.js';

const require = createRequire(import.meta.url);
const { withWorkspaceEvidence } = require('../electron/async-process-inspection.cjs');

// buildMemtraceWorkspaceLaunchConfig/resolveMemtraceWorkspaceSettings resolve
// their cwd/workspacePath with node:path's platform-native path module (see
// src/memtrace-workspace.js), unlike normalizeMemtracePath itself, which
// detects a Windows-looking string and forces path.win32 regardless of host.
// A hardcoded "C:\..." literal is absolute under win32 rules but NOT under
// POSIX rules, so on macOS/Linux path.resolve() would silently prepend cwd to
// it before these tests ever call normalizeMemtracePath to compare. Using a
// platform-appropriate absolute root keeps the fixture realistic everywhere.
const PROJECTS_ROOT = process.platform === 'win32' ? 'C:\\Sivants Projects' : '/Sivants Projects';
const ORBIT_ROOT = join(PROJECTS_ROOT, 'Orbit');
const BLC_ROOT = join(PROJECTS_ROOT, 'BLC');

test('parent workspace launch uses parent cwd and start workspace args', () => {
  const spec = buildMemtraceWorkspaceLaunchConfig({
    workspaceMode: 'parent',
    workspacePath: PROJECTS_ROOT,
    projectRoot: ORBIT_ROOT,
  });

  assert.equal(normalizeMemtracePath(spec.cwd), normalizeMemtracePath(PROJECTS_ROOT));
  assert.deepEqual(spec.args, ['start', '--workspace', spec.workspacePath, '--no-browser']);
});

test('single workspace launch uses Orbit cwd', () => {
  const spec = buildMemtraceWorkspaceLaunchConfig({
    workspaceMode: 'single',
    workspacePath: ORBIT_ROOT,
    projectRoot: ORBIT_ROOT,
  });

  assert.equal(normalizeMemtracePath(spec.cwd), normalizeMemtracePath(ORBIT_ROOT));
  assert.deepEqual(spec.args, ['start', '--workspace', spec.workspacePath, '--no-browser']);
});

test('named workspace launch passes the NAME through, never a resolved path', () => {
  const spec = buildMemtraceWorkspaceLaunchConfig({
    workspaceMode: 'named',
    workspaceName: 'core',
    requiredRepoPaths: [` ${ORBIT_ROOT} `, BLC_ROOT],
    projectRoot: ORBIT_ROOT,
  });

  // The name must reach the daemon verbatim — path.resolve('core') would turn it
  // into a bogus absolute path and the daemon would create an empty folder group.
  assert.deepEqual(spec.args, ['start', '--workspace', 'core', '--no-browser', '--bless-workspace']);
  assert.equal(spec.workspaceMode, 'named');
  assert.equal(spec.workspaceName, 'core');
  assert.equal(spec.workspacePath, null);
  assert.deepEqual(spec.requiredRepoPaths, [ORBIT_ROOT, BLC_ROOT]);
  assert.equal(normalizeMemtracePath(spec.cwd), normalizeMemtracePath(ORBIT_ROOT));
});

test('named mode with a blank name falls back to a path-based mode, not a broken name', () => {
  const spec = buildMemtraceWorkspaceLaunchConfig({
    workspaceMode: 'named',
    workspaceName: '   ',
    workspacePath: 'C:\\Sivants Projects',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
  });

  // Empty name must not produce `--workspace ''`; it degrades to the requested path.
  assert.notEqual(spec.workspaceMode, 'named');
  assert.ok(spec.args.includes('--workspace'));
  assert.ok(!spec.args.includes(''));
});

test('server workspace settings preserve a configured named workspace', () => {
  const settings = resolveMemtraceWorkspaceSettings({
    sourceConfig: { memtrace: { workspaceMode: 'named', workspaceName: 'core' } },
    projectRoot: ORBIT_ROOT,
    defaultWorkspacePath: PROJECTS_ROOT,
  });

  assert.equal(settings.workspaceMode, 'named');
  assert.equal(settings.workspaceName, 'core');
  assert.equal(settings.workspacePath, null);
  assert.equal(normalizeMemtracePath(settings.defaultWorkspacePath), normalizeMemtracePath(PROJECTS_ROOT));
});

test('Windows path normalization matches slash, case, and trailing separators', () => {
  const repos = [
    { repo_id: 'blc-live', path: 'c:/sivants projects/blc/' },
  ];
  const match = findMemtraceRepoByProjectPath(repos, 'C:\\Sivants Projects\\BLC');
  assert.equal(match.repoId, 'blc-live');
});

test('stale cached memtraceRepoId cannot override live path evidence', () => {
  const repos = [
    { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
    { repo_id: 'blc-live', path: 'C:\\Sivants Projects\\BLC' },
  ];
  const repoId = resolveMemtraceRepoIdFromRepos(repos, {
    projectPath: 'C:\\Sivants Projects\\BLC',
    cachedRepoId: 'orbit',
  });
  assert.equal(repoId, 'blc-live');
});

test('exact workspace mismatch reports actual data directory only when exposed', () => {
  const mismatch = detectMemtraceWorkspaceMismatch({
    workspaceMode: 'parent',
    workspacePath: 'C:\\Sivants Projects',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    health: { data_dir: 'C:\\Sivants Projects\\Orbit\\.memdb' },
  });

  assert.equal(mismatch.kind, 'workspace-mismatch');
  assert.equal(mismatch.exact, true);
  assert.match(mismatch.message, /Expected .*\.memdb/i);
});

test('suspected workspace mismatch does not claim exact data-dir verification', () => {
  const mismatch = detectMemtraceWorkspaceMismatch({
    workspaceMode: 'parent',
    workspacePath: 'C:\\Sivants Projects',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    daemonCwd: 'C:\\Sivants Projects\\Orbit',
    repos: [{ repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' }],
  });

  assert.equal(mismatch.kind, 'suspected-workspace-mismatch');
  assert.equal(mismatch.exact, false);
  assert.match(mismatch.message, /Orbit repo workspace/);
});

test('named workspace rejects a responsive Orbit-only store', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    repos: [{ repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' }],
  });

  assert.equal(identity.state, 'wrong');
  assert.equal(identity.kind, 'workspace-mismatch');
  assert.match(identity.message, /only the Orbit repository/i);
});

test('named workspace accepts a live core owner with Orbit and BLC', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    health: { workspace_name: 'core', data_dir: 'C:\\Users\\orbit-user\\.memtrace\\workspaces\\core' },
    repos: [
      { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
      { repo_id: 'blc', path: 'C:\\Sivants Projects\\BLC' },
    ],
    requiredRepoPaths: ['C:\\Sivants Projects\\Orbit', 'C:\\Sivants Projects\\BLC'],
  });

  assert.equal(identity.state, 'correct');
  assert.equal(identity.actualWorkspaceName, 'core');
});

test('named workspace accepts a full required roster without workspace-name evidence', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    repos: [
      { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
      { repo_id: 'blc', path: 'C:\\Sivants Projects\\BLC' },
    ],
    requiredRepoPaths: ['C:\\Sivants Projects\\Orbit', 'C:\\Sivants Projects\\BLC'],
  });

  assert.equal(identity.state, 'correct');
  assert.equal(identity.actualWorkspaceName, null);
});

test('named workspace command-line evidence confirms the matching owner', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    processInfo: withWorkspaceEvidence({
      commandLine: 'memtrace.exe start --workspace core --no-browser --bless-workspace',
    }),
    repos: [
      { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
      { repo_id: 'blc', path: 'C:\\Sivants Projects\\BLC' },
    ],
    requiredRepoPaths: ['C:\\Sivants Projects\\Orbit', 'C:\\Sivants Projects\\BLC'],
  });

  assert.equal(identity.state, 'correct');
  assert.equal(identity.actualWorkspaceName, 'core');
});

test('named workspace exact name mismatch still blocks a full roster', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    processInfo: { workspace: 'other' },
    repos: [
      { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
      { repo_id: 'blc', path: 'C:\\Sivants Projects\\BLC' },
    ],
    requiredRepoPaths: ['C:\\Sivants Projects\\Orbit', 'C:\\Sivants Projects\\BLC'],
  });

  assert.equal(identity.state, 'wrong');
  assert.equal(identity.exact, true);
  assert.equal(identity.actualWorkspaceName, 'other');
});

test('named workspace missing a required repository still blocks', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    repos: [
      { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
      { repo_id: 'image-studio', path: 'C:\\Sivants Projects\\Image Studio' },
    ],
    requiredRepoPaths: ['C:\\Sivants Projects\\Orbit', 'C:\\Sivants Projects\\BLC'],
  });

  assert.equal(identity.state, 'wrong');
  assert.deepEqual(identity.missingRequiredRepoPaths, ['C:\\Sivants Projects\\BLC']);
});

test('named workspace fails closed when live identity is unavailable', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    repos: [],
  });

  assert.equal(identity.state, 'inconclusive');
  assert.equal(identity.kind, 'workspace-identity-unavailable');
});

test('a stale core label cannot make a newly observed Orbit-only owner correct', () => {
  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'named',
    workspaceName: 'core',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    health: { workspace_name: 'core' },
    repos: [{ repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' }],
  });

  assert.equal(identity.state, 'wrong');
});
