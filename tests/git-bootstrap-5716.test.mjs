import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  bootstrapProjectFromGit,
  isOrbitAutoGitSubject,
  parseNativeGitSubject,
  readGitHistory,
} from '../src/git-bootstrap.js';

const testRoot = join(tmpdir(), `orbit-git-bootstrap-5716-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });

after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

function cleanGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of [
    'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS',
  ]) delete env[key];
  return env;
}

function git(repo, args, { input = null, env = {} } = {}) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: input === null ? 'utf8' : 'buffer',
    input,
    windowsHide: true,
    env: cleanGitEnv(env),
  });
  if (result.status !== 0) throw new Error(String(result.stderr || `git ${args.join(' ')} failed`));
  return Buffer.isBuffer(result.stdout) ? result.stdout : result.stdout.trim();
}

function createRepo(name) {
  const root = join(testRoot, name);
  const projectPath = join(root, 'app');
  mkdirSync(projectPath, { recursive: true });
  git(root, ['init']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'core.hooksPath', '.git/no-hooks']);
  mkdirSync(join(root, '.git', 'no-hooks'), { recursive: true });
  return { root, projectPath };
}

let commitSequence = 0;
function commitFile(repo, relativePath, subject) {
  commitSequence += 1;
  const absolute = join(repo, relativePath);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, `${subject}\n`, 'utf8');
  git(repo, ['add', '--', relativePath]);
  const minute = String(commitSequence % 60).padStart(2, '0');
  git(repo, ['-c', 'core.hooksPath=.git/no-hooks', 'commit', '-m', subject], {
    env: {
      GIT_AUTHOR_DATE: `2020-01-01T00:${minute}:00+00:00`,
      GIT_COMMITTER_DATE: `2020-01-01T00:${minute}:00+00:00`,
    },
  });
}

function createSweepShapedRepo() {
  const repo = createRepo('sweep-shaped');
  const subjects = [
    ...Array.from({ length: 131 }, (_, index) => `[Sweep] Prompt #${index + 1} — Native ${index + 1}`),
    ...Array.from({ length: 26 }, (_, index) => `feat: foreign ${index + 1}`),
    ...Array.from({ length: 111 }, () => 'chore: completion projection [orbit-auto]'),
  ];
  const chunks = [];
  subjects.forEach((subject, index) => {
    const blobMark = index + 1;
    const content = Buffer.from(`${subject}\n`);
    const subjectBytes = Buffer.byteLength(subject);
    chunks.push(Buffer.from(
      `blob\nmark :${blobMark}\ndata ${content.length}\n`,
    ));
    chunks.push(content);
    chunks.push(Buffer.from(
      `commit refs/heads/master\nauthor Orbit Test <orbit-test@example.invalid> ${1577836800 + index} +0000\n`
      + `committer Orbit Test <orbit-test@example.invalid> ${1577836800 + index} +0000\n`
      + `data ${subjectBytes}\n${subject}\nM 100644 :${blobMark} app/file-${String(index).padStart(3, '0')}.txt\n\n`,
    ));
  });
  chunks.push(Buffer.from('done\n'));
  git(repo.root, ['fast-import', '--quiet'], { input: Buffer.concat(chunks) });
  return repo;
}

function legacyFacts(repoRoot, pathPrefix) {
  const hashes = String(git(repoRoot, [
    'rev-list', '--full-history', '--reverse', '--topo-order', 'HEAD', '--', pathPrefix,
  ])).split(/\r?\n/).filter(Boolean);
  return hashes.map((hash, position) => {
    const metadata = git(repoRoot, [
      'show', '-s', '--no-show-signature', '--format=%H%x00%P%x00%cI%x00%s', hash,
    ]).toString('utf8').replace(/[\r\n]+$/, '').split('\0');
    const files = [...new Set(git(repoRoot, [
      'diff-tree', '--root', '-m', '--no-commit-id', '--name-only', '-r', '-z', '-M', hash, '--', pathPrefix,
    ]).toString('utf8').split('\0').filter(Boolean))].sort((left, right) => left.localeCompare(right));
    const subject = metadata[3];
    return {
      position,
      hash,
      parentHashes: metadata[1] ? metadata[1].split(/\s+/) : [],
      committedAt: metadata[2],
      subject,
      files,
      kind: isOrbitAutoGitSubject(subject) ? 'excludedAuto' : parseNativeGitSubject(subject) ? 'native' : 'foreign',
    };
  });
}

function publicFacts(history) {
  return ['native', 'foreign', 'excludedAuto']
    .flatMap((kind) => history.samples[kind].map((entry) => ({
      position: entry.position,
      hash: entry.hash,
      parentHashes: entry.parentHashes,
      committedAt: entry.committedAt,
      subject: entry.subject,
      files: entry.files,
      kind,
    })))
    .sort((left, right) => left.position - right.position);
}

function get(url, timeoutMs = 500) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timed out')));
    req.once('error', reject);
    req.end();
  });
}

test('batched history is golden-equivalent to the per-commit implementation and uses O(1) spawns', async () => {
  const { root, projectPath } = createRepo('golden');
  commitFile(root, 'outside.txt', 'outside project');
  commitFile(root, 'app/native.txt', '[Golden] Prompt #7 — Native');
  commitFile(root, 'app/foreign.txt', 'fix(parser): foreign');
  commitFile(root, 'app/auto.txt', 'chore: completion projection [orbit-auto]');
  git(root, ['mv', 'app/foreign.txt', 'app/renamed.txt']);
  git(root, ['-c', 'core.hooksPath=.git/no-hooks', 'commit', '-m', 'chore: rename foreign']);

  let spawnCount = 0;
  const history = await readGitHistory({
    repoPath: projectPath,
    maxSamples: 100,
    gitSpawner: (...args) => {
      spawnCount += 1;
      return spawn(...args);
    },
  });

  assert.equal(history.outcome, 'ok');
  assert.equal(spawnCount, 6, 'setup plus two batched traversals stays constant per repository');
  assert.deepEqual(publicFacts(history), legacyFacts(root, 'app'));
});

