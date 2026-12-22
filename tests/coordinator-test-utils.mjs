import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { git as sanitizedGit } from './helpers/git.mjs';

/**
 * Factory for creating a temporary isolated environment for testing.
 * Sets up a temp directory, initializes a clean git repo with a 'main' branch,
 * creates a mock config.json, and sets environment variables to isolate Orbit.
 * 
 * @param {string} prefix prefix for the temp directory
 * @returns {object} isolated environment object
 */
export function createIsolatedEnvironment(prefix = 'orbit-isolated-') {
  const tempDir = mkdtempSync(join(tmpdir(), prefix));
  const mainRepoPath = join(tempDir, 'main-repo');

  mkdirSync(mainRepoPath, { recursive: true });

  // Set environment variables to force all Orbit operations into the temp directory
  process.env.ORBIT_CONFIG_DIR = tempDir;
  process.env.ORBIT_LOG_DIR = join(tempDir, 'logs');

  const runGit = (args, cwd = mainRepoPath) => sanitizedGit(cwd, args);

  // Initialize a clean git repo with a 'main' branch
  runGit(['init']);
  runGit(['config', 'user.email', 'orbit-test@example.com']);
  runGit(['config', 'user.name', 'Orbit Test Helper']);
  
  // Create an initial commit so 'main' branch actually exists and is not unborn
  writeFileSync(join(mainRepoPath, 'README.md'), '# Orbit Test Main Repo\n');
  runGit(['add', 'README.md']);
  runGit(['commit', '-m', 'initial commit']);
  runGit(['branch', '-M', 'main']);

  // Create mock config.json
  const config = {
    projects: {
      orbit: {
        display_name: 'Orbit Isolated Test',
        path: mainRepoPath,
        completion_log: 'COMPLETION_LOG.md',
      }
    },
    settings: {
      qaEnabled: false,
      testMode: true,
      bypassApprovalForMCP: true,
    },
    modelTiers: {}
  };
  writeFileSync(join(tempDir, 'config.json'), JSON.stringify(config, null, 2));

  // Helper to initialize the database
  const initDb = async () => {
    const queue = await import('../src/queue.js');
    await queue.initQueue();
    return queue.getDb();
  };

  const cleanup = () => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch (e) {
      // Ignore cleanup failures in tests
    }
  };

  return {
    tempDir,
    mainRepoPath,
    initDb,
    cleanup,
    runGit: (args, cwd = mainRepoPath) => runGit(args, cwd),
  };
}

/**
 * Assertion helper that inspects the git log of the main repo
 * to ensure no stray commits from child worktrees exist.
 * 
 * @param {string} mainRepoPath absolute path to the main repository
 */
export function verifyNoChildCommit(mainRepoPath) {
  const output = sanitizedGit(mainRepoPath, ['log', 'main', '--format=%s']);

  const commitSubjects = output.split(/\r?\n/).filter(Boolean);

  // Check for coordinator child tags/labels or messages in the main branch
  const childPattern = /(coord-\d+-sub-\d+|coord-\d+-q\d+|COORDINATOR CHILD)/i;
  
  for (const subject of commitSubjects) {
    if (childPattern.test(subject)) {
      throw new assert.AssertionError({
        message: `Stray child worktree commit found on main branch: "${subject}"`,
        actual: subject,
        expected: 'No child commits'
      });
    }
  }
}
