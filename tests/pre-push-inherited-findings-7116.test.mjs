// The pushed-range performance gate must block on findings the range INTRODUCED, not on
// findings that already stood on the remote side. Originally (#7116) that comparison was
// per commit against its parents; since #7184 (2026-09-05) the gate judges the TIP TREE
// once against the remote sha the push replaces, which is the same policy with one
// analysis on each side instead of one per pushed commit. A merge is no longer a special
// case — it is simply whichever tip happens to be pushed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'scripts', 'performance-hotpath-gate.mjs');

const SAFE_SOURCE = "app.get('/items', (_req, res) => res.json([]));\n";
const BAD_SOURCE = `app.get('/items', (_req, res) => {
  const rows = getDb().prepare('SELECT * FROM prompts ORDER BY id').all();
  return res.json(rows);
});
`;
// An unbounded read living in its own module. It is inert until something on a hot path
// calls it, which is the point of the cross-file case below.
const LIBRARY_SOURCE = `export function readAllPrompts() {
  return getDb().prepare('SELECT * FROM prompts ORDER BY id').all();
}
`;
const SERVER_CALLING_LIBRARY = `import { readAllPrompts } from './lib.js';

app.get('/items', (_req, res) => res.json(readAllPrompts()));
`;
const SERVER_NOT_CALLING_LIBRARY = `import { readAllPrompts } from './lib.js';

export const unused = readAllPrompts;
app.get('/items', (_req, res) => res.json([]));
`;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function commitAll(cwd, message) {
  git(cwd, ['add', '--all']);
  git(cwd, ['-c', 'core.hooksPath=NUL', 'commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function initRepository(prefix) {
  const scratch = path.join(ROOT, '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const repo = mkdtempSync(path.join(scratch, prefix));
  git(repo, ['init', '--initial-branch=main']);
  git(repo, ['config', 'user.name', 'Orbit Gate Test']);
  git(repo, ['config', 'user.email', 'orbit-gate@example.invalid']);
  git(repo, ['config', 'core.hooksPath', 'disabled-hooks']);
  mkdirSync(path.join(repo, 'src'));
  writeFileSync(path.join(repo, 'performance-hotpath-allowlist.json'), '{"entries":[]}\n');
  writeFileSync(path.join(repo, 'truth-surface-inventory.json'), '{"entries":[]}\n');
  return repo;
}

function runGate(repo, newSha, oldSha) {
  // Outside the repository: a refs file inside it would be swept into the next commit.
  const refsFile = `${repo}-push-refs.txt`;
  writeFileSync(refsFile, `refs/heads/main ${newSha} refs/heads/main ${oldSha}\n`);
  return spawnSync(process.execPath, [GATE, '--refs-file', refsFile], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: repo },
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
}

function analysisCount(stderr) {
  const match = /commit_analyses=(\d+)/.exec(stderr);
  assert.ok(match, `gate did not report an analysis count\n${stderr}`);
  return Number(match[1]);
}

test('a pushed tip that introduces an unbounded hot-path finding is still blocked', () => {
  const repo = initRepository('pre-push-introduced-');
  try {
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    const base = commitAll(repo, 'safe base');
    writeFileSync(path.join(repo, 'src', 'server.js'), BAD_SOURCE);
    const bad = commitAll(repo, 'introduce unbounded read');

    const run = runGate(repo, bad, base);
    assert.equal(run.status, 1, `introduced finding must block\n${run.stderr}`);
    assert.match(run.stderr, /✗ PUSHED src\/server\.js/);
    assert.match(run.stderr, /introduced_findings=1/);
    // A tip with findings always pays for the base comparison — the skip is cost-only.
    assert.match(run.stderr, /base_analysis=run/);
    assert.equal(analysisCount(run.stderr), 2, run.stderr);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('a tip carrying a finding that already stood on the remote passes and reports it as inherited', () => {
  const repo = initRepository('pre-push-inherited-');
  try {
    writeFileSync(path.join(repo, 'src', 'server.js'), BAD_SOURCE);
    const bad = commitAll(repo, 'pre-existing unbounded read');
    writeFileSync(path.join(repo, 'README.md'), 'unrelated change\n');
    const child = commitAll(repo, 'unrelated change on top of the debt');

    const run = runGate(repo, child, bad);
    assert.equal(run.status, 0, `inherited finding must not block\n${run.stderr}`);
    assert.match(run.stderr, /~ INHERITED src\/server\.js/);
    assert.match(run.stderr, /introduced_findings=0 inherited_findings=1/);
    assert.doesNotMatch(run.stderr, /✗ PUSHED/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('a merge is judged only at its own tree, so a stale side that the merge resolved is invisible', () => {
  const repo = initRepository('pre-push-merge-');
  try {
    // Base already carries the defect; this mirrors the real misfire, where the feature
    // branch was cut before the fix landed on master.
    writeFileSync(path.join(repo, 'src', 'server.js'), BAD_SOURCE);
    const base = commitAll(repo, 'base carrying the defect');

    git(repo, ['switch', '--create', 'feature', base]);
    writeFileSync(path.join(repo, 'src', 'feature.js'), 'export const feature = 1;\n');
    const feature = commitAll(repo, 'feature work on the stale base');

    git(repo, ['switch', 'main']);
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    const fix = commitAll(repo, 'bound the unbounded read');

    git(repo, ['-c', 'core.hooksPath=NUL', 'merge', '--no-ff', '-m', 'merge feature', 'feature']);
    const merge = git(repo, ['rev-parse', 'HEAD']);
    // The merge resolves to the fixed source; only the feature side's snapshot is stale.
    assert.equal(git(repo, ['show', `${merge}:src/server.js`]).trim(), SAFE_SOURCE.trim());

    const run = runGate(repo, merge, fix);
    assert.equal(run.status, 0, `merge must not be blocked by a defect it resolved\n${run.stderr}`);
    // The feature side's stale snapshot is never analysed at all now — only the merge's
    // own tree is, and that tree is clean, so there is nothing to inherit or report.
    assert.doesNotMatch(run.stderr, /✗ PUSHED/);
    assert.doesNotMatch(run.stderr, /~ INHERITED/);
    assert.match(run.stderr, new RegExp(`tip=${merge} base=${fix} base_commits=1`));
    assert.match(run.stderr, /introduced_findings=0/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('editing one file so an existing pattern in an untouched file becomes hot-path reachable still blocks', () => {
  const repo = initRepository('pre-push-crossfile-');
  try {
    writeFileSync(path.join(repo, 'src', 'lib.js'), LIBRARY_SOURCE);
    writeFileSync(path.join(repo, 'src', 'server.js'), SERVER_NOT_CALLING_LIBRARY);
    const base = commitAll(repo, 'unbounded read exists but is unreachable from a route');
    // A root commit has no parents, so nothing is inheritable here: a clean exit proves
    // the pattern in lib.js is genuinely not yet reachable from a hot path.
    const baseRun = runGate(repo, base, '0'.repeat(40));
    assert.equal(baseRun.status, 0, `base scenario must not already be flagged\n${baseRun.stderr}`);
    assert.doesNotMatch(baseRun.stderr, /src\/lib\.js/);

    // Only server.js changes. lib.js is byte-identical to its parent, so a same-file
    // filter would wave this through; the finding is nonetheless newly introduced.
    writeFileSync(path.join(repo, 'src', 'server.js'), SERVER_CALLING_LIBRARY);
    const reach = commitAll(repo, 'route now calls the unbounded reader');
    assert.deepEqual(
      git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', reach]).split(/\r?\n/).filter(Boolean),
      ['src/server.js'],
      'only server.js may change for this case to mean anything',
    );

    const run = runGate(repo, reach, base);
    assert.equal(run.status, 1, `newly reachable finding in an untouched file must block\n${run.stderr}`);
    assert.match(run.stderr, /✗ PUSHED src\/lib\.js/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('a chain of N pushed commits costs at most two analyses, whatever N is', () => {
  const repo = initRepository('pre-push-analysis-count-');
  try {
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    const base = commitAll(repo, 'base');
    let head = base;
    const chain = 4;
    for (let index = 0; index < chain; index += 1) {
      writeFileSync(path.join(repo, 'src', `feature-${index}.js`), `export const value${index} = ${index};\n`);
      head = commitAll(repo, `chain commit ${index}`);
    }

    const run = runGate(repo, head, base);
    assert.equal(run.status, 0, run.stderr);
    const analyses = analysisCount(run.stderr);
    // A clean tip needs no base comparison at all: base findings can only subtract from the
    // tip's, so with nothing at the tip the second full-tree analysis would be pure cost.
    assert.equal(analyses, 1, `a clean tip costs one analysis; got ${analyses}\n${run.stderr}`);
    assert.match(run.stderr, /base_analysis=skipped/);
    assert.match(run.stderr, new RegExp(`tip=${head} base=${base}`));
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
