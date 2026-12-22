import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { migrateGitPublishPolicies } = await import('../src/config.js');
const { normalizeGitPublishPolicy, upstreamPushRequired } = await import('../src/git-publish-state.js');

test('backfill persists an explicit publish policy for every legacy project without provisioning a remote', () => {
  const config = {
    projects: {
      remote_project: {
        path: 'C:/fixture/remote-project',
        git: { primaryRemote: 'origin', remotes: [{ name: 'origin', fetchUrl: 'https://example.test/repo.git' }] },
      },
      local_project: {
        path: 'C:/fixture/local-project',
        git: { remotes: [] },
      },
      already_decided: {
        path: 'C:/fixture/already-decided',
        gitPublish: { mode: 'disabled' },
      },
    },
  };

  assert.equal(migrateGitPublishPolicies(config), true);
  assert.deepEqual(config.projects.remote_project.gitPublish, { mode: 'push-upstream', remote: 'origin' });
  assert.deepEqual(config.projects.local_project.gitPublish, { mode: 'commit-only' });
  assert.deepEqual(config.projects.already_decided.gitPublish, { mode: 'disabled' });
  assert.equal(migrateGitPublishPolicies(config), false, 'the backfill is stable after every policy is explicit');
});

test('an explicit local-only project remains Shipped-equivalent without an upstream requirement', () => {
  const policy = normalizeGitPublishPolicy({ gitPublish: { mode: 'commit-only' } });
  assert.equal(policy.mode, 'commit-only');
  assert.equal(upstreamPushRequired(policy), false);
});

test('migration fills a push-upstream target from the repository metadata', () => {
  const projectPath = mkdtempSync(join(tmpdir(), 'orbit-git-publish-migration-'));
  try {
    execFileSync('git', ['init', '--initial-branch=master'], { cwd: projectPath, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.test/migrated.git'], { cwd: projectPath, stdio: 'pipe' });
    const config = { projects: { migrated: { path: projectPath, gitPublish: { mode: 'push-upstream' } } } };
    assert.equal(migrateGitPublishPolicies(config), true);
    assert.deepEqual(config.projects.migrated.gitPublish, { mode: 'push-upstream', remote: 'origin', branch: 'master' });
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test('config startup persists the backfill so no legacy project remains without gitPublish', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'orbit-git-publish-backfill-6193-'));
  try {
    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      projects: {
        remote: { path: 'C:/fixture/remote', git: { remotes: [{ name: 'origin' }] } },
        local: { path: 'C:/fixture/local', git: { remotes: [] } },
      },
    }), 'utf8');
    execFileSync(process.execPath, ['--input-type=module', '--eval', "import { loadConfig } from './src/config.js'; loadConfig();"], {
      cwd: process.cwd(),
      env: { ...process.env, ORBIT_CONFIG_DIR: configDir },
      stdio: 'pipe',
    });
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(Object.values(persisted.projects).filter((project) => !project.gitPublish).length, 0);
    assert.equal(persisted.projects.remote.gitPublish.mode, 'push-upstream');
    assert.equal(persisted.projects.local.gitPublish.mode, 'commit-only');
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
