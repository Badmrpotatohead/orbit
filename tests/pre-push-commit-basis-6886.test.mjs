import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'scripts', 'performance-hotpath-gate.mjs');
const DUPLICATE_GATE = path.join(ROOT, 'scripts', 'check-duplicate-top-level-functions.mjs');
const ZERO_SHA = '0'.repeat(40);
const SAFE_SOURCE = "app.get('/items', (_req, res) => res.json([]));\n";
const BAD_SOURCE = `app.get('/items', (_req, res) => {
  const rows = getDb().prepare('SELECT * FROM prompts ORDER BY id').all();
  return res.json(rows);
});
`;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function commitAll(cwd, message) {
  git(cwd, ['add', '--all']);
  git(cwd, ['-c', 'core.hooksPath=NUL', 'commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function initRepository(prefix = 'pre-push-basis-') {
  const scratch = path.join(ROOT, '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const repo = mkdtempSync(path.join(scratch, prefix));
  git(repo, ['init', '--initial-branch=main']);
  git(repo, ['config', 'user.name', 'Orbit Gate Test']);
  git(repo, ['config', 'user.email', 'orbit-gate@example.invalid']);
  git(repo, ['config', 'core.hooksPath', 'disabled-hooks']);
  return repo;
}

function createRepository() {
  const repo = initRepository();
  mkdirSync(path.join(repo, 'src'));
  writeFileSync(path.join(repo, 'performance-hotpath-allowlist.json'), '{"entries":[]}\n');
  writeFileSync(path.join(repo, 'truth-surface-inventory.json'), '{"entries":[]}\n');
  writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
  const base = commitAll(repo, 'base');
  writeFileSync(path.join(repo, 'src', 'server.js'), BAD_SOURCE);
  const bad = commitAll(repo, 'bad hot path');
  return { repo, base, bad };
}

test('pre-push performance gate rejects a bad committed blob when the working file is clean of the violation', () => {
  const { repo, base, bad } = createRepository();
  try {
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    const refsFile = path.join(repo, 'push-refs.txt');
    writeFileSync(refsFile, `refs/heads/main ${bad} refs/heads/main ${base}\n`);

    const manual = spawnSync(process.execPath, [GATE, '--all'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.equal(manual.status, 0, `manual --all must retain its filesystem basis\n${manual.stderr}`);

    const run = spawnSync(process.execPath, [GATE, '--refs-file', refsFile, '--explain'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: repo },
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });

    assert.equal(run.status, 1, `bad pushed commit must be blocked\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.match(run.stderr, /src\/server\.js/);
    assert.doesNotMatch(run.stderr, new RegExp(ZERO_SHA));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('real pushes block a bad commit with a corrected working file and allow a clean commit beside dirty broken source', () => {
  const container = initRepository('pre-push-real-push-');
  const remote = path.join(container, 'scratch-remote.git');
  const repo = path.join(container, 'work');
  try {
    mkdirSync(remote);
    mkdirSync(repo);
    git(remote, ['init', '--bare', '--initial-branch=master']);
    git(repo, ['init', '--initial-branch=master']);
    git(repo, ['config', 'user.name', 'Orbit Gate Test']);
    git(repo, ['config', 'user.email', 'orbit-gate@example.invalid']);
    git(repo, ['config', 'core.hooksPath', '.githooks']);
    git(repo, ['remote', 'add', 'origin', remote]);
    mkdirSync(path.join(repo, 'src'));
    mkdirSync(path.join(repo, '.githooks'));
    writeFileSync(path.join(repo, 'performance-hotpath-allowlist.json'), '{"entries":[]}\n');
    writeFileSync(path.join(repo, 'truth-surface-inventory.json'), '{"entries":[]}\n');
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    writeFileSync(path.join(repo, 'src', 'unrelated.js'), 'export const value = 1;\n');
    const gatePath = GATE.replace(/\\/g, '/');
    const hook = `#!/bin/sh
refs_file="$(git rev-parse --git-path pre-push-test-refs)"
cat >"$refs_file"
ORBIT_PERFORMANCE_REPO_ROOT="$PWD" node "${gatePath}" --refs-file "$refs_file" --explain
`;
    const hookPath = path.join(repo, '.githooks', 'pre-push');
    writeFileSync(hookPath, hook);
    chmodSync(hookPath, 0o755);
    const base = commitAll(repo, 'base');
    git(remote, ['fetch', repo, `${base}:refs/heads/master`]);

    writeFileSync(path.join(repo, 'src', 'server.js'), BAD_SOURCE);
    commitAll(repo, 'bad pushed hot path');
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    const blocked = spawnSync('git', ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'HEAD:master'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.notEqual(blocked.status, 0, `bad commit push unexpectedly succeeded\n${blocked.stdout}\n${blocked.stderr}`);
    assert.match(blocked.stderr, /src\/server\.js/);
    assert.equal(git(remote, ['rev-parse', 'master']), base);

    commitAll(repo, 'restore source after blocked push');
    git(repo, ['switch', '--create', 'clean-push', base]);
    writeFileSync(path.join(repo, 'README.md'), 'clean commit\n');
    const clean = commitAll(repo, 'clean pushed commit');
    writeFileSync(path.join(repo, 'src', 'unrelated.js'), 'export const value = ;\n');
    const allowed = spawnSync('git', ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'HEAD:master'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(allowed.status, 0, `clean commit push was blocked by dirty source\n${allowed.stdout}\n${allowed.stderr}`);
    assert.equal(git(remote, ['rev-parse', 'master']), clean);
  } finally {
    rmSync(container, { recursive: true, force: true });
  }
});

test('a parse error outside the pushed range cannot abort the performance gate', () => {
  const repo = initRepository('pre-push-parse-outside-');
  try {
    mkdirSync(path.join(repo, 'src'));
    writeFileSync(path.join(repo, 'performance-hotpath-allowlist.json'), '{"entries":[]}\n');
    writeFileSync(path.join(repo, 'truth-surface-inventory.json'), '{"entries":[]}\n');
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    writeFileSync(path.join(repo, 'src', 'unrelated-broken.js'), 'const nope = ;\n');
    const base = commitAll(repo, 'base with unrelated parse debt');
    writeFileSync(path.join(repo, 'README.md'), 'clean pushed change\n');
    const clean = commitAll(repo, 'clean docs');
    const refsFile = path.join(repo, 'push-refs.txt');
    writeFileSync(refsFile, `refs/heads/main ${clean} refs/heads/main ${base}\n`);

    const run = spawnSync(process.execPath, [GATE, '--refs-file', refsFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /ignored_parse_errors_outside_push=1/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a parse error inside the pushed range blocks and names its committed file', () => {
  const repo = initRepository('pre-push-parse-inside-');
  try {
    mkdirSync(path.join(repo, 'src'));
    writeFileSync(path.join(repo, 'performance-hotpath-allowlist.json'), '{"entries":[]}\n');
    writeFileSync(path.join(repo, 'truth-surface-inventory.json'), '{"entries":[]}\n');
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    const base = commitAll(repo, 'base');
    writeFileSync(path.join(repo, 'src', 'pushed-broken.js'), 'const nope = ;\n');
    const broken = commitAll(repo, 'broken source');
    const refsFile = path.join(repo, 'push-refs.txt');
    writeFileSync(refsFile, `refs/heads/main ${broken} refs/heads/main ${base}\n`);

    const run = spawnSync(process.execPath, [GATE, '--refs-file', refsFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /PUSHED PARSE src\/pushed-broken\.js/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('duplicate-function gate judges committed dashboard sources rather than corrected working files', () => {
  const repo = initRepository('pre-push-duplicate-');
  try {
    mkdirSync(path.join(repo, 'src'));
    writeFileSync(path.join(repo, 'duplicate-function-allowlist.json'), '{"collisions":[]}\n');
    writeFileSync(path.join(repo, 'src', 'dashboard.html'), '<script src="/a.js"></script>\n<script src="/b.js"></script>\n');
    writeFileSync(path.join(repo, 'src', 'a.js'), 'function alpha() {}\n');
    writeFileSync(path.join(repo, 'src', 'b.js'), 'function beta() {}\n');
    const base = commitAll(repo, 'base');
    writeFileSync(path.join(repo, 'src', 'b.js'), 'function alpha() {}\n');
    const bad = commitAll(repo, 'duplicate function');
    writeFileSync(path.join(repo, 'src', 'b.js'), 'function beta() {}\n');
    const refsFile = path.join(repo, 'push-refs.txt');
    writeFileSync(refsFile, `refs/heads/main ${bad} refs/heads/main ${base}\n`);

    const run = spawnSync(process.execPath, [DUPLICATE_GATE, '--refs-file', refsFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_DUPLICATE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /alpha/);
    assert.match(run.stderr, /source_basis=git/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('duplicate-function parse failures block only when their file is in the pushed range', () => {
  const repo = initRepository('pre-push-duplicate-parse-');
  try {
    mkdirSync(path.join(repo, 'src'));
    writeFileSync(path.join(repo, 'duplicate-function-allowlist.json'), '{"collisions":[]}\n');
    writeFileSync(path.join(repo, 'src', 'dashboard.html'), '<script src="/a.js"></script>\n');
    writeFileSync(path.join(repo, 'src', 'a.js'), 'function alpha() {}\n');
    const base = commitAll(repo, 'base');
    writeFileSync(path.join(repo, 'src', 'a.js'), 'function alpha( {}\n');
    const broken = commitAll(repo, 'broken script');
    writeFileSync(path.join(repo, 'README.md'), 'clean pushed change\n');
    const clean = commitAll(repo, 'clean docs');
    const refsFile = path.join(repo, 'push-refs.txt');

    writeFileSync(refsFile, `refs/heads/main ${broken} refs/heads/main ${base}\n`);
    const blocked = spawnSync(process.execPath, [DUPLICATE_GATE, '--refs-file', refsFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_DUPLICATE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stderr, /src\/a\.js/);

    writeFileSync(refsFile, `refs/heads/main ${clean} refs/heads/main ${broken}\n`);
    const allowed = spawnSync(process.execPath, [DUPLICATE_GATE, '--refs-file', refsFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_DUPLICATE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stderr, /ignored_parse_errors_outside_push=1/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pushed-commit modes fail closed when the refs file is missing or malformed', () => {
  const repo = initRepository('pre-push-bad-refs-');
  try {
    const missing = path.join(repo, 'missing-refs.txt');
    const performance = spawnSync(process.execPath, [GATE, '--refs-file', missing], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.notEqual(performance.status, 0);
    assert.match(performance.stderr, /refs file does not exist/);

    const malformed = path.join(repo, 'malformed-refs.txt');
    writeFileSync(malformed, 'not-a-ref-update\n');
    const duplicate = spawnSync(process.execPath, [DUPLICATE_GATE, '--refs-file', malformed], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_DUPLICATE_REPO_ROOT: repo },
      windowsHide: true,
    });
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /malformed pre-push ref update/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
