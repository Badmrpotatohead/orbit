import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import toml from '@iarna/toml';
import { git } from './helpers/git.mjs';
import { resolveHarnessAuthority, buildOpenCodePermission, mergeOpenCodeRuntimePermission } from '../src/harness-permissions.js';
import { resolveLinkedWorktreeGitBoundary, linkedGitLaunchDecision, prepareLinkedWorktreeGitPolicy } from '../src/linked-worktree-git-boundary.js';
import { buildCodexExecArgs, buildCodexInteractiveArgs } from '../src/agent-cli-spawn.js';
import { defaultAgentPreamble, migratePlatformAgentPreambles, LEGACY_WINDOWS_AGENT_PREAMBLE } from '../src/platform-agent-preamble.js';

test('empty harness config resolves a queued bounded Codex launch with network, Git and scratch writes', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-boundary-8200-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const worktree = join(root, 'run');
  const scratch = join(root, 'scratch');
  mkdirSync(repo); mkdirSync(scratch);
  git(repo, ['init', '-q']);
  writeFileSync(join(repo, 'owned.txt'), 'base');
  git(repo, ['add', 'owned.txt']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  git(repo, ['worktree', 'add', '-qb', 'run/q12858', worktree]);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: worktree, repositoryRoot: repo, queueRowId: 12858 });
  const requested = resolveHarnessAuthority({ config: { settings: {} }, projectSlug: 'orbit', runner: 'codex' });
  const launchSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(launchSource, /_codexSpawnArgs\.splice\(_codexSpawnArgs\.length - 1, 0, '--ignore-user-config'\)/);
  assert.match(launchSource, /const _ptyCodexInteractiveArgs = buildCodexInteractiveArgs\(/);
  assert.equal(requested.executionBoundary, 'workspace-only');
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(linkedGitLaunchDecision({ linked: boundary.linked, executionBoundary: requested.executionBoundary, runner: 'codex', platform }).sandboxed, true);
    const policy = prepareLinkedWorktreeGitPolicy({ boundary, runner: 'codex', queueRowId: 12858, platform, supplementalReadWriteDirs: [scratch] });
    const args = buildCodexExecArgs({ codexCwd: worktree, prompt: 'execute' });
    args.splice(args.indexOf('--dangerously-bypass-approvals-and-sandbox'), 1);
    args.splice(args.length - 1, 0, '--ignore-user-config', ...policy.args);
    const effective = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-c') Object.assign(effective, toml.parse(args[++i]));
    }
    assert.equal(effective.approval_policy, 'never');
    assert.ok(policy.args.includes('shell_environment_policy.inherit="all"'));
    assert.equal(effective.default_permissions, 'orbit_linked_git');
    const profile = effective.permissions.orbit_linked_git;
    assert.equal(profile.extends, ':workspace');
    assert.equal(profile.network.enabled, true);
    for (const path of [boundary.commonDir, boundary.gitDir, realpathSync.native(scratch)]) {
      assert.equal(profile.filesystem[path.replaceAll('\\', '/')], 'write');
    }
    assert.equal(profile.filesystem[':root'], 'read');
    assert.doesNotMatch(args.join(' '), /danger-full-access|dangerously-bypass/);
    const interactive = buildCodexInteractiveArgs({ codexCwd: worktree, authorityArgs: policy.args });
    assert.equal(interactive.includes('--ignore-user-config'), false);
    assert.equal(interactive.includes('exec'), false);
    assert.equal(interactive.includes(policy.args[1]), true);
  }
  const grok = prepareLinkedWorktreeGitPolicy({ boundary, runner: 'grok', queueRowId: 12858, platform: 'darwin', supplementalReadWriteDirs: [scratch] });
  t.after(() => grok.cleanup());
  const grokConfig = toml.parse(readFileSync(join(worktree, '.grok', 'sandbox.toml'), 'utf8'));
  const profile = Object.values(grokConfig.profiles)[0];
  assert.equal(profile.restrict_network, false);
  for (const path of [boundary.commonDir, boundary.gitDir, realpathSync.native(scratch)]) assert.ok(profile.read_write.includes(path.replaceAll('\\', '/')));
});

