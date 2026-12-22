// A new project is registered before Orbit runs `git init` in it. The writer
// gate remembered that moment as a definitive 'missing-dot-git' identity
// failure, so the first finished run in every new project was refused:
// "publication writer gate refused canonical publication: identity_contradiction
// / missing-dot-git". Registration now refreshes the identity once Git exists.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach } from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  authorizePublicationMutation,
  configurePublicationWriterGateRuntime,
  refreshPublicationWriterLaneForConfiguredProject,
  resetPublicationWriterGateRuntimeForTests,
  seedPublicationWriterLaneForConfiguredProject,
  waitForPublicationWriterGateHydration,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';

const roots = new Set();
afterEach(() => {
  resetPublicationWriterGateRuntimeForTests();
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  roots.clear();
});

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('a project registered before git init can publish once its identity is refreshed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-new-project-identity-'));
  roots.add(root);
  const repo = join(root, 'tip-calc');
  mkdirSync(repo);
  const db = new DatabaseSync(':memory:');
  try {
    configurePublicationWriterGateRuntime({ db, projects: {} });
    seedPublicationWriterLaneForConfiguredProject({ project: 'tip-calc', repositoryPath: repo });
    await waitForPublicationWriterGateHydration();

    git(repo, ['init', '-b', 'master']);
    git(repo, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '--allow-empty', '-m', 'Initial commit']);

    // Without the refresh the gate answers from the stale pre-git failure.
    const stale = authorizePublicationMutation({ repositoryPath: repo, writerSite: 'new-project-fixture' });
    assert.equal(stale.result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION);
    assert.equal(stale.reason, 'missing-dot-git');

    const refreshed = await refreshPublicationWriterLaneForConfiguredProject({ project: 'tip-calc', repositoryPath: repo });
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
    const permitted = authorizePublicationMutation({ repositoryPath: repo, writerSite: 'new-project-fixture' });
    assert.notEqual(permitted.result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, JSON.stringify(permitted));
    assert.equal(permitted.result, WRITER_GATE_RESULTS.LEGACY_PERMIT, JSON.stringify(permitted));
  } finally {
    db.close();
  }
});

test('project registration refreshes publication identity right after Orbit creates the repository', () => {
  const source = readFileSync(new URL('../src/project-registration.js', import.meta.url), 'utf8');
  const init = source.indexOf('initialization = await initializeProjectGit(');
  const refresh = source.indexOf('await refreshPublicationWriterLaneForConfiguredProject(');
  const recorded = source.indexOf('const project = patchOrbitGit(slug, nextGit);');
  assert.ok(init > 0 && refresh > init && recorded > refresh, 'refresh must run after git init and before the setup is recorded');
});
