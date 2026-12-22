// Shared sanitizing git helper for tests (#5936).
//
// A protected run exports GIT_INDEX_FILE (and GIT_CONFIG_COUNT /
// GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n) into the agent's shell so its own git
// commands land in an isolated per-run index. Any test that shells out to git
// from inside that shell and does NOT strip those variables inherits them —
// so the test's own `git add`/`git commit` silently lands in the LIVE run's
// isolated index instead of the test's own throwaway repo. That happened on
// 2026-07-30 during run q169 (#5914): test fixture blobs (`other.txt`,
// `owned.txt`, `owned-b.txt`) ended up staged in the run's real commit
// boundary, and the commit guard failed closed on its own diff because those
// objects don't exist in the real repo's object database.
//
// Stripping GIT_INDEX_FILE from the env is NOT sufficient on its own: a
// protected run also prepends a per-run `git` wrapper directory to PATH (see
// createProtectedGitWrapper in src/protected-run.js), and that wrapper script
// unconditionally re-exports its OWN hardcoded GIT_INDEX_FILE before exec'ing
// the real git — regardless of what env this helper passes to the child
// process. Left in place, a bare `spawnSync('git', ...)` would still resolve
// to that wrapper via PATH and land back in the live run's index. This was
// caught live: this suite runs inside a real protected run, and the first
// version of this helper (env-only) reproduced the exact incident signature
// against this repo's own COMPLETION_LOG.archive.md. sanitizeGitEnv() also
// strips any PATH segment that looks like an Orbit git wrapper (detected by
// content — the wrapper script literally contains `GIT_INDEX_FILE=` — since
// the enclosing session's own GIT_INDEX_FILE env var may already be stripped
// by the time a later call needs to make this decision).
//
// Every test that spawns `git` MUST build its child env through
// sanitizeGitEnv() (or call the git()/gitAsync() helpers below), never by
// spreading process.env directly into spawn options. See
// tests/git-spawn-inventory-5936.test.mjs for the source tripwire that
// enforces this repo-wide.
import { spawn, spawnSync, execFile as execFileCallback } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';

const execFileAsync = promisify(execFileCallback);

// At minimum: GIT_INDEX_FILE, GIT_DIR, GIT_WORK_TREE, GIT_OBJECT_DIRECTORY,
// GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_CONFIG_COUNT (+ indexed KEY/VALUE).
// GIT_COMMON_DIR and GIT_CONFIG_PARAMETERS are stripped too — several existing
// call sites already did, and neither is safe to leave ambient.
const GIT_ENV_KEYS_TO_STRIP = [
  'GIT_INDEX_FILE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
];

function looksLikeOrbitGitWrapper(dir) {
  for (const name of ['git', 'git.cmd']) {
    const candidate = join(dir, name);
    if (!existsSync(candidate)) continue;
    try {
      if (readFileSync(candidate, 'utf8').includes('GIT_INDEX_FILE=')) return true;
    } catch { /* unreadable — not a wrapper we can detect */ }
  }
  return false;
}

function stripOrbitGitWrappersFromPath(pathValue) {
  if (!pathValue) return pathValue;
  return String(pathValue).split(delimiter).filter(segment => !looksLikeOrbitGitWrapper(segment)).join(delimiter);
}

/**
 * Returns a fresh child-process env with every ambient git-boundary variable
 * stripped, then `extra` applied on top. Never mutates `base`. Also strips
 * any PATH entry that resolves `git` to an Orbit protected-run wrapper — see
 * the module comment above for why this is required, not optional.
 */
export function sanitizeGitEnv(base = process.env, extra = {}) {
  const env = { ...base };
  for (const key of GIT_ENV_KEYS_TO_STRIP) delete env[key];
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  if (env.PATH) env.PATH = stripOrbitGitWrappersFromPath(env.PATH);
  if (env.Path) env.Path = stripOrbitGitWrappersFromPath(env.Path);
  Object.assign(env, extra);
  return env;
}

/**
 * Low-level sanitized spawnSync('git', ...) — returns the raw spawnSync
 * result (status/stdout/stderr) for callers that need to inspect a non-zero
 * exit themselves rather than throw. `opts.spawnOpts` merges onto the default
 * spawnSync options (e.g. { timeout: 60_000 }).
 */
export function spawnGit(cwd, args, { extraEnv = {}, baseEnv = process.env, spawnOpts = {} } = {}) {
  const env = sanitizeGitEnv(baseEnv, extraEnv);
  return spawnSync('git', args, {
    cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32', ...spawnOpts,
  });
}

/**
 * Synchronous git call with a sanitized env. `extraEnv` is merged in AFTER
 * sanitization, so a test that deliberately wants e.g. GIT_INDEX_FILE set for
 * its own isolated-index fixture can still pass it explicitly. `baseEnv`
 * defaults to process.env; pass a pre-filtered object if a suite needs to
 * strip additional (non-git) ambient variables of its own on top of this.
 * Throws on a non-zero exit; use spawnGit() directly if the caller needs to
 * inspect a failure instead.
 */
export function git(cwd, args, extraEnv = {}, baseEnv = process.env) {
  const result = spawnGit(cwd, args, { extraEnv, baseEnv });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

/**
 * Async twin of git(), for suites that already use promisified execFile.
 * Returns the raw { stdout, stderr } promisify(execFile) result (matching
 * execFile's natural async contract) rather than a trimmed string — callers
 * that just want the trimmed text can do `(await gitAsync(...)).stdout.trim()`.
 */
export async function gitAsync(cwd, args, extraEnv = {}, baseEnv = process.env) {
  const env = sanitizeGitEnv(baseEnv, extraEnv);
  return execFileAsync('git', args, {
    cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32',
  });
}

/**
 * Async sanitized Git call with optional stdin for batch commands. Resolves and
 * rejects with the same stdout/stderr/code shape used by gitAsync().
 */
export async function gitAsyncWithInput(cwd, args, {
  input = '',
  extraEnv = {},
  baseEnv = process.env,
} = {}) {
  const env = sanitizeGitEnv(baseEnv, extraEnv);
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd, env, windowsHide: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const error = new Error(stderr || stdout || `git exited with status ${code}`);
      error.code = code;
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    });
    child.stdin.end(input);
  });
}

// Hermetic fixture seeding. A disposable test repository must never run the
// real repository's hooks: hooksPath can arrive through GIT_CONFIG_* env (a
// protected run), a global/system config, or a copied .githooks, and the
// hooks (e.g. pre-commit -> scripts/precommit-secret-gate.mjs) reference
// scripts that only exist in the real checkout. seedGit() pins
// core.hooksPath to an empty directory on the command line (highest config
// precedence) AND sanitizes the env. Use it ONLY for fixture setup in
// throwaway repos; product commits under test keep the normal guards.
let emptyHooksDir = null;
function seedHooksDir() {
  if (!emptyHooksDir) emptyHooksDir = mkdtempSync(join(tmpdir(), 'orbit-empty-hooks-'));
  return emptyHooksDir;
}

// Raw (untrimmed) stdout, for output whose leading whitespace is significant
// (e.g. `status --porcelain`).
export function seedGitRaw(cwd, args, extraEnv = {}, baseEnv = process.env) {
  const result = spawnGit(cwd, ['-c', `core.hooksPath=${seedHooksDir()}`, ...args], { extraEnv, baseEnv });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '');
}

export function seedGit(cwd, args, extraEnv = {}, baseEnv = process.env) {
  return seedGitRaw(cwd, args, extraEnv, baseEnv).trim();
}
