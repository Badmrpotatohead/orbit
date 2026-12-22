import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import TOML from '@iarna/toml';

import { __test__, ORBIT_HEARTBEAT_HELPER_SHA256, pretrustCodexHooks } from '../src/codex-hook-pretrust.js';

const HOOKS = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'Write-Output orbit-hook-probe' }] }] } });
const MEASURED_HASH = 'sha256:94564c5f8bbc0573c68c2bc1aa417b28fcc5b16fbfe050dc0162f60ac605ca7c';
const NODE_EXECUTABLE = /^node(?:\.exe)?$/i.test(basename(process.execPath))
  ? process.execPath
  : join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe');

test('Codex 0.153.4 heartbeat pretrust covers the current approved helper content and hash', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.home, 'hooks.json'), HOOKS);
    const options = { codexHome: f.home, nodeExecutable: NODE_EXECUTABLE };
    const first = await pretrustCodexHooks(options);
    assert.equal(first.ok, true);
    assert.equal(first.entries.length, 1);
    assert.equal(first.entries[0].reason, 'orbit-heartbeat-hook');
    assert.equal(first.heartbeat.helperDigest, ORBIT_HEARTBEAT_HELPER_SHA256);
    assert.equal(first.heartbeat.nodeExecutable, NODE_EXECUTABLE);
    assert.equal(__test__.sourceDigest(first.heartbeat.helperPath), ORBIT_HEARTBEAT_HELPER_SHA256);
    assert.equal(first.heartbeat.key, `${join(f.home, 'hooks.json')}:post_tool_use:0:0`);
    const state = TOML.parse(readFileSync(join(f.home, 'config.toml'), 'utf8')).hooks.state;
    assert.equal(state[first.heartbeat.key].trusted_hash, first.heartbeat.hash);
    const second = await pretrustCodexHooks(options);
    assert.equal(second.ok, true);
    assert.equal(second.changed, false);
    assert.equal(second.entries.length, 0);
    const hooks = JSON.parse(readFileSync(join(f.home, 'hooks.json'), 'utf8')).hooks;
    assert.equal(hooks.SessionStart.length, 1);
    assert.equal(hooks.PostToolUse.length, 1);
    assert.equal(hooks.PostToolUse[0].hooks[0].command, `"${NODE_EXECUTABLE}" "${first.heartbeat.helperPath}"`);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
    await resetScanExecutorForTests();
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-codex-hook-pretrust-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const hooksPath = join(home, 'hooks.json');
  writeFileSync(hooksPath, HOOKS);
  return { root, home, hooksPath };
}

test('measured Codex 0.153.4 hook identity uses its persisted trusted_hash', () => {
  const f = fixture();
  try {
    const candidate = __test__.hookCandidates(f.hooksPath)[0];
    assert.equal(candidate.hash, MEASURED_HASH);
    assert.match(candidate.key, /:session_start:0:0$/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('heartbeat helper validation rejects content outside the pinned allowlist', () => {
  const f = fixture();
  try {
    const tampered = join(f.root, 'touch-run-heartbeat.mjs');
    writeFileSync(tampered, 'process.exit(0);\n');
    const validation = __test__.validateHeartbeatHelper(tampered);
    assert.equal(validation.ok, false);
    assert.match(validation.error, /content hash mismatch/);
    assert.match(validation.error, new RegExp(ORBIT_HEARTBEAT_HELPER_SHA256));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('heartbeat helper is advisory for every ORBIT_TOOL_HEARTBEAT value', () => {
  const helper = fileURLToPath(new URL('../scripts/touch-run-heartbeat.mjs', import.meta.url));
  for (const heartbeat of ['', 'not-an-attempt-path', join(tmpdir(), 'orbit-heartbeat-test.heartbeat')]) {
    const result = spawnSync(process.execPath, [helper], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ORBIT_TOOL_HEARTBEAT: heartbeat },
    });
    assert.equal(result.status, 0, `heartbeat hook must not fail for ${heartbeat || '<empty>'}`);
  }
});

test('pre-trust replaces the legacy PATH-resolved heartbeat instead of duplicating it', async () => {
  const f = fixture();
  try {
    const helperPath = fileURLToPath(new URL('../scripts/touch-run-heartbeat.mjs', import.meta.url));
    writeFileSync(f.hooksPath, JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: `node "${helperPath}"` }] }] } }));
    const trusted = await pretrustCodexHooks({ codexHome: f.home, nodeExecutable: NODE_EXECUTABLE });
    assert.equal(trusted.ok, true);
    assert.equal(trusted.changed, true);
    const groups = JSON.parse(readFileSync(f.hooksPath, 'utf8')).hooks.PostToolUse;
    assert.equal(groups.length, 1);
    assert.equal(groups[0].hooks[0].command, `"${NODE_EXECUTABLE}" "${helperPath}"`);
    const state = TOML.parse(readFileSync(join(f.home, 'config.toml'), 'utf8')).hooks.state;
    assert.equal(state[trusted.heartbeat.key].trusted_hash, trusted.heartbeat.hash);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
    await resetScanExecutorForTests();
  }
});

