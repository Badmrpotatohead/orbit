import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildManifestContextSection,
  listGlobalFilesWithSource,
  seedGlobalContextDefaults,
} from '../src/context.js';

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'orbit-context-manifest-'));
}

function writeDefaults(defaultsDir) {
  mkdirSync(defaultsDir, { recursive: true });
  writeFileSync(join(defaultsDir, 'context-manifest.json'), JSON.stringify({
    manifestVersion: '1.0',
    rules: [
      { id: 'always', path: 'global/agent-operating-rules.md', scope: 'global', loadPolicy: 'always_inject' },
      { id: 'workflow', path: 'global/orbit-workflow.md', scope: 'global', loadPolicy: 'workflow_specific', classifications: ['queued'] },
      { id: 'ui', path: 'global/ux-rubric.md', scope: 'global', loadPolicy: 'ui_specific', classifications: ['ui'] },
      { id: 'core', path: 'core/orbit-reference-v3.md', scope: 'core', loadPolicy: 'on_demand' },
    ],
  }), 'utf8');
  writeFileSync(join(defaultsDir, 'agent-operating-rules.md'), 'DEFAULT RULES\n', 'utf8');
  writeFileSync(join(defaultsDir, 'orbit-workflow.md'), 'DEFAULT WORKFLOW\n', 'utf8');
  writeFileSync(join(defaultsDir, 'ux-rubric.md'), 'DEFAULT UX\n', 'utf8');
}

