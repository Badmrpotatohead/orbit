import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readCategorizedHandoff, updateCategorizedHandoff } from '../src/handoff.js';

const DAMAGED_FILE_ERROR = "Orbit could not safely identify where this handoff's session history begins. Nothing was changed or removed.";

function makeFixture(t, defaultText = '# Current Default\n\nCurrent rules.') {
  const root = mkdtempSync(join(tmpdir(), 'orbit-handoff-refresh-'));
  const contextDir = join(root, 'context');
  const handoffsDir = join(contextDir, 'handoffs');
  mkdirSync(handoffsDir, { recursive: true });
  writeFileSync(join(contextDir, 'handoff-default.md'), defaultText, 'utf8');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '', 'utf8');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    contextDir,
    handoffsDir,
    defaultText,
    config: {
      projects: {
        orbit: {
          path: root,
          display_name: 'Orbit',
          context_dir: 'context',
          completion_log: 'COMPLETION_LOG.md',
          handoffDefaultMode: 'override',
        },
      },
    },
  };
}

function assembledSuffix(category = 'general', body = '    preserved  \r\n') {
  return [
    `# Orbit Handoff - ${category}`,
    '',
    '## Session Summary - 2026-07-15T12:34:56.789Z',
    '',
    body,
  ].join('\r\n');
}

test('existing assembled handoff refreshes only the stale default in memory', (t) => {
  const fixture = makeFixture(t, '# Current Default\r\n\r\nCurrent rules.');
  const oldDefault = '# Old Default\n\nOld rules.';
  const suffix = assembledSuffix('general');
  const original = `${oldDefault}\r\n\r\n${suffix}`;
  const path = join(fixture.handoffsDir, 'general.md');
  writeFileSync(path, original, 'utf8');

  const messages = [];
  const originalLog = console.log;
  console.log = message => messages.push(message);
  try {
    const result = readCategorizedHandoff('orbit', 'general', fixture.config);
    assert.equal(result.error, undefined);
    assert.equal(result.handoff, `${fixture.defaultText}\r\n\r\n${suffix}`);
    assert.equal(result.handoff.slice(result.handoff.indexOf('# Orbit Handoff')), suffix);
    assert.deepEqual(messages, [`[handoff] refreshed stale default in general (${oldDefault.length} chars replaced)`]);
    assert.equal(readFileSync(path, 'utf8'), original);
  } finally {
    console.log = originalLog;
  }
});

test('a current embedded default is a byte-identical no-op with no refresh log', (t) => {
  const fixture = makeFixture(t);
  const suffix = assembledSuffix('general', '    unchanged\t\r\n');
  const original = `${fixture.defaultText}\r\n\r\n${suffix}`;
  const path = join(fixture.handoffsDir, 'general.md');
  writeFileSync(path, original, 'utf8');

  const messages = [];
  const originalLog = console.log;
  console.log = message => messages.push(message);
  try {
    const result = readCategorizedHandoff('orbit', 'general', fixture.config);
    assert.equal(result.handoff, original);
    assert.deepEqual(messages, []);
    assert.equal(readFileSync(path, 'utf8'), original);
  } finally {
    console.log = originalLog;
  }
});

test('a hand-created file gets the current default prepended without matching a bare heading', (t) => {
  const fixture = makeFixture(t);
  const original = '# Personal Notes\r\n\r\n## Session Summary\r\nThis is prose.  \r\n';
  const path = join(fixture.handoffsDir, 'notes.md');
  writeFileSync(path, original, 'utf8');

  const result = readCategorizedHandoff('orbit', 'notes', fixture.config);
  assert.equal(result.error, undefined);
  assert.equal(result.handoff, `${fixture.defaultText}\n\n${original}`);
  assert.equal(readFileSync(path, 'utf8'), original);
});

