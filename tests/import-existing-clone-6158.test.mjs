import assert from 'node:assert/strict';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  discoverImportGitDirectories,
  inspectImportGitDirectory,
  matchingImportGitDirectories,
  normalizeImportGitRemote,
} from '../src/import-existing-clone.js';

const execFile = promisify(execFileCallback);
const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(path, args) {
  return execFile('git', ['-C', path, ...args], { encoding: 'utf8' });
}

function initializeRepository(path, remote = 'git@github.com:Owner/Repo.git') {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['-C', path, 'init', '--initial-branch=main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', path, 'config', 'user.name', 'Orbit Test']);
  execFileSync('git', ['-C', path, 'config', 'user.email', 'orbit@example.test']);
  writeFileSync(join(path, 'README.md'), 'initial\n');
  execFileSync('git', ['-C', path, 'add', 'README.md']);
  execFileSync('git', ['-C', path, 'commit', '-m', 'Initial checkout'], { stdio: 'ignore' });
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', path, 'update-ref', 'refs/remotes/origin/main', 'HEAD']);
  execFileSync('git', ['-C', path, 'branch', '--set-upstream-to=origin/main', 'main'], { stdio: 'ignore' });
}

test('normalizes HTTPS, SSH, case, suffix, and trailing slash to one remote identity', () => {
  const expected = 'github.com/owner/repo';
  assert.equal(normalizeImportGitRemote('git@github.com:Owner/Repo.git'), expected);
  assert.equal(normalizeImportGitRemote('https://github.com/owner/repo/'), expected);
  assert.equal(normalizeImportGitRemote('ssh://git@GitHub.com/OWNER/REPO.git/'), expected);
});

test('bounded home scan finds an existing clone and reports unpushed and dirty state', async (t) => {
  const fixture = mkdtempSync(join(scratchRoot, 'existing-clone-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const home = join(fixture, 'home');
  const projects = join(home, 'Projects');
  const existing = join(home, 'work', 'repo');
  mkdirSync(projects, { recursive: true });
  initializeRepository(existing);
  writeFileSync(join(existing, 'README.md'), 'initial\nahead\n');
  execFileSync('git', ['-C', existing, 'add', 'README.md']);
  execFileSync('git', ['-C', existing, 'commit', '-m', 'Local stage two'], { stdio: 'ignore' });
  writeFileSync(join(existing, 'probe.txt'), 'untracked\n');

  const repositories = await discoverImportGitDirectories({
    projectsRoot: projects,
    homeDirectory: home,
    runGit: git,
  });
  const matches = matchingImportGitDirectories(repositories, 'https://github.com/owner/repo');

  assert.equal(matches.length, 1);
  assert.equal(matches[0].path, existing);
  assert.equal(matches[0].branch, 'main');
  assert.equal(matches[0].headSubject, 'Local stage two');
  assert.equal(matches[0].upstream, 'origin/main');
  assert.equal(matches[0].ahead, 1);
  assert.equal(matches[0].behind, 0);
  assert.equal(matches[0].dirty, true);
  assert.equal(matches[0].requiresExplicitConfirmation, true);
});

test('scan skips dot-directories and node_modules and honors its depth bound', async (t) => {
  const fixture = mkdtempSync(join(scratchRoot, 'bounded-scan-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const home = join(fixture, 'home');
  const projects = join(home, 'Projects');
  const hidden = join(home, '.hidden', 'repo');
  const dependency = join(home, 'node_modules', 'repo');
  const tooDeep = join(home, 'one', 'two', 'repo');
  mkdirSync(projects, { recursive: true });
  initializeRepository(hidden, 'https://github.com/example/hidden.git');
  initializeRepository(dependency, 'https://github.com/example/dependency.git');
  initializeRepository(tooDeep, 'https://github.com/example/deep.git');

  const repositories = await discoverImportGitDirectories({
    projectsRoot: projects,
    homeDirectory: home,
    runGit: git,
    maxDepth: 2,
  });
  assert.deepEqual(repositories, []);
});

test('registered project paths are inspected even when deeper than the home scan', async (t) => {
  const fixture = mkdtempSync(join(scratchRoot, 'registered-path-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const home = join(fixture, 'home');
  const projects = join(home, 'Projects');
  const registered = join(home, 'one', 'two', 'three', 'registered-repo');
  mkdirSync(projects, { recursive: true });
  initializeRepository(registered, 'https://github.com/example/registered.git');

  const repositories = await discoverImportGitDirectories({
    projectsRoot: projects,
    homeDirectory: home,
    registeredPaths: [registered],
    runGit: git,
    maxDepth: 2,
  });
  const matches = matchingImportGitDirectories(repositories, 'git@github.com:EXAMPLE/REGISTERED.git');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].path, registered);
});

test('direct target inspection distinguishes a different remote from a non-repository', async (t) => {
  const fixture = mkdtempSync(join(scratchRoot, 'collision-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const differentRepo = join(fixture, 'Repo');
  const plainFolder = join(fixture, 'plain');
  initializeRepository(differentRepo, 'https://github.com/another/project.git');
  mkdirSync(plainFolder);

  const repoResult = await inspectImportGitDirectory(differentRepo, { runGit: git });
  const plainResult = await inspectImportGitDirectory(plainFolder, { runGit: git });
  assert.equal(repoResult.kind, 'git_repo');
  assert.equal(repoResult.normalizedRemote, 'github.com/another/project');
  assert.equal(plainResult.kind, 'not_git_repo');
});

test('cross-node route requires an explicit register action and retains the absent-repo clone path', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const routeStart = server.indexOf("app.post('/api/nodes/import'");
  const routeEnd = server.indexOf('// ── Apollo Setup Arc', routeStart);
  const route = server.slice(routeStart, routeEnd);

  assert.match(route, /status: 'needs_confirmation'/);
  assert.match(route, /requestedAction\?\.action === 'register'/);
  assert.match(route, /status: 'registered_existing'/);
  assert.match(route, /status: 'name_collision'/);
  assert.ok(route.indexOf('existingCandidates.length > 0') < route.indexOf("buildImportCloneArgs(cloneRemote"));
  assert.match(route, /buildImportCloneArgs\(cloneRemote, importTempDir/);

  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(dashboard, /Existing clone found/);
  assert.match(dashboard, /Register this folder/);
  assert.match(dashboard, /unpushed commit/);
  assert.match(dashboard, /existingCloneActions: \{ \[slug\]: \{ action: 'register', path \} \}/);
});
