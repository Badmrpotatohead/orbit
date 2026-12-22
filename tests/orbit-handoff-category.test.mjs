import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readCategorizedHandoff, updateCategorizedHandoff } from '../src/handoff.js';

function makeProjectRoot() {
  return mkdtempSync(join(tmpdir(), 'orbit-handoff-category-'));
}

function makeConfig(root) {
  return {
    projects: {
      orbit: {
        path: root,
        display_name: 'Orbit',
        context_dir: 'context',
        completion_log: 'COMPLETION_LOG.md',
        handoffDefaultMode: 'override',
      },
    },
  };
}

function writeHandoffDefault(root, marker = 'DEFAULT v1') {
  const contextDir = join(root, 'context');
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(contextDir, 'handoff-default.md'), `# ORBIT HANDOFF DEFAULT\n\n${marker}`, 'utf8');
}

test('orbit_handoff asks for category before writing', () => {
  const root = makeProjectRoot();
  try {
    const config = makeConfig(root);
    const result = updateCategorizedHandoff('orbit', undefined, config);

    assert.equal(result.needsInput, true);
    assert.match(result.question, /What handoff category is this chat\?/);
    assert.equal(existsSync(join(root, 'context', 'handoffs', 'general.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_handoff writes categorized files with fresh default and preserves previous sessions', () => {
  const root = makeProjectRoot();
  try {
    const contextDir = join(root, 'context');
    const handoffsDir = join(contextDir, 'handoffs');
    mkdirSync(handoffsDir, { recursive: true });
    writeHandoffDefault(root);

    const existing = [
      '# ORBIT HANDOFF DEFAULT',
      '',
      'DEFAULT v1',
      '',
      '# Orbit Handoff - general',
      '',
      '## Session Summary - 2026-05-14T09:00:00.000Z',
      '',
      'Project: Orbit',
      'Current queue state: Active prompt #1988 - Fix dashboard login',
      'Last shipped prompt: #1987 - Fix boot race',
      'Code status: working',
      'Prompts shipped this session: 2',
      '',
      'Key decisions / changes made this session:',
      '- #1988 - Fixed the dashboard login flow',
      '',
      "Active items / what's next:",
      '- Continue verifying the login path.',
      '',
      '## Previous Sessions',
      '',
      '### Session Summary - 2026-05-13T09:00:00.000Z',
      '',
      'Project: Orbit',
      'Current queue state: No active prompt in queue',
      'Last shipped prompt: #1986 - Fix PWA regression',
      'Code status: idle',
      'Prompts shipped this session: 1',
      '',
      '### Session Summary - 2026-05-12T09:00:00.000Z',
      '',
      'Project: Orbit',
      'Current queue state: No active prompt in queue',
      'Last shipped prompt: #1985 - Feature work',
      'Code status: idle',
      'Prompts shipped this session: 1',
      '',
    ].join('\n');
    writeFileSync(join(handoffsDir, 'general.md'), existing, 'utf8');

    const config = makeConfig(root);
    const result = updateCategorizedHandoff('orbit', 'general', 'Session summary drafted by chat', config);

    assert.equal(result.error, undefined);
    assert.equal(result.category, 'general');
    assert.equal(result.path, join(handoffsDir, 'general.md'));
    assert.ok(result.preservedSummaries > 0);

    const content = readFileSync(join(handoffsDir, 'general.md'), 'utf8');
    assert.match(content, /^# ORBIT HANDOFF DEFAULT/m);
    assert.match(content, /^# Orbit Handoff - general/m);
    assert.match(content, /Session summary drafted by chat/m);
    assert.match(content, /## Session Summary - /m);
    assert.match(content, /## Previous Sessions/m);
    assert.match(content, /### Session Summary - 2026-05-14T09:00:00\.000Z/m);
    assert.equal(existsSync(join(contextDir, 'handoff-latest.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_handoff writes AI-authored content verbatim inside a safe block and preserves history', () => {
  const root = makeProjectRoot();
  try {
    const contextDir = join(root, 'context');
    const handoffsDir = join(contextDir, 'handoffs');
    mkdirSync(handoffsDir, { recursive: true });
    writeHandoffDefault(root);

    const existing = [
      '# ORBIT HANDOFF DEFAULT',
      '',
      'DEFAULT v1',
      '',
      '# Orbit Handoff - general',
      '',
      '## Session Summary - 2026-05-16T09:00:00.000Z',
      '',
      'Project: Orbit',
      'Current queue state: No active prompt in queue',
      'Last shipped prompt: #1987 - Fix boot race',
      'Code status: idle',
      'Prompts shipped this session: 1',
      '',
      'Key decisions / changes made this session:',
      '- #1987 - Fixed the boot race',
      '',
      '## Previous Sessions',
      '',
      '### Session Summary - 2026-05-15T09:00:00.000Z',
      '',
      'Project: Orbit',
      'Current queue state: No active prompt in queue',
      'Last shipped prompt: #1986 - Feature work',
      'Code status: idle',
      'Prompts shipped this session: 1',
      '',
    ].join('\n');
    writeFileSync(join(handoffsDir, 'general.md'), existing, 'utf8');

    const content = [
      '## AI Summary',
      '',
      'This handoff was drafted by AI before the tool call.',
      '',
      '## Previous Sessions',
      '',
      '- This heading should stay inside the summary block, not replace the real section.',
    ].join('\n');

    const config = makeConfig(root);
    const result = updateCategorizedHandoff('orbit', 'general', content, config);

    assert.equal(result.error, undefined);
    const written = readFileSync(join(handoffsDir, 'general.md'), 'utf8');
    assert.match(written, /^# ORBIT HANDOFF DEFAULT/m);
    assert.match(written, /## Session Summary - /m);
    assert.match(written, /    ## AI Summary/m);
    assert.match(written, /    ## Previous Sessions/m);
    assert.doesNotMatch(written, /Auto-generated — AI content preferred/);
    assert.match(written, /## Previous Sessions/m);
    assert.match(written, /### Session Summary - 2026-05-16T09:00:00\.000Z/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_handoff re-reads default and does not duplicate previous sessions on sequential writes', () => {
  const root = makeProjectRoot();
  try {
    const handoffsDir = join(root, 'context', 'handoffs');
    mkdirSync(handoffsDir, { recursive: true });
    writeHandoffDefault(root, 'DEFAULT v1');

    const existing = [
      '# ORBIT HANDOFF DEFAULT',
      '',
      'DEFAULT v1',
      '',
      '# Orbit Handoff - general',
      '',
      '## Session Summary - 2026-05-16T09:00:00.000Z',
      '',
      'Original current summary',
      '',
      '## Previous Sessions',
      '',
      '### Session Summary - 2026-05-15T09:00:00.000Z',
      '',
      'Original previous summary',
      '',
    ].join('\n');
    const targetPath = join(handoffsDir, 'general.md');
    writeFileSync(targetPath, existing, 'utf8');

    const config = makeConfig(root);
    const first = updateCategorizedHandoff('orbit', 'general', 'First drafted summary', config);
    assert.equal(first.error, undefined);

    writeHandoffDefault(root, 'DEFAULT v1');
    const second = updateCategorizedHandoff('orbit', 'general', 'Second drafted summary', config);
    assert.equal(second.error, undefined);

    const written = readFileSync(targetPath, 'utf8');
    assert.match(written, /DEFAULT v1/);
    assert.equal((written.match(/Second drafted summary/g) || []).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_handoff rejects whitespace-only content now that auto-generated fallback is disabled', () => {
  const root = makeProjectRoot();
  try {
    const handoffsDir = join(root, 'context', 'handoffs');
    mkdirSync(handoffsDir, { recursive: true });
    writeHandoffDefault(root);
    const targetPath = join(handoffsDir, 'general.md');
    const before = [
      '# Orbit Handoff - general',
      '',
      '## Session Summary - 2026-05-16T09:00:00.000Z',
      '',
      'Project: Orbit',
      '',
      '## Previous Sessions',
      '',
    ].join('\n');
    writeFileSync(targetPath, before, 'utf8');

    const config = makeConfig(root);
    const result = updateCategorizedHandoff('orbit', 'general', '   \n\t', config);

    assert.match(result.error, /Handoff content is required/i);
    const written = readFileSync(targetPath, 'utf8');
    assert.equal(written, before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_handoff rejects traversal and path separators in project and category', () => {
  const root = makeProjectRoot();
  try {
    const config = makeConfig(root);

    assert.match(updateCategorizedHandoff('..\\orbit', 'general', config).error, /path traversal|path separators/);
    assert.match(updateCategorizedHandoff('orbit', '../general', config).error, /path traversal|path separators/);
    assert.match(readCategorizedHandoff('orbit/sub', 'general', config).error, /path traversal|path separators/);
    assert.match(readCategorizedHandoff('orbit', 'hand/off', config).error, /path traversal|path separators/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orbit_handoff reads direct category and lists exact cross-project matches', () => {
  const orbitRoot = makeProjectRoot();
  const hfiRoot = makeProjectRoot();
  try {
    const config = {
      projects: {
        orbit: {
          path: orbitRoot,
          display_name: 'Orbit',
          context_dir: 'context',
          completion_log: 'COMPLETION_LOG.md',
        },
        hereforit: {
          path: hfiRoot,
          display_name: 'HereForIt',
          context_dir: 'context',
          completion_log: 'COMPLETION_LOG.md',
        },
      },
    };
    mkdirSync(join(orbitRoot, 'context', 'handoffs'), { recursive: true });
    mkdirSync(join(hfiRoot, 'context', 'handoffs'), { recursive: true });
    writeFileSync(join(orbitRoot, 'context', 'handoffs', 'general.md'), '# Orbit Notes\n\nBody', 'utf8');
    writeFileSync(join(hfiRoot, 'context', 'handoffs', 'general.md'), '# HFI Notes\n\nBody', 'utf8');
    writeFileSync(join(hfiRoot, 'context', 'handoffs', 'apollo.md'), '# HFI Apollo Notes\n\nBody', 'utf8');

    const direct = readCategorizedHandoff('hereforit', 'apollo', config);
    assert.equal(direct.error, undefined);
    assert.equal(direct.project, 'hereforit');
    assert.equal(direct.category, 'apollo');
    assert.ok(direct.handoff.endsWith('# HFI Apollo Notes\n\nBody'));

    const ambiguous = readCategorizedHandoff(undefined, 'general', config);
    assert.equal(ambiguous.ambiguous, true);
    assert.deepEqual(ambiguous.projects, ['orbit', 'hereforit']);
    assert.match(ambiguous.message, /Found handoffs named 'general' in: orbit, hereforit/);

    const missing = readCategorizedHandoff(undefined, 'missing', config);
    assert.match(missing.error, /No handoff named 'missing'/);
    assert.deepEqual(missing.handoffs.map((item) => `${item.project}/${item.category}`).sort(), [
      'hereforit/apollo',
      'hereforit/general',
      'orbit/general',
    ]);
  } finally {
    rmSync(orbitRoot, { recursive: true, force: true });
    rmSync(hfiRoot, { recursive: true, force: true });
  }
});

test('orbit_handoff reports empty handoffs and prepends defaults to hand-created text', () => {
  const root = makeProjectRoot();
  try {
    const config = makeConfig(root);
    writeHandoffDefault(root);
    const handoffsDir = join(root, 'context', 'handoffs');
    mkdirSync(handoffsDir, { recursive: true });
    writeFileSync(join(handoffsDir, 'empty.md'), '', 'utf8');
    writeFileSync(join(handoffsDir, 'invalid.md'), 'plain text without a markdown heading', 'utf8');

    assert.match(readCategorizedHandoff('orbit', 'empty', config).error, /empty/);
    const handCreated = readCategorizedHandoff('orbit', 'invalid', config);
    assert.equal(handCreated.error, undefined);
    assert.match(handCreated.handoff, /^# ORBIT HANDOFF DEFAULT/);
    assert.ok(handCreated.handoff.endsWith('plain text without a markdown heading'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