test('seedGlobalContextDefaults copies missing defaults without overwriting existing user files', () => {
  const root = makeRoot();
  try {
    const defaultsDir = join(root, 'defaults', 'global');
    const userDir = join(root, 'home', 'global');
    writeDefaults(defaultsDir);
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, 'agent-operating-rules.md'), 'USER RULES\n', 'utf8');

    const copied = seedGlobalContextDefaults(userDir, defaultsDir);

    assert.equal(readFileSync(join(userDir, 'agent-operating-rules.md'), 'utf8'), 'USER RULES\n');
    assert.equal(readFileSync(join(userDir, 'orbit-workflow.md'), 'utf8'), 'DEFAULT WORKFLOW\n');
    assert.ok(copied.includes('orbit-workflow.md'));
    assert.ok(copied.includes('context-manifest.json'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('manifest injection differs for queued and UI prompt classifications', () => {
  const root = makeRoot();
  try {
    const defaultsDir = join(root, 'defaults', 'global');
    const userDir = join(root, 'home', 'global');
    const coreDir = join(root, 'defaults', 'core');
    writeDefaults(defaultsDir);
    mkdirSync(userDir, { recursive: true });
    mkdirSync(coreDir, { recursive: true });
    writeFileSync(join(coreDir, 'orbit-reference-v3.md'), 'CORE DOC\n', 'utf8');

    const queued = buildManifestContextSection(userDir, defaultsDir, coreDir, 'queued');
    const ui = buildManifestContextSection(userDir, defaultsDir, coreDir, 'ui');

    assert.match(queued, /Path: .*[\\/]agent-operating-rules\.md/);
    assert.match(queued, /Path: .*[\\/]orbit-workflow\.md/);
    assert.doesNotMatch(queued, /DEFAULT RULES/);
    assert.doesNotMatch(queued, /DEFAULT WORKFLOW/);
    assert.doesNotMatch(queued, /DEFAULT UX/);
    assert.doesNotMatch(queued, /CORE DOC/);

    assert.match(ui, /DEFAULT RULES/);
    assert.match(ui, /DEFAULT UX/);
    assert.doesNotMatch(ui, /DEFAULT WORKFLOW/);
    assert.doesNotMatch(ui, /CORE DOC/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('corrupt manifest falls back to hardcoded default behavior and warns', () => {
  const root = makeRoot();
  const warnings = [];
  try {
    const defaultsDir = join(root, 'defaults', 'global');
    const userDir = join(root, 'home', 'global');
    mkdirSync(defaultsDir, { recursive: true });
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(defaultsDir, 'context-manifest.json'), '{ not json', 'utf8');
    writeFileSync(join(defaultsDir, 'agent-operating-rules.md'), 'DEFAULT RULES\n', 'utf8');
    writeFileSync(join(defaultsDir, 'orbit-workflow.md'), 'DEFAULT WORKFLOW\n', 'utf8');
    writeFileSync(join(defaultsDir, 'orbit-product-defaults.md'), 'PRODUCT DEFAULTS\n', 'utf8');

    const section = buildManifestContextSection(userDir, defaultsDir, join(root, 'core'), 'queued', {
      logger: (line) => warnings.push(line),
    });

    assert.match(section, /Path: .*[\\/]agent-operating-rules\.md/);
    assert.match(section, /Path: .*[\\/]orbit-workflow\.md/);
    assert.doesNotMatch(section, /DEFAULT RULES/);
    assert.doesNotMatch(section, /DEFAULT WORKFLOW/);
    assert.match(section, /Context manifest fallback active/);
    assert.ok(warnings.some((line) => /context-manifest/.test(line)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('global file index labels injected files and core searchable files', () => {
  const root = makeRoot();
  try {
    const defaultsDir = join(root, 'defaults', 'global');
    const userDir = join(root, 'home', 'global');
    const coreDir = join(root, 'defaults', 'core');
    writeDefaults(defaultsDir);
    mkdirSync(userDir, { recursive: true });
    mkdirSync(coreDir, { recursive: true });
    writeFileSync(join(coreDir, 'orbit-reference-v3.md'), 'CORE DOC\n', 'utf8');

    const files = listGlobalFilesWithSource(userDir, defaultsDir, coreDir);
    const workflow = files.find((file) => file.name === 'orbit-workflow');
    const core = files.find((file) => file.name === 'orbit-reference-v3');

    assert.deepEqual(workflow.injectedFor, ['queued']);
    assert.equal(workflow.contextRole, 'injected');
    assert.equal(core.fileSource, 'core');
    assert.equal(core.searchable, true);
    assert.equal(core.active, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('queued manifest pointer index supports explicit capped inline opt-in', () => {
  const root = makeRoot();
  try {
    const defaultsDir = join(root, 'defaults', 'global');
    const userDir = join(root, 'home', 'global');
    mkdirSync(defaultsDir, { recursive: true });
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(defaultsDir, 'context-manifest.json'), JSON.stringify({
      manifestVersion: '1.0',
      rules: [
        { id: 'tiny', path: 'global/tiny.md', scope: 'global', loadPolicy: 'always_inject', description: 'Tiny must-read', inline: true },
        { id: 'large', path: 'global/large.md', scope: 'global', loadPolicy: 'always_inject', description: 'Large reference', inline: true },
      ],
    }), 'utf8');
    writeFileSync(join(defaultsDir, 'tiny.md'), 'TINY INLINE\n', 'utf8');
    writeFileSync(join(defaultsDir, 'large.md'), `${'x'.repeat(2200)}\n`, 'utf8');

    const section = buildManifestContextSection(userDir, defaultsDir, join(root, 'core'), 'queued');

    assert.match(section, /Path: .*[\\/]tiny\.md/);
    assert.match(section, /Purpose: Tiny must-read/);
    assert.match(section, /TINY INLINE/);
    assert.match(section, /Path: .*[\\/]large\.md/);
    assert.match(section, /Inline skipped: 2200 bytes exceeds 2048 byte per-file cap/);
    assert.doesNotMatch(section, new RegExp('x'.repeat(100)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release defaults do not include personal writing-style files', () => {
  assert.equal(existsSync(join(process.cwd(), 'defaults', 'global', 'chris-writing-style.md')), false);
  assert.equal(existsSync(join(process.cwd(), 'defaults', 'core', 'chris-writing-style.md')), false);
});