test('platform preambles migrate exact legacy matches once and preserve customized values', () => {
  const configSource = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  assert.match(configSource, /agentPreamble: defaultAgentPreamble\(\)/);
  assert.match(configSource, /const migratedPlatformPreambles = migratePlatformAgentPreambles\(cfg, \{ log: _logToOrbit \}\)/);
  assert.match(configSource, /configMigrationRequired = migratedPlatformPreambles \|\|/);
  assert.equal(defaultAgentPreamble('win32'), LEGACY_WINDOWS_AGENT_PREAMBLE);
  for (const platform of ['darwin', 'linux']) {
    const custom = `${LEGACY_WINDOWS_AGENT_PREAMBLE} customized`;
    const cfg = { projects: { old: { agentPreamble: LEGACY_WINDOWS_AGENT_PREAMBLE }, custom: { agentPreamble: custom }, missing: {} } };
    const logs = [];
    assert.equal(migratePlatformAgentPreambles(cfg, { platform, log: line => logs.push(line) }), true);
    assert.equal(cfg.projects.old.agentPreamble, defaultAgentPreamble(platform));
    assert.match(cfg.projects.old.agentPreamble, /Shell: zsh\/bash.*TZ=America\/New_York date/);
    assert.equal(cfg.projects.custom.agentPreamble, custom);
    assert.equal(cfg.projects.missing.agentPreamble, undefined);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Project "old"/);
    assert.equal(migratePlatformAgentPreambles(cfg, { platform, log: line => logs.push(line) }), false);
    assert.equal(logs.length, 1);
  }
  const cfg = { projects: { old: { agentPreamble: LEGACY_WINDOWS_AGENT_PREAMBLE } } };
  assert.equal(migratePlatformAgentPreambles(cfg, { platform: 'win32' }), false);
});

test('Codex boundary renders current machine value and saves through existing settings authority', async () => {
  let saved;
  const window = { state: { settings: {} }, settingsSavePreference: (key, value) => { saved = { key, value }; } };
  const source = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, { window, setTimeout, fetch: async () => ({ ok: true, json: async () => ({ harnesses: [{ id: 'codex', label: 'Codex CLI', status: 'Ready' }] }) }) });
  await window.agentHarnessSettingsEnsureLoaded();
  const html = window.renderAgentHarnessSettings();
  assert.match(html, /Execution boundary — this machine/);
  assert.match(html, /value="workspace-only" selected/);
  window.state.settings.agentHarnesses = { codex: { executionBoundary: 'unrestricted-host', executablePath: 'existing' }, grok: { permissionPosture: 'ask' } };
  assert.match(window.renderAgentHarnessSettings(), /value="unrestricted-host" selected/);
  window.settingsSetHarnessField('codex', 'executionBoundary', 'workspace-only');
  assert.equal(saved.key, 'agentHarnesses');
  assert.equal(saved.value.codex.executionBoundary, 'workspace-only');
  assert.equal(saved.value.codex.executablePath, 'existing');
  assert.equal(saved.value.grok.permissionPosture, 'ask');
});

test('OpenCode allows explicit queued Git and scratch directories while retaining deny rules', () => {
  const options = { posture: 'full-access', boundary: 'workspace-only', writableRoots: ['/repo/.git', '/scratch/run'], deniedRoots: ['/repo/.git/worktrees/sibling'] };
  const permission = buildOpenCodePermission(options);
  assert.equal(permission.external_directory['*'], 'deny');
  assert.equal(permission.external_directory['/repo/.git/**'], 'allow');
  assert.equal(permission.external_directory['/scratch/run/**'], 'allow');
  assert.equal(permission.external_directory['/repo/.git/worktrees/sibling/**'], 'deny');
  assert.equal(permission.bash['*'], 'allow');
  assert.equal(buildOpenCodePermission({ ...options, explicitPermission: { external_directory: 'deny' } }).external_directory, 'deny');
  assert.equal(buildOpenCodePermission({ ...options, explicitPermission: { external_directory: { '/scratch/run/**': 'deny' } } }).external_directory['/scratch/run/**'], 'deny');
  const operatorRules = { '*': 'deny', '/operator-approved/**': 'allow' };
  assert.deepEqual(buildOpenCodePermission({ ...options, explicitPermission: { external_directory: operatorRules } }).external_directory, operatorRules);
  assert.deepEqual(mergeOpenCodeRuntimePermission(permission, { external_directory: operatorRules }).external_directory, operatorRules);
});
