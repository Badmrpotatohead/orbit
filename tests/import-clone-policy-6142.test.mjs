import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  IMPORT_CLONE_POLICY_DEFAULTS,
  IMPORT_GITHUB_TOKEN_ENV,
  buildImportCloneArgs,
  buildImportCloneEnv,
  formatImportCloneFailure,
  resolveImportClonePolicy,
  stripImportCloneUrlCredentials,
} from '../src/import-clone-policy.js';

test('import clone policy defaults to five-minute low-speed stall detection', () => {
  assert.deepEqual(resolveImportClonePolicy({}, {}), IMPORT_CLONE_POLICY_DEFAULTS);
});

test('import clone policy supports settings and environment overrides', () => {
  const settings = {
    importCloneLowSpeedLimitBytesPerSecond: 2_000,
    importCloneLowSpeedTimeSeconds: 600,
  };
  assert.deepEqual(resolveImportClonePolicy(settings, {}), {
    lowSpeedLimitBytesPerSecond: 2_000,
    lowSpeedTimeSeconds: 600,
  });
  assert.deepEqual(resolveImportClonePolicy(settings, {
    ORBIT_IMPORT_CLONE_LOW_SPEED_LIMIT_BYTES_PER_SECOND: '500',
    ORBIT_IMPORT_CLONE_LOW_SPEED_TIME_SECONDS: '900',
  }), {
    lowSpeedLimitBytesPerSecond: 500,
    lowSpeedTimeSeconds: 900,
  });
});

test('clone args configure Git low-speed detection without a wall-clock timeout', () => {
  assert.deepEqual(buildImportCloneArgs('https://example.test/repo.git', '/tmp/import', {
    lowSpeedLimitBytesPerSecond: 1_000,
    lowSpeedTimeSeconds: 300,
  }), [
    '-c', 'http.lowSpeedLimit=1000',
    '-c', 'http.lowSpeedTime=300',
    'clone', 'https://example.test/repo.git', '/tmp/import',
  ]);
});

test('authenticated clone keeps the GitHub token in env and out of argv', () => {
  const token = `gho_${'A'.repeat(36)}`;
  const args = buildImportCloneArgs('https://github.com/example/private.git', '/tmp/import', {
    lowSpeedLimitBytesPerSecond: 1_000,
    lowSpeedTimeSeconds: 300,
  }, { authenticated: true });
  const env = buildImportCloneEnv(token, { PATH: '/usr/bin' });

  assert.doesNotMatch(args.join(' '), new RegExp(token));
  assert.match(args.join(' '), /credential\.helper=/);
  assert.match(args.join(' '), new RegExp(`\\$${IMPORT_GITHUB_TOKEN_ENV}`));
  assert.equal(env[IMPORT_GITHUB_TOKEN_ENV], token);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
});

test('import clone strips pre-existing HTTPS userinfo before building argv', () => {
  assert.equal(
    stripImportCloneUrlCredentials('https://user:password@github.com/example/private.git'),
    'https://github.com/example/private.git',
  );
  assert.equal(stripImportCloneUrlCredentials('git@github.com:example/private.git'), 'git@github.com:example/private.git');
});

test('clone failures distinguish stalls, remote rejection, and other failures', () => {
  const policy = { lowSpeedTimeSeconds: 300 };
  assert.match(
    formatImportCloneFailure({ stderr: 'fatal: Operation too slow. Less than 1000 bytes/sec transferred' }, { policy }),
    /^Clone timed out after 300s without sufficient transfer progress\./,
  );
  assert.match(
    formatImportCloneFailure({ stderr: 'remote: Repository not found.' }, { policy }),
    /^Clone rejected by the remote \(repository access or authentication failed\)\./,
  );
  assert.match(
    formatImportCloneFailure({ stderr: 'fatal: destination path already exists' }, { policy }),
    /^Clone failed\./,
  );
});

test('clone failure output redacts a private-repository token', () => {
  const reason = formatImportCloneFailure(
    { stderr: 'fatal: unable to access https://secret-token@example.test/repo.git' },
    { token: 'secret-token', policy: { lowSpeedTimeSeconds: 300 } },
  );
  assert.doesNotMatch(reason, /secret-token/);
  assert.match(reason, /\*\*\*/);
});

test('cross-node import uses the stall policy without an exec wall-clock timeout', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /buildImportCloneArgs\(cloneRemote, importTempDir, importClonePolicy/);
  assert.match(server, /env: buildImportCloneEnv\(useGitHubCredential \? ghToken : null\)/);
  assert.match(server, /label: `cross-node-import:\$\{slug\}`/);
  assert.doesNotMatch(server, /`https:\/\/\$\{ghToken\}@`/);
  assert.doesNotMatch(server, /\['clone', cloneUrl, importTempDir\], \{ timeout: 180000/);
});
