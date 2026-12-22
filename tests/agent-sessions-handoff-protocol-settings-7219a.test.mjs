import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolate ~/.orbit before anything imports paths.js — orbitDir is computed once at
// module load from ORBIT_CONFIG_DIR, so this must be set before the first import below.
const scratch = mkdtempSync(join(tmpdir(), 'agent-sessions-handoff-protocol-7219a-'));
process.env.ORBIT_CONFIG_DIR = scratch;

const {
  loadAgentSessionsSettings,
  saveAgentSessionsSettings,
  resetHandoffProtocolToDefault,
  resolveHandoffProtocolForProject,
  buildHandoffWriteMessage,
  DEFAULT_HANDOFF_THRESHOLD_PCT,
} = await import('../src/agent-sessions/handoff-protocol-settings.js');
const { resolveCanonicalHandoffDefaultPath } = await import('../src/handoff.js');

test.after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test('handoffProtocol seeds from Orbit default on first read, threshold defaults to 80', () => {
  const settings = loadAgentSessionsSettings();
  const canonical = readFileSync(resolveCanonicalHandoffDefaultPath(), 'utf8').trim();
  assert.equal(settings.handoffProtocol, canonical);
  assert.equal(settings.handoffThresholdPct, DEFAULT_HANDOFF_THRESHOLD_PCT);
});

test('saving an edited protocol persists and round-trips; an out-of-range threshold does not overwrite the saved one', () => {
  const saved = saveAgentSessionsSettings({ handoffProtocol: 'Custom protocol text', handoffThresholdPct: 65 });
  assert.equal(saved.handoffProtocol, 'Custom protocol text');
  assert.equal(saved.handoffThresholdPct, 65);

  const reloaded = loadAgentSessionsSettings();
  assert.equal(reloaded.handoffProtocol, 'Custom protocol text');
  assert.equal(reloaded.handoffThresholdPct, 65);

  const invalid = saveAgentSessionsSettings({ handoffThresholdPct: 150 });
  assert.equal(invalid.handoffThresholdPct, 65);
});

test('reset to Orbit default restores only the protocol text, not the threshold', () => {
  saveAgentSessionsSettings({ handoffProtocol: 'Something else entirely', handoffThresholdPct: 42 });
  const reset = resetHandoffProtocolToDefault();
  const canonical = readFileSync(resolveCanonicalHandoffDefaultPath(), 'utf8').trim();
  assert.equal(reset.handoffProtocol, canonical);
  assert.equal(reset.handoffThresholdPct, 42);
});

test('a project override (context/handoff-default.md) wins over the per-user setting', () => {
  saveAgentSessionsSettings({ handoffProtocol: 'user setting text' });
  const projectDir = mkdtempSync(join(tmpdir(), 'agent-sessions-handoff-project-7219a-'));
  try {
    mkdirSync(join(projectDir, 'context'), { recursive: true });
    writeFileSync(join(projectDir, 'context', 'handoff-default.md'), 'Project-specific handoff rules.', 'utf8');
    const project = { path: projectDir, context_dir: 'context', handoffDefaultMode: 'override' };
    const resolved = resolveHandoffProtocolForProject(project);
    assert.equal(resolved.source, 'project-override');
    assert.equal(resolved.protocol, 'Project-specific handoff rules.');
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('no project override falls back to the per-user setting', () => {
  saveAgentSessionsSettings({ handoffProtocol: 'plain user setting' });
  const resolved = resolveHandoffProtocolForProject({ path: '/nonexistent', handoffDefaultMode: 'inherit' });
  assert.equal(resolved.source, 'user-setting');
  assert.equal(resolved.protocol, 'plain user setting');
});

test('buildHandoffWriteMessage wraps the protocol with an explicit reply-only, session-summary-only instruction', () => {
  const message = buildHandoffWriteMessage('SOME PROTOCOL TEXT');
  assert.match(message, /SOME PROTOCOL TEXT/);
  assert.match(message, /session summary only/i);
  assert.match(message, /do not call any tool/i);
});