test('pre-trust refreshes only the approved heartbeat key and leaves unknown hooks untrusted', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.home, 'config.toml'), `[hooks.state.'other-path:session_start:0:0']\ntrusted_hash = "stale"\n`);
    // pretrustCodexHooks now hops through the scan-executor worker seam when
    // called from the main thread (#7327), so it always returns a promise
    // here even though the underlying implementation stays synchronous.
    const trusted = await pretrustCodexHooks({ codexHome: f.home, nodeExecutable: NODE_EXECUTABLE });
    assert.equal(trusted.ok, true);
    assert.equal(trusted.entries.length, 1);
    assert.equal(trusted.entries[0].reason, 'orbit-heartbeat-hook');
    const state = TOML.parse(readFileSync(join(f.home, 'config.toml'), 'utf8')).hooks.state;
    assert.equal(state[trusted.entries[0].key].trusted_hash, trusted.entries[0].hash);
    assert.equal(state['other-path:session_start:0:0'].trusted_hash, 'stale');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
    await resetScanExecutorForTests();
  }
});

test('pre-trust migrates the absolute heartbeat to the Windows shell override once', { skip: process.platform !== 'win32' }, async () => {
  const f = fixture();
  try {
    const helperPath = fileURLToPath(new URL('../scripts/touch-run-heartbeat.mjs', import.meta.url));
    const oldHandler = { type: 'command', command: `"${NODE_EXECUTABLE}" "${helperPath}"` };
    writeFileSync(f.hooksPath, JSON.stringify({ hooks: { PostToolUse: [{ hooks: [oldHandler] }] } }));
    const first = await pretrustCodexHooks({ codexHome: f.home, nodeExecutable: NODE_EXECUTABLE });
    const groups = JSON.parse(readFileSync(f.hooksPath, 'utf8')).hooks.PostToolUse;
    assert.equal(groups.length, 1);
    assert.match(groups[0].hooks[0].commandWindows, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand /);
    assert.equal(__test__.hookCandidates(f.hooksPath)[0].hash, first.heartbeat.hash);
    const second = await pretrustCodexHooks({ codexHome: f.home, nodeExecutable: NODE_EXECUTABLE });
    assert.equal(second.changed, false);
    assert.equal(JSON.parse(readFileSync(f.hooksPath, 'utf8')).hooks.PostToolUse.length, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
    await resetScanExecutorForTests();
  }
});

test('pre-trust fails closed for a heartbeat command with an unexpected shape', async () => {
  const f = fixture();
  try {
    const helper = __test__.validateHeartbeatHelper(fileURLToPath(new URL('../scripts/touch-run-heartbeat.mjs', import.meta.url)));
    assert.equal(helper.ok, true);
    const command = `"${NODE_EXECUTABLE}" "${helper.helperPath}"`;
    writeFileSync(f.hooksPath, JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }));
    await assert.rejects(
      pretrustCodexHooks({ codexHome: f.home, nodeExecutable: NODE_EXECUTABLE }),
      /unexpected or duplicate hook shape/,
    );
    assert.equal(existsSync(join(f.home, 'config.toml')), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
    await resetScanExecutorForTests();
  }
});
