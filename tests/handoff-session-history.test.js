import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HANDOFF_SESSION_DELIMITER_REGEX,
  parseCategorizedHandoffSessions,
  updateCategorizedHandoff,
} from '../src/handoff.js';

function makeAppConfig() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-handoff-'));
  const contextDir = join(root, 'context');
  const handoffDefault = [
    '# Handoff Default',
    '',
    '## Static Reading',
    'This header has its own markdown sections and must not be parsed as a session.',
  ].join('\n');

  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '', 'utf8');
  writeFileSync(join(contextDir, 'handoff-default.md'), handoffDefault, 'utf8');

  return {
    root,
    handoffDefault,
    config: {
      projects: {
        orbit: {
          path: root,
          context_dir: 'context',
          completion_log: 'COMPLETION_LOG.md',
          display_name: 'Orbit',
          handoffDefaultMode: 'override',
        },
      },
    },
  };
}

test('orbit_handoff keeps current session plus all previous sessions', () => {
  const { root, config } = makeAppConfig();

  const first = updateCategorizedHandoff('orbit', 'general', 'first session summary', config);
  assert.equal(first.error, undefined);

  const second = updateCategorizedHandoff('orbit', 'general', 'second session summary', config);
  assert.equal(second.error, undefined);

  const third = updateCategorizedHandoff('orbit', 'general', 'third session summary', config);
  assert.equal(third.error, undefined);
  assert.equal(third.preservedSummaries, 2);

  const handoff = readFileSync(join(root, 'context', 'handoffs', 'general.md'), 'utf8');
  const sessions = parseCategorizedHandoffSessions(handoff, readFileSync(join(root, 'context', 'handoff-default.md'), 'utf8'));

  assert.equal(sessions.error, undefined);
  assert.equal(sessions.sessions.length, 3);
  assert.match(sessions.sessions[0].text, /third session summary/);
  assert.match(sessions.sessions[1].text, /second session summary/);
  assert.match(sessions.sessions[2].text, /first session summary/);
});

test('orbit_handoff parser does not treat handoff-default headings as sessions', () => {
  const { handoffDefault } = makeAppConfig();
  const handoff = [
    handoffDefault,
    '',
    '# Orbit Handoff - general',
    '',
    '## Session Summary - 2026-05-24T20:10:00.000Z',
    '',
    '    current',
  ].join('\n');

  HANDOFF_SESSION_DELIMITER_REGEX.lastIndex = 0;
  const delimiters = [...handoff.matchAll(HANDOFF_SESSION_DELIMITER_REGEX)];
  assert.equal(delimiters.length, 1);

  const parsed = parseCategorizedHandoffSessions(handoff, handoffDefault);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.sessions.length, 1);
});

test('orbit_handoff initial creation has no previous sessions and repeat write is idempotent', () => {
  const { root, config } = makeAppConfig();

  const first = updateCategorizedHandoff('orbit', 'general', 'same summary', config);
  assert.equal(first.error, undefined);
  assert.equal(first.preservedSummaries, 0);

  const firstContent = readFileSync(join(root, 'context', 'handoffs', 'general.md'), 'utf8');
  const second = updateCategorizedHandoff('orbit', 'general', 'same summary', config);
  assert.equal(second.error, undefined);

  const secondContent = readFileSync(join(root, 'context', 'handoffs', 'general.md'), 'utf8');
  assert.equal(secondContent, firstContent);
});

test('orbit_handoff fails malformed existing files with no session delimiter', () => {
  const { root, config, handoffDefault } = makeAppConfig();
  mkdirSync(join(root, 'context', 'handoffs'), { recursive: true });
  writeFileSync(
    join(root, 'context', 'handoffs', 'general.md'),
    `${handoffDefault}\n\n# Orbit Handoff - general\n\nNo sessions here.`,
    'utf8',
  );

  const result = updateCategorizedHandoff('orbit', 'general', 'new summary', config);
  assert.equal(result.error, "Orbit could not safely identify where this handoff's session history begins. Nothing was changed or removed.");
});

test('orbit_handoff fails when handoff-default cannot be read', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-handoff-missing-default-'));
  const config = {
    projects: {
      orbit: {
        path: root,
        context_dir: 'context',
        completion_log: 'COMPLETION_LOG.md',
        display_name: 'Orbit',
        handoffDefaultMode: 'override',
      },
    },
  };

  writeFileSync(join(root, 'COMPLETION_LOG.md'), '', 'utf8');

  const result = updateCategorizedHandoff('orbit', 'general', 'new summary', config);
  assert.match(result.error, /Could not read handoff-default\.md/);
});
