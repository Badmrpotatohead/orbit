import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentPermissionConfigFor } from '../src/agent-sessions/agent-permission-config.js';
import { resolveConfigIsolation } from '../src/agent-config-isolation.js';

function fixtureRoot() {
  return mkdtempSync(join(tmpdir(), 'orbit-agent-permission-rules-'));
}

// #7059: whether this editor is available depends on whether the SESSION is isolated,
// because the file it writes only exists in the isolated configuration directory. These
// fixtures therefore pin the isolation branch explicitly instead of reading the real home
// and measuring whichever agents the test machine happens to be signed into.
const ISOLATED = Object.freeze({ ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' });
const SHARED = Object.freeze({});

test('shared Claude permissions are displayed from the terminal config and every write is refused', () => {
  const orbitDir = fixtureRoot();
  const homeDir = claudeSignedInHome();
  const settings = join(homeDir, '.claude', 'settings.json');
  const original = '{"model":"operator-default","permissions":{"allow":["Read"]}}\n';
  writeFileSync(settings, original);
  const adapter = agentPermissionConfigFor('claude', { orbitDir, homeDir, env: SHARED });
  assert.equal(adapter.filePath, settings);
  assert.equal(adapter.read().text, '{"allow":["Read"]}');
  assert.equal(adapter.availability.editable, false);
  assert.equal(adapter.write('{"allow":["Write"]}').status, 409);
  assert.equal(adapter.stopPreallowingOrbitReads().status, 409);
  assert.equal(adapter.removeAlwaysAllowRule('mcp__orbit__orbit_queue_prompt').status, 409);
  assert.equal(readFileSync(settings, 'utf8'), original);
});

// A synthetic default Claude credential. Production launches share this store;
// tests that exercise the isolated editor explicitly opt into the debug override.
function claudeSignedInHome() {
  const home = mkdtempSync(join(tmpdir(), 'orbit-agent-permission-home-'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-not-a-real-token', expiresAt: Date.now() + 8 * 60 * 60 * 1000 } }),
    'utf8',
  );
  return home;
}

function emptyHome() {
  return mkdtempSync(join(tmpdir(), 'orbit-agent-permission-home-'));
}

test('Claude exposes only permissions and preserves its unrelated configuration bytes', () => {
  const orbitDir = fixtureRoot();
  const adapter = agentPermissionConfigFor('claude-code', { orbitDir, homeDir: claudeSignedInHome(), env: ISOLATED });
  const path = join(adapter.configHome(orbitDir), adapter.file);
  mkdirSync(adapter.configHome(orbitDir), { recursive: true });
  const original = '{\n  "tui": { "theme": "dark" },\n  "theme": "dark",\n  "agentPushNotifEnabled": true,\n  "permissions": { "allow": ["Read"] }\n}\n';
  writeFileSync(path, original);

  assert.equal(adapter.availability.editable, true);
  assert.equal(adapter.read().text, '{ "allow": ["Read"] }');
  const saved = adapter.write('{ "ask": ["Write"] }');
  assert.equal(saved.ok, true, saved.reason);
  const next = readFileSync(path, 'utf8');
  assert.match(next, /"tui": \{ "theme": "dark" \}/);
  assert.match(next, /"theme": "dark"/);
  assert.match(next, /"agentPushNotifEnabled": true/);
  assert.match(next, /"permissions": \{ "ask": \["Write"\] \}/);
});

test('TOML adapters preserve unrelated bytes and identify approval_policy = never', () => {
  for (const runnerId of ['codex']) {
    const orbitDir = fixtureRoot();
    const adapter = agentPermissionConfigFor(runnerId, { orbitDir, homeDir: emptyHome(), env: ISOLATED });
    const path = join(adapter.configHome(orbitDir), adapter.file);
    mkdirSync(adapter.configHome(orbitDir), { recursive: true });
    const original = '# keep this comment\nmodel = "gpt-5"\napproval_policy = "never"\nsandbox_mode = "workspace-write"\n[profiles.safe]\nmodel = "gpt-5-mini"\n';
    writeFileSync(path, original);
    assert.equal(adapter.read().silencesAsk, 'approval_policy = "never"');
    const refused = adapter.write('approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n');
    assert.equal(refused.ok, false, `${runnerId} must not write a changed ask-silencing value`);
    assert.match(readFileSync(path, 'utf8'), /\[profiles\.safe\]\nmodel = "gpt-5-mini"/);
  }
});

test('invalid surrounding files are refused without mutation', () => {
  const orbitDir = fixtureRoot();
  const adapter = agentPermissionConfigFor('codex', { orbitDir, homeDir: emptyHome(), env: ISOLATED });
  const path = join(adapter.configHome(orbitDir), adapter.file);
  mkdirSync(adapter.configHome(orbitDir), { recursive: true });
  const invalid = '[broken\nvalue = 1\n';
  writeFileSync(path, invalid);
  const saved = adapter.write('approval_policy = "on-request"\n');
  assert.equal(saved.ok, false);
  assert.equal(readFileSync(path, 'utf8'), invalid);
});

test('OpenCode detects all-allow, and is refused because its Session is not isolated', () => {
  // REWRITTEN 2026-09-03 (#7059 review). This asserted `editable: false` with the reason
  // "isolated configuration has not been verified yet", then briefly `true` after proposal
  // P2 flipped that field. Both readings were the wrong question. See the gate fixtures
  // below: what matters is whether the SESSION will read the file this editor writes.
  const orbitDir = fixtureRoot();
  const adapter = agentPermissionConfigFor('opencode', { orbitDir, homeDir: emptyHome(), env: SHARED });
  const path = join(adapter.configHome(orbitDir), adapter.file);
  mkdirSync(join(adapter.configHome(orbitDir), 'opencode'), { recursive: true });
  writeFileSync(path, '{"permission":{"*":"allow"}}\n');
  // Reading is still honest and still useful - Orbit can show what the rules say.
  assert.equal(adapter.read().silencesAsk, 'permission = all allow');
  assert.equal(adapter.availability.editable, false);
  assert.match(adapter.availability.reason, /your own home directory/i);
  assert.equal(adapter.write('{"*":"ask"}').status, 409);
});

// ── The editor may only offer to write a file the Session will actually read ──
//
// FOUND IN REVIEW OF #7059. This editor writes into Orbit's isolated configuration
// directory, but since #7059 a Session is only isolated for some runners. For the rest the
// agent reads the operator's own home, so an edit here changed a file nothing would ever
// open - it looked like it worked and did nothing. Measured before the fix: the Codex
// editor targeted .orbit/agent-sessions-config/codex/config.toml while a Codex Session
// read %USERPROFILE%\.codex.

test('a runner whose Session is NOT isolated cannot be edited, and says why', () => {
  for (const runnerId of ['codex', 'opencode']) {
    const adapter = agentPermissionConfigFor(runnerId, { orbitDir: fixtureRoot(), homeDir: emptyHome(), env: SHARED });
    assert.equal(adapter.availability.editable, false, `${runnerId} writes a file its Session would never read`);
    // The reason has to point the user somewhere real, not just refuse.
    assert.match(adapter.availability.reason, /your own home directory/i);
    assert.match(adapter.availability.reason, /can be edited there/i);
    assert.equal(adapter.write('approval_policy = "on-request"\n').status, 409);
  }
});

test('a runner whose Session IS isolated stays editable', () => {
  // Claude under the explicit debug override…
  const claude = agentPermissionConfigFor('claude-code', { orbitDir: fixtureRoot(), homeDir: claudeSignedInHome(), env: ISOLATED });
  assert.equal(claude.availability.editable, true);
  assert.equal(claude.availability.reason, null);

  // …and any runner under the debug override, which is the other way a Session is isolated.
  const codex = agentPermissionConfigFor('codex', { orbitDir: fixtureRoot(), homeDir: emptyHome(), env: ISOLATED });
  assert.equal(codex.availability.editable, true);
});

test('the editability gate reads the SAME decision the launch environment uses', () => {
  // One answer to one question. If these two ever disagree, the editor is again offering to
  // write a file the Session will not read, which is the defect this fixture exists for.
  const home = claudeSignedInHome();
  for (const runnerId of ['claude', 'codex', 'grok', 'opencode', 'antigravity']) {
    const isolated = resolveConfigIsolation({ runnerId, homeDir: home, env: SHARED }).isolate;
    const adapter = agentPermissionConfigFor(runnerId, { orbitDir: fixtureRoot(), homeDir: home, env: SHARED });
    if (!adapter) continue;
    if (!isolated) {
      assert.equal(adapter.availability.editable, false, `${runnerId} is shared, so it must not be editable`);
    }
  }
});

test('unmeasured runner shapes stay non-editable with a reason', () => {
  for (const runnerId of ['grok', 'antigravity']) {
    const adapter = agentPermissionConfigFor(runnerId, { orbitDir: fixtureRoot() });
    assert.equal(adapter.availability.editable, false);
    assert.ok(adapter.availability.reason);
  }
});
