import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  CODEWHALE_PINNED_VERSION,
  DEEPSEEK_API_KEY_VAULT_SERVICE,
  buildCodewhaleSpawnEnv,
  defaultCodewhaleBinaryPath,
  pinnedCodewhaleDownloadUrl,
  resolveCodewhaleBinarySync,
  resolveCodewhaleHome,
} from '../src/codewhale-runner.js';
import { CODING_RUNNER_REGISTRY } from '../src/coding-runner-registry.js';
import { readFileSync } from 'node:fs';

test('registry lists CodeWhale as a CLI coding runner', () => {
  assert.ok(CODING_RUNNER_REGISTRY.some(entry => entry.id === 'codewhale' && entry.kind === 'cli'));
});

test('pinned download is the tested v0.9.7 GitHub asset, not latest', () => {
  assert.equal(CODEWHALE_PINNED_VERSION, '0.9.7');
  assert.match(pinnedCodewhaleDownloadUrl('win32'), /\/v0\.9\.7\/codewhale-windows-x64\.exe$/);
  assert.doesNotMatch(pinnedCodewhaleDownloadUrl('win32'), /\/latest\//);
});

test('resolver uses ORBIT_CODEWHALE_BIN and never PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-codewhale-bin-'));
  const bin = join(dir, 'codewhale.exe');
  writeFileSync(bin, 'stub');
  try {
    assert.equal(resolveCodewhaleBinarySync({ env: { ORBIT_CODEWHALE_BIN: bin } }), bin);
    assert.equal(resolveCodewhaleBinarySync({ env: { ORBIT_CODEWHALE_BIN: join(dir, 'missing.exe'), PATH: dir } }), null);
    assert.notEqual(resolveCodewhaleBinarySync({ env: { PATH: dir } }), bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spawn env injects the vault key into DEEPSEEK_API_KEY and isolates home', () => {
  const env = buildCodewhaleSpawnEnv({
    apiKey: 'sk-test-key',
    home: 'C:\\orbit-home',
    sourceEnv: { DSH_HOME: 'C:\\dsh', PATH: 'C:\\bin' },
  });
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-test-key');
  assert.equal(env.CODEWHALE_HOME, 'C:\\orbit-home');
  assert.equal(env.CODEWHALE_TELEMETRY, '0');
  assert.equal(env.CODEWHALE_NO_UPDATE_CHECK, '1');
  assert.equal(env.CODEWHALE_ALLOW_SHELL, '1');
  assert.notEqual(env.CODEWHALE_APPROVAL_POLICY, 'never');
  assert.equal(env.DSH_HOME, undefined);
  assert.equal(DEEPSEEK_API_KEY_VAULT_SERVICE, 'deepseek_api_key');
});

test('per-row CODEWHALE_HOME stays under the project .orbit tree', () => {
  const home = resolveCodewhaleHome({ projectRoot: 'C:\\proj', queueRowId: 10621 });
  assert.equal(home, join('C:\\proj', '.orbit', 'codewhale-home', 'q10621'));
});

test('isolated install dir is Orbit-owned, not cargo or npm global', () => {
  const dest = defaultCodewhaleBinaryPath('win32');
  assert.match(dest, /Orbit[\\/]runners[\\/]codewhale[\\/]0\.9\.7[\\/]codewhale\.exe$/i);
  assert.doesNotMatch(dest, /[\\/]\.cargo[\\/]/);
  assert.doesNotMatch(dest, /npm/i);
});

test('project CLI window labels CodeWhale instead of Claude Code', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(html, /entry\._isCodewhaleRunner = proc\.runner === 'codewhale'/);
  assert.match(html, /entry\._isCodewhaleRunner\s*\n\s*\? 'CodeWhale'/);
  assert.doesNotMatch(html, /_isAntigravityRunner \? 'Antigravity CLI' : entry\._isCodexRunner \? 'Codex CLI' : 'Claude Code'/);
});

test('spawn path skips the generic API executor for CodeWhale', () => {
  const spawnSrc = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(spawnSrc, /!\['codewhale', 'grok', 'muse', 'opencode'\]\.includes\(runner\) && Object\.prototype\.hasOwnProperty\.call\(API_EXECUTOR_PROVIDERS/);
  assert.match(spawnSrc, /buildCodewhaleTuiArgs/);
  assert.doesNotMatch(spawnSrc, /dsh --profile headless/);
});

test('spawn env preserves stricter administrator managed policy paths for preflight', () => {
  const env = buildCodewhaleSpawnEnv({
    home: 'C:\\orbit-home',
    managedConfigPath: 'C:\\orbit-generated.toml',
    requirementsPath: 'C:\\orbit-requirements.toml',
    sourceEnv: {
      CODEWHALE_MANAGED_CONFIG_PATH: 'C:\\admin-managed.toml',
      CODEWHALE_REQUIREMENTS_PATH: 'C:\\admin-requirements.toml',
    },
  });
  assert.equal(env.CODEWHALE_MANAGED_CONFIG_PATH, 'C:\\admin-managed.toml');
  assert.equal(env.CODEWHALE_REQUIREMENTS_PATH, 'C:\\admin-requirements.toml');
});
