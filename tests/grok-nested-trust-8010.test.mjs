import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import TOML from '@iarna/toml';
import { ensureGrokRegisteredTrust } from '../src/agent-pretrust.js';
import { resolveLinkedWorktreeGitBoundary, prepareLinkedWorktreeGitPolicy } from '../src/linked-worktree-git-boundary.js';
import { sanitizeGitEnv } from './helpers/git.mjs';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'grok-nested-trust-8010-'));
  const root = join(base, 'repository');
  const linked = join(base, 'linked');
  const homeDir = join(base, 'home');
  const hooks = join(base, 'hooks');
  mkdirSync(hooks); mkdirSync(homeDir); mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', `core.hooksPath=${hooks}`, ...args], { stdio: 'pipe', env: sanitizeGitEnv() });
  git('init', '-q');
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  for (const name of ['TellSafe', 'Sibling']) {
    mkdirSync(join(root, name)); writeFileSync(join(root, name, 'README.md'), name);
  }
  git('add', 'TellSafe/README.md', 'Sibling/README.md'); git('commit', '-qm', 'fixture');
  git('worktree', 'add', '--detach', linked);
  return { base, root, linked, homeDir, cleanup: () => {
    assert.ok(resolve(base).startsWith(resolve(tmpdir()) + sep));
    rmSync(base, { recursive: true, force: true });
  } };
}

