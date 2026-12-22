import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getContextFile } from '../src/context.js';

const tempDir = mkdtempSync(join(tmpdir(), 'orbit-handoff-prepend-'));

try {
  writeFileSync(join(tempDir, 'handoff-default.md'), 'DEFAULT-MARKER', 'utf8');
  writeFileSync(join(tempDir, 'fake-handoff.md'), 'FAKE-HANDOFF-BODY', 'utf8');
  mkdirSync(join(tempDir, 'handoffs'));
  writeFileSync(join(tempDir, 'handoffs', 'apollo.md'), 'APOLLO-HANDOFF-BODY', 'utf8');
  writeFileSync(join(tempDir, 'tech-stack.md'), 'TECH-BODY', 'utf8');

  const handoffWithDefault = getContextFile(tempDir, 'fake-handoff', tempDir);
  assert.ok(handoffWithDefault);
  assert.ok(handoffWithDefault.content.includes('ORBIT_AUTO_PREPENDED'));
  assert.ok(handoffWithDefault.content.includes('DEFAULT-MARKER'));
  assert.ok(handoffWithDefault.content.includes('FAKE-HANDOFF-BODY'));

  const nonHandoff = getContextFile(tempDir, 'tech-stack', tempDir);
  assert.ok(nonHandoff);
  assert.equal(nonHandoff.content, 'TECH-BODY');

  const defaultFile = getContextFile(tempDir, 'handoff-default', tempDir);
  assert.ok(defaultFile);
  assert.equal(defaultFile.content, 'DEFAULT-MARKER');

  const categorizedHandoff = getContextFile(tempDir, 'handoffs/apollo', tempDir);
  assert.ok(categorizedHandoff);
  assert.equal(categorizedHandoff.content, 'APOLLO-HANDOFF-BODY');

  const backwardCompat = getContextFile(tempDir, 'fake-handoff');
  assert.ok(backwardCompat);
  assert.equal(backwardCompat.content, 'FAKE-HANDOFF-BODY');
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
