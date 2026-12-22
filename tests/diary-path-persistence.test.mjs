// A diary registered with a caller-supplied path must persist that path to the project.
//
// The viewer (/projects/:slug/diary) resolves a project's diary from config ONLY:
//   setting(project,'diary.path') ?? project.diaryPath ?? project.settings.diaryPath
// The `diaryPath` argument to orbit_register_diary was a one-shot fallback — it wrote
// every file and was then discarded. So the diary existed on disk while the endpoint
// reported {configured:false}, and the dashboard stripped the Diary tab entirely. The
// button did nothing because the tab it belonged to had been removed.
//
// Observed 2026-07-26 on `lanternwake`: diary/lanternwake-build-001.html existed with
// real entries; /projects/lanternwake/diary?check=1 returned configured:false. Checking
// blc and orbit returned configured:false too — only `imagestudio` ever worked, because
// its diaryPath is hardcoded in PROJECT_CONFIG_DEFAULTS_BY_SLUG.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerExternalDiaryRun } from '../src/diary-registration.js';

function projectRoot() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-diary-'));
  mkdirSync(join(root, 'diary'), { recursive: true });
  return root;
}

describe('diary path persistence', () => {
  test('a caller-supplied path is persisted so the viewer can find the run', () => {
    const root = projectRoot();
    const saved = [];
    const result = registerExternalDiaryRun({
      project: { path: root },              // no diaryPath configured — the real bug shape
      runId: 'run-001',
      diaryPath: 'diary',
      persistDiaryPath: (p) => saved.push(p),
    });
    assert.equal(result.status, 'created');
    assert.deepEqual(saved, ['diary'], 'the resolved path must be handed to the persister');
    assert.equal(result.diaryPathPersisted, true);
    assert.ok(existsSync(join(root, result.diaryFile)), 'the diary file is still written');
  });

  test('a path already in config is NOT rewritten', () => {
    const root = projectRoot();
    const saved = [];
    const result = registerExternalDiaryRun({
      project: { path: root, diaryPath: 'diary' },
      runId: 'run-002',
      persistDiaryPath: (p) => saved.push(p),
    });
    assert.deepEqual(saved, [], 'no config write when the project already knows the path');
    assert.equal(result.diaryPathPersisted, false);
  });

  test('settings.diaryPath also counts as already-configured', () => {
    const root = projectRoot();
    const saved = [];
    registerExternalDiaryRun({
      project: { path: root, settings: { diaryPath: 'diary' } },
      runId: 'run-003',
      persistDiaryPath: (p) => saved.push(p),
    });
    assert.deepEqual(saved, []);
  });

  test('a failing config write does not fail the registration', () => {
    // The run is already on disk by then; losing the config write must not undo it or
    // surface as a registration error the agent has to handle.
    const root = projectRoot();
    const result = registerExternalDiaryRun({
      project: { path: root },
      runId: 'run-004',
      diaryPath: 'diary',
      persistDiaryPath: () => { throw new Error('disk full'); },
    });
    assert.equal(result.status, 'created');
    assert.equal(result.diaryPathPersisted, false);
    assert.ok(existsSync(join(root, result.diaryFile)));
  });

  test('omitting the persister entirely still registers — the callback is optional', () => {
    const root = projectRoot();
    const result = registerExternalDiaryRun({
      project: { path: root },
      runId: 'run-005',
      diaryPath: 'diary',
    });
    assert.equal(result.status, 'created');
    assert.equal(result.diaryPathPersisted, false);
  });

  test('a nested path is persisted in the project-relative form the viewer expects', () => {
    const root = projectRoot();
    mkdirSync(join(root, 'tools', 'results', 'diaries'), { recursive: true });
    const saved = [];
    registerExternalDiaryRun({
      project: { path: root },
      runId: 'run-006',
      diaryPath: 'tools/results/diaries',
      persistDiaryPath: (p) => saved.push(p),
    });
    assert.deepEqual(saved, ['tools/results/diaries'], 'forward slashes, relative to the project root');
  });
});
