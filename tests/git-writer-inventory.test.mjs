// Git-writer inventory (worktree isolation Phase 0 — design v2).
//
// Every server-side call site that can MUTATE git state (commit, merge, add,
// update-ref, rebase, reset, cherry-pick, stash apply/pop) must appear in the
// explicit allowlist at tests/fixtures/git-writer-allowlist.json. Adding a new
// git writer without updating the allowlist fails this suite — that is the
// point: Phases 1-6 shrink the writer set toward the spec's taxonomy, and no
// new unauthorized writer may ever appear silently again.
//
// Keys are `${relativeFile}::${normalizedLine}` — content-based, stable across
// line-number drift. Removing writers is always allowed (shrinking is the
// goal); only ADDITIONS fail.
//
// Regenerate after an authorized change:
//   GIT_WRITER_ALLOWLIST_REGEN=1 node --test tests/git-writer-inventory.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST_PATH = join(root, 'tests', 'fixtures', 'git-writer-allowlist.json');

const SCAN_DIRS = ['src', join('src', 'modules'), join('src', 'routes'), join('src', 'plugins')];
const MUTATING = /(?:^|[^a-z-])(commit|merge|update-ref|rebase|reset|cherry-pick|stash\s+(?:apply|pop)|worktree\s+add|push)(?:$|[^a-z-])/;
const EXECISH = /\b(execFile|execFileSync|execFileResult|spawn|spawnSync|execSync|exec|runGit|_runFinalizationGitAsync|runFinalizationGitAsync)\b/;
const GIT_TOKEN = /(['"`]git['"`]|\bgit\s+(commit|merge|update-ref|rebase|reset|cherry-pick|push)\b)/;

export function scanFileForGitWriters(source, relFile) {
  const hits = [];
  const lines = String(source).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
    // Diagnostics, labels, and read-only commands can contain words such as
    // "commit", "merge", or "push" without mutating Git.
    if (/\bthrow new Error\b/.test(line) || /\bconst\s+\w*(?:message|detail)\s*=/.test(line)) continue;
    if (/\[\s*['"`](?:rev-list|rev-parse|show|status|log|merge-base|ls-files|diff)\b/.test(line)) continue;
    if (/\[\s*['"`]-C['"`][\s\S]*['"`](?:rev-parse|show|status|log|merge-base|ls-files|diff)['"`]/.test(line)) continue;
    if (!EXECISH.test(line) && !/`git /.test(line)) continue;
    if (!GIT_TOKEN.test(line)) continue;
    if (!MUTATING.test(line)) continue;
    const normalized = line.replace(/\s+/g, ' ').slice(0, 200);
    hits.push(`${relFile}::${normalized}`);
  }
  return hits;
}

function scanRepo() {
  const found = new Set();
  for (const dir of SCAN_DIRS) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs)) {
      if (!/\.(js|cjs|mjs)$/.test(name)) continue;
      const file = join(abs, name);
      const rel = relative(root, file).replace(/\\/g, '/');
      let src;
      try { src = readFileSync(file, 'utf8'); } catch { continue; }
      for (const hit of scanFileForGitWriters(src, rel)) found.add(hit);
    }
  }
  return [...found].sort();
}

test('git-writer inventory matches the allowlist (no unauthorized additions)', () => {
  const current = scanRepo();
  if (process.env.GIT_WRITER_ALLOWLIST_REGEN === '1') {
    writeFileSync(ALLOWLIST_PATH, JSON.stringify(current, null, 1) + '\n');
    console.log(`[git-writer-inventory] allowlist regenerated: ${current.length} sites`);
    return;
  }
  assert.ok(existsSync(ALLOWLIST_PATH), 'allowlist missing — run with GIT_WRITER_ALLOWLIST_REGEN=1 once');
  const allowed = new Set(JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8')));
  const additions = current.filter(k => !allowed.has(k));
  assert.deepEqual(additions, [], `NEW git-writing call sites detected (${additions.length}). ` +
    'Either route through an approved module or, if genuinely authorized, regenerate the allowlist ' +
    'with GIT_WRITER_ALLOWLIST_REGEN=1 and justify the addition in the commit message.');
});

test('test-of-the-test: the scanner detects a synthetic new git writer', () => {
  const synthetic = `
    const out = execFileSync('git', ['commit', '-m', 'sneaky'], { cwd: projectRoot });
  `;
  const hits = scanFileForGitWriters(synthetic, 'src/synthetic.js');
  assert.equal(hits.length, 1, 'scanner failed to catch an obvious git commit call');
});

test('test-of-the-test: read-only git calls are NOT flagged', () => {
  const readonly = `
    const a = execFileSync('git', ['log', '-n5'], { cwd });
    const b = execFileSync('git', ['rev-parse', 'HEAD'], { cwd });
    const c = execFileSync('git', ['status', '--porcelain'], { cwd });
  `;
  assert.deepEqual(scanFileForGitWriters(readonly, 'src/ro.js'), []);
});