test('Sweep-shaped and small-history fixtures preserve their established parse results', async () => {
  const sweep = createSweepShapedRepo();
  const sweepHistory = await readGitHistory({ repoPath: sweep.projectPath, maxSamples: 300 });
  assert.deepEqual(sweepHistory.counts, { native: 131, foreign: 26, excludedAuto: 111, unparseable: 0 });

  const solar = createRepo('solarmonitor-shaped');
  commitFile(solar.root, 'app/one.txt', 'legacy one');
  commitFile(solar.root, 'app/two.txt', 'legacy two');
  commitFile(solar.root, 'app/three.txt', 'legacy three');
  const solarHistory = await readGitHistory({ repoPath: solar.projectPath });
  assert.equal(solarHistory.message, 'Not much history here — nothing to build');
  assert.equal(solarHistory.action, 'Skip history setup');
});

test('commit limit returns too_large before either full-history traversal starts', async () => {
  const { root, projectPath } = createRepo('bounded');
  for (let index = 0; index < 5; index += 1) commitFile(root, `app/${index}.txt`, `legacy ${index}`);
  const commands = [];
  const result = await readGitHistory({
    repoPath: projectPath,
    maxCommits: 4,
    gitSpawner: (command, args, options) => {
      commands.push(args);
      return spawn(command, args, options);
    },
  });
  assert.equal(result.outcome, 'too_large');
  assert.equal(result.error, 'git_history_too_large');
  assert.equal(result.commitCount, 5);
  assert.equal(commands.some((args) => args.includes('log') || args.includes('diff-tree')), false);

  const dryRunCommands = [];
  const dryRun = await bootstrapProjectFromGit({
    db: {},
    config: {
      projects: { bounded: { path: projectPath } },
      settings: { gitBootstrapDryRunMaxCommits: 4 },
    },
    project: 'bounded',
    dryRun: true,
    gitSpawner: (command, args, options) => {
      dryRunCommands.push(args);
      return spawn(command, args, options);
    },
  });
  assert.equal(dryRun.outcome, 'too_large');
  assert.equal(dryRun.dry_run, true);
  assert.deepEqual(dryRun.writes, { git_import_entries: 0, counter: false, attestation: 0 });
  assert.equal(dryRunCommands.some((args) => args.includes('log') || args.includes('diff-tree')), false);
});

test('health remains responsive while a bootstrap history read is in flight', async () => {
  const { root, projectPath } = createRepo('responsive');
  commitFile(root, 'app/one.txt', 'legacy one');
  let bootstrapPromise = null;
  const delayedSpawner = (command, args, options) => {
    if (!args.includes('log')) return spawn(command, args, options);
    const script = `
      const { spawn } = require('node:child_process');
      setTimeout(() => {
        const child = spawn(process.argv[1], JSON.parse(process.argv[2]), { env: process.env });
        child.stdout.pipe(process.stdout);
        child.stderr.pipe(process.stderr);
        child.once('close', (code) => process.exit(code ?? 1));
      }, 200);
    `;
    return spawn(process.execPath, ['-e', script, command, JSON.stringify(args)], options);
  };
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.end('ok');
      return;
    }
    if (req.url === '/bootstrap') {
      bootstrapPromise = readGitHistory({ repoPath: projectPath, gitSpawner: delayedSpawner });
      bootstrapPromise.then((result) => res.end(result.outcome));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const bootstrapRequest = get(`http://127.0.0.1:${port}/bootstrap`, 20_000);
    while (!bootstrapPromise) await new Promise((resolve) => setImmediate(resolve));
    const health = await get(`http://127.0.0.1:${port}/health`, 500);
    assert.deepEqual(health, { status: 200, body: 'ok' });
    assert.equal((await bootstrapRequest).body, 'ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('timeout and cancellation kill the active git child and return distinct errors', async () => {
  let timeoutKillCount = 0;
  const hangingSpawner = (_command, _args, options) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
    const originalKill = child.kill.bind(child);
    child.kill = (...args) => {
      timeoutKillCount += 1;
      return originalKill(...args);
    };
    return child;
  };
  const timeout = await bootstrapProjectFromGit({
    db: {},
    config: { projects: { timeout: { path: testRoot } }, settings: {} },
    project: 'timeout',
    dryRun: true,
    gitSpawner: hangingSpawner,
    gitTimeoutMs: 30,
  });
  assert.equal(timeout.error, 'git_read_timeout');
  assert.ok(timeoutKillCount >= 1);

  let cancellationKillCount = 0;
  const controller = new AbortController();
  const cancellingSpawner = (_command, _args, options) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
    const originalKill = child.kill.bind(child);
    child.kill = (...args) => {
      cancellationKillCount += 1;
      return originalKill(...args);
    };
    return child;
  };
  const cancelledRead = readGitHistory({
    repoPath: testRoot,
    gitSpawner: cancellingSpawner,
    timeoutMs: 2_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 30);
  const cancelled = await cancelledRead;
  assert.equal(cancelled.error, 'git_read_cancelled');
  assert.ok(cancellationKillCount >= 1);
});