test('malformed assembler markers error without transforming or writing', (t) => {
  const fixture = makeFixture(t);
  const path = join(fixture.handoffsDir, 'general.md');
  const malformed = [
    '# Old Default\n\n# Orbit Handoff - general\n\nNo delimiter.',
    '# Old Default\n\n# Orbit Handoff - GENERAL\n\nNo delimiter.',
    '# Old Default\n\n# Notes\n\n## Session Summary - 2026-07-15T12:34:56.789Z\n\nBody',
    '# Old Default\n\n# Wrong Handoff - general\n\n## Session Summary - 2026-07-15T12:34:56.789Z\n\nBody',
    '# Old Default\n\n# Orbit Handoff - general\n\n## Session Summary - not-an-iso-timestamp\n\nBody',
    '# Old Default\n\n# Orbit Handoff - general\n\n## Session Summary - 2026-07-15T12:34:56.789Z\n\nBody\n\n## Session Summary - 2026-07-15T13:34:56.789Z\n\nDuplicate',
    '# Old Default\n\n## Previous Sessions\n\n# Orbit Handoff - general\n\n## Session Summary - 2026-07-15T12:34:56.789Z\n\nBody',
  ];

  for (const original of malformed) {
    writeFileSync(path, original, 'utf8');
    const result = readCategorizedHandoff('orbit', 'general', fixture.config);
    assert.equal(result.error, DAMAGED_FILE_ERROR);
    assert.equal(readFileSync(path, 'utf8'), original);

    const writeResult = updateCategorizedHandoff('orbit', 'general', 'replacement', fixture.config);
    assert.equal(writeResult.error, DAMAGED_FILE_ERROR);
    assert.equal(readFileSync(path, 'utf8'), original);
  }
});

test('default resolution failure never serves the stale handoff', (t) => {
  const fixture = makeFixture(t);
  const original = `# Old Default\n\n${assembledSuffix('general')}`;
  const path = join(fixture.handoffsDir, 'general.md');
  writeFileSync(path, original, 'utf8');
  rmSync(join(fixture.contextDir, 'handoff-default.md'));

  const result = readCategorizedHandoff('orbit', 'general', fixture.config);
  assert.match(result.error, /Could not read handoff-default\.md/);
  assert.equal(result.handoff, undefined);
  assert.equal(readFileSync(path, 'utf8'), original);
});

test('write after a default edit succeeds without force', (t) => {
  const fixture = makeFixture(t, '# Default v1');
  const first = updateCategorizedHandoff('orbit', 'general', 'first session', fixture.config);
  assert.equal(first.error, undefined);

  writeFileSync(join(fixture.contextDir, 'handoff-default.md'), '# Default v2', 'utf8');
  const second = updateCategorizedHandoff('orbit', 'general', 'second session', fixture.config);
  assert.equal(second.error, undefined);

  const written = readFileSync(join(fixture.handoffsDir, 'general.md'), 'utf8');
  assert.ok(written.startsWith('# Default v2\n\n# Orbit Handoff - general'));
  assert.match(written, /second session/);
  assert.match(written, /first session/);
});

test('every checked-in handoff refreshes dynamically with no suffix or disk content loss', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const handoffsDir = join(repoRoot, 'context', 'handoffs');
  const currentDefault = readFileSync(join(repoRoot, 'defaults', 'core', 'handoff-default.md'), 'utf8').trim();
  const files = readdirSync(handoffsDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'));
  const config = {
    projects: {
      orbit: {
        path: repoRoot,
        display_name: 'Orbit',
        context_dir: 'context',
        completion_log: 'COMPLETION_LOG.md',
        handoffDefaultMode: 'inherit',
      },
    },
  };

  for (const file of files) {
    const category = file.name.slice(0, -3);
    const path = join(handoffsDir, file.name);
    const original = readFileSync(path, 'utf8');
    const expectedTitle = `# Orbit Handoff - ${category}`;
    const titleIndex = original.indexOf(expectedTitle);
    const result = readCategorizedHandoff('orbit', category, config);

    assert.equal(result.error, undefined, file.name);
    assert.ok(result.handoff.startsWith(currentDefault), file.name);
    assert.equal(readFileSync(path, 'utf8'), original, file.name);
    if (titleIndex >= 0) {
      assert.equal(result.handoff.slice(result.handoff.indexOf(expectedTitle)), original.slice(titleIndex), file.name);
    } else {
      assert.equal(result.handoff, `${currentDefault}\n\n${original}`, file.name);
    }

    if (file.name === 'alpha.md') {
      assert.equal(original.length, 28822);
      assert.equal(result.handoff.slice(result.handoff.indexOf(expectedTitle)), original.slice(titleIndex));
    }
  }
});
