import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import {
  findMemtraceRepoByProjectPath,
  validateMemtraceWorkspaceIdentity,
} from '../src/memtrace-workspace.js';

const liveRepos = JSON.parse(readFileSync(new URL('./fixtures/memtrace-repos-live-6926.json', import.meta.url), 'utf8'));
const configuredProjects = JSON.parse(readFileSync(new URL('./fixtures/orbit-projects-live-6926.json', import.meta.url), 'utf8'));

function loadPanelContext() {
  const code = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');
  const storage = new Map();
  const context = {
    console,
    esc: value => String(value ?? ''),
    AbortController,
    URL,
    fetch,
    setTimeout,
    clearTimeout,
    renderMemtraceView: () => {},
    state: { statuses: [] },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  };
  context.window = context;
  vm.runInNewContext(code, context, { filename: 'memtrace-panel.js' });
  return context;
}

test('captured live parent roster matches Orbit configured paths and verifies its owner', () => {
  assert.equal(liveRepos.length, 37);
  assert.equal(configuredProjects.length, 34);

  const matches = configuredProjects.map(project => ({
    project,
    match: findMemtraceRepoByProjectPath(liveRepos, project.path),
  }));
  assert.equal(matches.filter(item => item.match).length, 27);
  assert.equal(matches.find(item => item.project.slug === 'orbit').match.repoId, 'Orbit');
  assert.equal(matches.find(item => item.project.slug === 'qubic').match, null);

  const identity = validateMemtraceWorkspaceIdentity({
    workspaceMode: 'parent',
    workspacePath: 'C:\\Sivants Projects',
    projectRoot: 'C:\\Sivants Projects\\Orbit',
    repos: liveRepos,
    responsive: true,
  });
  assert.equal(identity.state, 'correct');
});

test('panel row pipeline pairs the same 27 live repos instead of rendering every project as not indexed', () => {
  const ctx = loadPanelContext();
  const paired = configuredProjects.map(project => ({
    project,
    repo: liveRepos.find(repo => ctx._memtraceRepoMatchesProject(repo, project)) || null,
  }));

  assert.equal(paired.filter(item => item.repo).length, 27);
  for (const { project, repo } of paired.filter(item => item.repo)) {
    const row = ctx._memtraceDeriveProjectIndexStatus({
      stateData: { ready: true },
      repo,
      proj: project,
      activeSlug: project.slug,
      repoId: repo.repo_id,
    });
    assert.notEqual(row.state, 'not-indexed', project.slug);
  }
});

test('stable channel does not offer the live nightly version over the same stable release', () => {
  const ctx = loadPanelContext();
  ctx._memtraceApplyLatestVersion('1.1.6-nightly.20260831.4', '1.1.6');
  assert.equal(ctx._memtraceVersionInfo.updateAvailable, false);
});
