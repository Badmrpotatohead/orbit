import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { resolveReferenceDeltaRegistry } from '../src/server.js';

const registry = (...names) => names.map(name => `### ${name}\n\n- entry`).join('\n\n');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-reference-registry-'));
  const projectPath = join(root, 'project');
  const projectCore = join(projectPath, 'custom-context', 'core');
  const defaultsCore = join(root, 'defaults', 'core');
  mkdirSync(projectCore, { recursive: true });
  mkdirSync(defaultsCore, { recursive: true });
  return {
    root,
    project: { path: projectPath, context_dir: 'custom-context', slug: 'sample-app' },
    projectCore,
    defaultsCore,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('v4 is preferred over v3 and a hypothetical v5 automatically wins', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.projectCore, 'sample-app-reference-v3.md'), registry('V3 feature'));
    writeFileSync(join(f.projectCore, 'sample-app-reference-v4.md'), registry('V4 feature'));
    let result = resolveReferenceDeltaRegistry({ project: f.project, defaultsCoreDir: f.defaultsCore, logger: () => {} });
    assert.equal(result.filename, 'sample-app-reference-v4.md');
    assert.deepEqual(result.featureNames, ['V4 feature']);

    writeFileSync(join(f.projectCore, 'sample-app-reference-v5.md'), registry('V5 feature'));
    result = resolveReferenceDeltaRegistry({ project: f.project, defaultsCoreDir: f.defaultsCore, logger: () => {} });
    assert.equal(result.filename, 'sample-app-reference-v5.md');
    assert.deepEqual(result.featureNames, ['V5 feature']);
  } finally {
    f.cleanup();
  }
});

test('a zero-feature or unreadable highest version falls through to the next parseable candidate', () => {
  const f = fixture();
  try {
    const logs = [];
    writeFileSync(join(f.projectCore, 'sample-app-reference-v6.md'), 'malformed: no feature headings');
    writeFileSync(join(f.projectCore, 'sample-app-reference-v5.md'), registry('Unreadable feature'));
    writeFileSync(join(f.projectCore, 'sample-app-reference-v4.md'), registry('Fallback feature'));
    const result = resolveReferenceDeltaRegistry({
      project: f.project,
      defaultsCoreDir: f.defaultsCore,
      logger: message => logs.push(message),
      readText: filePath => {
        if (filePath.endsWith('sample-app-reference-v5.md')) throw new Error('simulated read failure');
        return readFileSync(filePath, 'utf8');
      },
    });
    assert.equal(result.filename, 'sample-app-reference-v4.md');
    assert.deepEqual(result.featureNames, ['Fallback feature']);
    assert.ok(logs.some(message => message.includes('sample-app-reference-v6.md') && message.includes('zero feature names')));
    assert.ok(logs.some(message => message.includes('sample-app-reference-v5.md') && message.includes('unreadable')));
  } finally {
    f.cleanup();
  }
});

test('project core wins a same-version tie, while a higher defaults version still wins globally', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.projectCore, 'sample-app-reference-v4.md'), registry('Project V4'));
    writeFileSync(join(f.defaultsCore, 'sample-app-reference-v4.md'), registry('Defaults V4'));
    let result = resolveReferenceDeltaRegistry({ project: f.project, defaultsCoreDir: f.defaultsCore, logger: () => {} });
    assert.equal(result.source, 'project');
    assert.deepEqual(result.featureNames, ['Project V4']);

    writeFileSync(join(f.defaultsCore, 'sample-app-reference-v5.md'), registry('Defaults V5'));
    result = resolveReferenceDeltaRegistry({ project: f.project, defaultsCoreDir: f.defaultsCore, logger: () => {} });
    assert.equal(result.source, 'defaults');
    assert.equal(result.filename, 'sample-app-reference-v5.md');
  } finally {
    f.cleanup();
  }
});

test('missing registries warn and return an empty feature set without throwing', () => {
  const f = fixture();
  try {
    const logs = [];
    const result = resolveReferenceDeltaRegistry({ project: f.project, defaultsCoreDir: f.defaultsCore, logger: message => logs.push(message) });
    assert.deepEqual(result.featureNames, []);
    assert.equal(result.filename, null);
    assert.ok(logs.some(message => message.includes('registry warning')));
  } finally {
    f.cleanup();
  }
});

test('orbit resolves its naturally slug-derived filenames without a special case', () => {
  const f = fixture();
  try {
    f.project.slug = 'orbit';
    writeFileSync(join(f.projectCore, 'orbit-reference-v4.md'), registry('Orbit feature'));
    const logs = [];
    const result = resolveReferenceDeltaRegistry({
      project: f.project,
      defaultsCoreDir: f.defaultsCore,
      logger: message => logs.push(message),
    });
    assert.equal(result.filename, 'orbit-reference-v4.md');
    assert.deepEqual(result.featureNames, ['Orbit feature']);
    assert.ok(logs.includes('[reference-delta] orbit registry: orbit-reference-v4.md (1 features)'));
  } finally {
    f.cleanup();
  }
});
