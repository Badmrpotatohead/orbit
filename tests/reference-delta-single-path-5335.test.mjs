import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildProjectScaffoldPlan, writeProjectScaffold } from '../src/project-scaffold.js';
import { readQueueAllWorkerSnapshots } from '../src/queue-all-worker-snapshots.js';

function delta(...names) {
  return `# Delta\n\n## Pending entries\n\n${names.map(name => `### ${name}\n- entry`).join('\n\n')}\n`;
}

test('project scaffolding exposes only the canonical core reference delta', () => {
  const plan = buildProjectScaffoldPlan({
    projectName: 'Sample App',
    projectSlug: 'sample-app',
    projectPath: 'C:/sample-app',
  });
  const paths = plan.files.map(file => file.path);

  assert.ok(paths.includes('context/core/sample-app-reference-delta.md'));
  assert.equal(paths.includes('context/sample-app-reference-delta.md'), false);
});

test('project scaffold writes the slugged delta only under context/core', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-reference-delta-scaffold-5351-'));
  try {
    const result = writeProjectScaffold(root, 'Throwaway App', 'throwaway-app', {
      writePaths: ['context/core/throwaway-app-reference-delta.md'],
    });
    const canonicalPath = join(root, 'context', 'core', 'throwaway-app-reference-delta.md');

    assert.deepEqual(result.filesWritten, ['context/core/throwaway-app-reference-delta.md']);
    assert.match(readFileSync(canonicalPath, 'utf8'), /^# Throwaway App Reference - Delta Log/m);
    assert.match(readFileSync(canonicalPath, 'utf8'), /_Project slug: `throwaway-app`\._/);
    assert.equal(existsSync(join(root, 'context', 'throwaway-app-reference-delta.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('queue response counters ignore a legacy non-core delta', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-reference-delta-5335-'));
  try {
    mkdirSync(join(root, 'context', 'core'), { recursive: true });
    writeFileSync(join(root, 'context', 'core', 'orbit-reference-delta.md'), delta('Canonical one', 'Canonical two'));
    writeFileSync(join(root, 'context', 'orbit-reference-delta.md'), delta('Legacy only'));

    const snapshots = await readQueueAllWorkerSnapshots({
      projects: { orbit: { path: root, slug: 'orbit', context_dir: 'context' } },
      params: { activeOnly: true, showAll: false },
      rows: [],
      activeProcesses: [],
      orbitDir: null,
      qaDbPath: null,
    });

    assert.equal(snapshots.counters.deltaEntryCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('production consumers and the scaffold writer use the canonical resolver', () => {
  const scaffold = readFileSync(new URL('../src/project-scaffold.js', import.meta.url), 'utf8');
  const queue = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const snapshots = readFileSync(new URL('../src/queue-all-worker-snapshots.js', import.meta.url), 'utf8');
  const contextBuilder = readFileSync(new URL('../src/context-builder.js', import.meta.url), 'utf8');

  assert.doesNotMatch(scaffold, /slugReferenceDeltaPath|scaffoldSlugDeltaContent/);
  assert.match(scaffold, /resolveReferenceDeltaPath\(projectSlug\)/);
  assert.match(queue, /resolveReferenceDeltaPath\(project\.slug \|\| 'orbit'/);
  assert.match(snapshots, /resolveReferenceDeltaPath\(orbitProject\.slug \|\| 'orbit'/);
  assert.match(contextBuilder, /resolveReferenceDeltaPath\('orbit'\)/);
});