test('#8010 nested module trusts its matching linked subpath and owning Git roots, idempotently', async () => {
  const f = fixture();
  try {
    const project = join(f.root, 'TellSafe');
    const cwd = join(f.linked, 'TellSafe');
    const result = await ensureGrokRegisteredTrust(project, cwd, { homeDir: f.homeDir });
    assert.equal(result.key, realpathSync.native(cwd));
    const file = join(f.homeDir, '.grok', 'trusted_folders.toml');
    const before = readFileSync(file, 'utf8');
    const store = TOML.parse(before);
    assert.deepEqual(Object.keys(store.folders).sort(), [f.root, f.linked, project, cwd].map(path => realpathSync.native(path)).sort());
    assert.ok(Object.values(store.folders).every(entry => entry.trusted === true));
    await ensureGrokRegisteredTrust(project, cwd, { homeDir: f.homeDir });
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally { f.cleanup(); }
});

test('#8010 rejects sibling module, worktree root and nested foreign repository before writing trust', async () => {
  const f = fixture();
  try {
    const project = join(f.root, 'TellSafe');
    for (const cwd of [join(f.linked, 'Sibling'), f.linked]) {
      await assert.rejects(ensureGrokRegisteredTrust(project, cwd, { homeDir: f.homeDir }), /not an exact worktree/);
    }
    execFileSync('git', ['init', '-q', join(f.linked, 'TellSafe')], { env: sanitizeGitEnv() });
    await assert.rejects(ensureGrokRegisteredTrust(project, join(f.linked, 'TellSafe'), { homeDir: f.homeDir }), /not an exact worktree/);
    assert.equal(existsSync(join(f.homeDir, '.grok', 'trusted_folders.toml')), false);
  } finally { f.cleanup(); }
});

test('#8010 rejects a module symlink escaping to its sibling', async () => {
  const f = fixture();
  try {
    rmSync(join(f.linked, 'TellSafe'), { recursive: true });
    symlinkSync(join(f.linked, 'Sibling'), join(f.linked, 'TellSafe'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(ensureGrokRegisteredTrust(join(f.root, 'TellSafe'), join(f.linked, 'TellSafe'), { homeDir: f.homeDir }), /not an exact worktree/);
    assert.equal(existsSync(join(f.homeDir, '.grok', 'trusted_folders.toml')), false);
  } finally { f.cleanup(); }
});

test('#8010 Grok can read its nested project Git root while sibling source remains unwritable', () => {
  const f = fixture();
  let policy;
  try {
    execFileSync('git', ['-C', f.linked, 'switch', '-c', 'run/q1450'], { stdio: 'pipe', env: sanitizeGitEnv() });
    const project = join(f.linked, 'TellSafe');
    const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.linked, repositoryRoot: f.root, projectPath: project, queueRowId: 1450 });
    assert.equal(boundary.ok, true);
    policy = prepareLinkedWorktreeGitPolicy({ boundary, queueRowId: 1450, runner: 'grok', platform: 'darwin' });
    const profiles = TOML.parse(readFileSync(join(project, '.grok', 'sandbox.toml'), 'utf8')).profiles;
    const config = Object.values(profiles)[0];
    const policyPath = path => realpathSync.native(path).replaceAll('\\', '/');
    assert.ok(config.read_only.includes(policyPath(f.linked)));
    assert.ok(config.read_write.includes(policyPath(project)));
    assert.equal(config.read_write.includes(policyPath(f.linked)), false);
    assert.equal(config.read_write.includes(policyPath(join(f.linked, 'Sibling'))), false);
    assert.deepEqual(boundary.writeRoots, [realpathSync.native(project)]);
    assert.deepEqual(config.read_write.sort(), [boundary.gitDir, join(boundary.commonDir, 'objects'),
      dirname(join(boundary.commonDir, ...boundary.branch.split('/'))),
      dirname(join(boundary.commonDir, 'logs', ...boundary.branch.split('/'))), project].map(policyPath).sort());
    assert.equal(execFileSync('git', ['-C', project, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env: sanitizeGitEnv() }).trim().replaceAll('\\', '/'), policyPath(f.linked));
    const path = join(project, '.grok', 'sandbox.toml');
    policy.cleanup();
    assert.equal(existsSync(path), false);
  } finally { policy?.cleanup(); f.cleanup(); }
});

test('#8010a rejects module junctions/symlinks into the matching canonical module or foreign module', async () => {
  for (const foreign of [false, true]) {
    const f = fixture();
    try {
      const project = join(f.root, 'TellSafe');
      const target = foreign ? join(f.base, 'foreign', 'TellSafe') : project;
      if (foreign) {
        mkdirSync(target, { recursive: true });
        execFileSync('git', ['init', '-q', dirname(target)], { env: sanitizeGitEnv() });
      }
      rmSync(join(f.linked, 'TellSafe'), { recursive: true });
      symlinkSync(target, join(f.linked, 'TellSafe'), process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(ensureGrokRegisteredTrust(project, join(f.linked, 'TellSafe'), { homeDir: f.homeDir }),
        error => error.code === 'GROK_WORKSPACE_INVALID');
      assert.equal(existsSync(join(f.homeDir, '.grok', 'trusted_folders.toml')), false);
      assert.ok(existsSync(join(target, 'README.md')) || foreign, 'target preserved');
    } finally { f.cleanup(); }
  }
});

test('#8010a canonical nested project is trusted but arbitrary descendants and raw traversal are refused', async () => {
  const f = fixture();
  try {
    const project = join(f.root, 'TellSafe');
    const opts = { homeDir: f.homeDir };
    await ensureGrokRegisteredTrust(project, project, opts);
    const file = join(f.homeDir, '.grok', 'trusted_folders.toml');
    const before = readFileSync(file, 'utf8');
    mkdirSync(join(f.linked, 'TellSafe', 'child'));
    await assert.rejects(ensureGrokRegisteredTrust(project, join(f.linked, 'TellSafe', 'child'), opts), /not an exact worktree/);
    await assert.rejects(ensureGrokRegisteredTrust(project, `${f.linked}/Sibling/../TellSafe`, opts), /path traversal/);
    if (process.platform === 'win32') {
      await ensureGrokRegisteredTrust(project.toUpperCase(), project.toLowerCase(), opts);
    }
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally { f.cleanup(); }
});

test('#8010a a sibling-named junction into the correct module is not the registered subpath', async () => {
  const f = fixture();
  try {
    const alias = join(f.linked, 'Sibling');
    rmSync(alias, { recursive: true });
    symlinkSync(join(f.linked, 'TellSafe'), alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(ensureGrokRegisteredTrust(join(f.root, 'TellSafe'), alias, { homeDir: f.homeDir }),
      error => error.code === 'GROK_WORKSPACE_INVALID');
    assert.equal(existsSync(join(f.homeDir, '.grok', 'trusted_folders.toml')), false);
    await ensureGrokRegisteredTrust(join(f.root, 'TellSafe'), join(f.linked, 'TellSafe'), { homeDir: f.homeDir });
  } finally { f.cleanup(); }
});
