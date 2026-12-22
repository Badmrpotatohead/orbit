import test from 'node:test';
import assert from 'node:assert/strict';
import { createIsolatedEnvironment, verifyNoChildCommit } from './coordinator-test-utils.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

test('createIsolatedEnvironment creates clean git repository and isolates config', async () => {
  const env = createIsolatedEnvironment();
  try {
    assert.ok(existsSync(env.tempDir));
    assert.ok(existsSync(env.mainRepoPath));
    assert.ok(existsSync(join(env.tempDir, 'config.json')));
    
    // Check main branch
    const branch = env.runGit(['branch', '--show-current']);
    assert.equal(branch, 'main');
    
    // Check environment variables
    assert.equal(process.env.ORBIT_CONFIG_DIR, env.tempDir);
    assert.equal(process.env.ORBIT_LOG_DIR, join(env.tempDir, 'logs'));
    
    // verifyNoChildCommit should pass on a clean main branch
    assert.doesNotThrow(() => verifyNoChildCommit(env.mainRepoPath));
    
    // Adding a child commit should trigger assertion error
    env.runGit(['commit', '--allow-empty', '-m', 'COORDINATOR CHILD coord-1-sub-1 - test message']);
    assert.throws(() => verifyNoChildCommit(env.mainRepoPath), assert.AssertionError);
  } finally {
    env.cleanup();
  }
});
