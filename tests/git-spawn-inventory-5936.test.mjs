// Git-spawn inventory (#5936 — sanitizing git helper enforcement).
//
// Every test file that shells out to git directly (spawnSync/execFileSync/
// execFile/exec/spawn/pexec with 'git' as the command) inherits whatever the
// process environment happens to hold — including GIT_INDEX_FILE and
// GIT_CONFIG_COUNT/KEY_n/VALUE_n when the test is running inside a protected
// run's shell. That inheritance is what let a test's own `git add` write into
// the LIVE run's isolated commit index on 2026-07-30 (run q169, #5914).
//
// The fix is tests/helpers/git.mjs — git()/gitAsync() build their child env
// through sanitizeGitEnv(), which strips every git-boundary variable before
// spawning. This suite is the tripwire: any NEW raw git spawn in tests/ that
// doesn't go through the helper fails here, pointing at tests/helpers/git.mjs.
//
// Call sites that predate this fix and already sanitize inline (each mirrors
// the same delete-GIT_INDEX_FILE-and-GIT_CONFIG_* pattern used by
// tests/worktree-run-isolation-phase1.test.mjs, or deliberately exercise
// production sanitization logic against synthetic envs) are grandfathered in
// tests/fixtures/git-spawn-allowlist.json. Shrinking that list is always
// allowed; only NEW unlisted raw spawns fail — same convention as
// tests/git-writer-inventory.test.mjs.
//
// Regenerate after an authorized change:
//   GIT_SPAWN_ALLOWLIST_REGEN=1 node --test tests/git-spawn-inventory-5936.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = join(root, 'tests');
const ALLOWLIST_PATH = join(root, 'tests', 'fixtures', 'git-spawn-allowlist.json');
const HELPER_RELATIVE_PATHS = new Set(['tests/helpers/git.mjs']);

// Matches a direct call to a spawn/exec-family function whose first argument
// is the literal string 'git' — the raw, unsanitized invocation shape. The
// helper itself (tests/helpers/git.mjs) is excluded from scanning below; it
// IS the sanctioned place for this pattern to exist.
const RAW_GIT_SPAWN = /\b(?:spawnSync|spawn|execFileSync|execFile|execSync|exec|pexec)\s*\(\s*['"`]git['"`]/;

export function scanFileForRawGitSpawns(source, relFile) {
  const hits = [];
  const lines = String(source).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
    if (!RAW_GIT_SPAWN.test(line)) continue;
    const normalized = line.replace(/\s+/g, ' ').slice(0, 200);
    hits.push(`${relFile}::${normalized}`);
  }
  return hits;
}

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const stat = statSync(abs);
    if (stat.isDirectory()) {
      if (name === 'node_modules') continue;
      walk(abs, out);
    } else if (/\.(js|mjs|cjs)$/.test(name)) {
      out.push(abs);
    }
  }
}

function scanRepo() {
  const found = new Set();
  const files = [];
  walk(TESTS_DIR, files);
  for (const file of files) {
    const rel = relative(root, file).replace(/\\/g, '/');
    if (HELPER_RELATIVE_PATHS.has(rel)) continue;
    let src;
    try { src = readFileSync(file, 'utf8'); } catch { continue; }
    for (const hit of scanFileForRawGitSpawns(src, rel)) found.add(hit);
  }
  return [...found].sort();
}

test('git-spawn inventory: no NEW raw git spawn bypasses tests/helpers/git.mjs', () => {
  const current = scanRepo();
  if (process.env.GIT_SPAWN_ALLOWLIST_REGEN === '1') {
    writeFileSync(ALLOWLIST_PATH, JSON.stringify(current, null, 1) + '\n');
    console.log(`[git-spawn-inventory] allowlist regenerated: ${current.length} sites`);
    return;
  }
  assert.ok(existsSync(ALLOWLIST_PATH), 'allowlist missing — run with GIT_SPAWN_ALLOWLIST_REGEN=1 once');
  const allowed = new Set(JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8')));
  const additions = current.filter(k => !allowed.has(k));
  assert.deepEqual(additions, [], `NEW raw git spawn(s) bypassing tests/helpers/git.mjs detected (${additions.length}). ` +
    'Import { git, gitAsync, sanitizeGitEnv } from tests/helpers/git.mjs instead of spawning git directly — ' +
    'a bare spawn inherits GIT_INDEX_FILE/GIT_CONFIG_* from a protected run and can pollute its live commit index (#5936). ' +
    'If this call site deliberately needs to exercise unsanitized env behavior, justify it in the commit message and ' +
    'regenerate the allowlist with GIT_SPAWN_ALLOWLIST_REGEN=1.');
});

test('test-of-the-test: the scanner detects a synthetic new raw git spawn', () => {
  const synthetic = `
    const out = execFileSync('git', ['add', '--', 'x.txt'], { cwd: root });
  `;
  const hits = scanFileForRawGitSpawns(synthetic, 'tests/synthetic.test.mjs');
  assert.equal(hits.length, 1, 'scanner failed to catch an obvious raw git spawn');
});

test('test-of-the-test: helper-routed calls are NOT flagged', () => {
  const sanitized = `
    import { git, gitAsync } from './helpers/git.mjs';
    const out = git(root, ['add', '--', 'x.txt']);
    await gitAsync(root, ['commit', '-m', 'x']);
  `;
  assert.deepEqual(scanFileForRawGitSpawns(sanitized, 'tests/synthetic.test.mjs'), []);
});
