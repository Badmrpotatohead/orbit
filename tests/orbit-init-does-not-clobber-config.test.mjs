// `orbit init` crashed on EVERY fresh install, and the crash dialog on
// 2026-07-22 00:30 was the proof: "Config write aborted — would lose 19 of 24
// top-level keys" thrown out of saveConfig, uncaught, followed by exit(1).
//
// The mechanism is deterministic, not a race: initQueue() materialises a
// complete 24-key default config as a side effect, and init then wrote its own
// 3-key literal over the top. saveConfig's data-loss guard correctly refused —
// by throwing, which took the process down and left init unable to finish (the
// starter global context file was never written either).
//
// These tests drive the real CLI under electron-as-node, because better-sqlite3
// is compiled against Electron's ABI and initQueue() — the whole point of the
// bug — cannot open the database under plain node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

const REPO_ROOT = process.cwd();
const ELECTRON = join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const CLI = join(REPO_ROOT, 'src', 'index.js');

function runInit(configDir) {
  return spawnSync(ELECTRON, [CLI, 'init'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: configDir },
    encoding: 'utf8',
    timeout: 120_000,
  });
}

const canRun = existsSync(ELECTRON);

test('a fresh `orbit init` succeeds and keeps the full default config', { skip: canRun ? false : 'electron binary not present' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-init-'));

  const result = runInit(dir);

  assert.equal(result.status, 0, `init should exit 0, got ${result.status}\n${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /Config write aborted/, 'init must not trip saveConfig data-loss guard');

  const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.ok(
    Object.keys(config).length > 10,
    `init must not reduce the config to a 3-key stub, got ${Object.keys(config).length} keys`,
  );
  assert.ok(config.projects !== undefined, 'projects key must survive');

  // init used to die before this line, so a "successful" install had no starter
  // global context file.
  await access(join(dir, 'global', 'claude.md'));
});

test('re-running `orbit init` is idempotent and never rewrites the config', { skip: canRun ? false : 'electron binary not present' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-init-again-'));

  assert.equal(runInit(dir).status, 0);
  const first = await readFile(join(dir, 'config.json'), 'utf8');

  const second = runInit(dir);
  assert.equal(second.status, 0, 'a second init must exit cleanly, not crash');
  assert.match(second.stdout, /already initialized/);

  assert.equal(await readFile(join(dir, 'config.json'), 'utf8'), first, 'config must be byte-identical after a second init');
});
