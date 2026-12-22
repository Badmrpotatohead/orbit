// #8070 — every Node process an agent command starts must default to hidden
// Windows consoles, including detached descendants that never pass
// windowsHide (explainer-engine batch-tts.mjs opened a visible console per
// child on 2026-10-06; closing one only killed that child).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withHeadlessNodeDescendants } from '../src/agent-browser-runtime.js';

test('#8070 the preload is appended once, quoted, and leaves existing options in place', () => {
  const env = withHeadlessNodeDescendants({ NODE_OPTIONS: '--max-old-space-size=256', KEEP: '1' }, { platform: 'win32', preloadPath: 'C:\\Sivants Projects\\orbit\\src\\managed-child-process.cjs' });
  assert.equal(env.KEEP, '1');
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=256 --require="C:/Sivants Projects/orbit/src/managed-child-process.cjs"');
  const again = withHeadlessNodeDescendants(env, { platform: 'win32', preloadPath: 'C:\\Sivants Projects\\orbit\\src\\managed-child-process.cjs' });
  assert.equal(again.NODE_OPTIONS, env.NODE_OPTIONS, 'idempotent');
});

test('#8070 non-Windows environments are returned unchanged', () => {
  const env = { NODE_OPTIONS: '--trace-warnings' };
  assert.equal(withHeadlessNodeDescendants(env, { platform: 'linux' }), env);
});

test('#8070 a Node command and its detached-style grandchild both run under the hidden-window policy', {
  skip: process.platform !== 'win32' && 'Windows-only console policy',
}, () => {
  const node = spawnSync('where', ['node'], { encoding: 'utf8', windowsHide: true });
  if (node.status !== 0) return; // no system node on PATH: nothing to exercise
  const dir = mkdtempSync(join(tmpdir(), 'orbit-headless-8070-'));
  try {
    // ESM named import, as agent scripts write it; the policy must already be installed.
    // Checked by behaviour (Orbit's wrapper routes every call through
    // withOptions, which forces windowsHide), not by module identity: the test
    // runner's own preload may install another copy of the same policy file.
    const probe = join(dir, 'probe.mjs');
    writeFileSync(probe, [
      "import { spawn, spawnSync } from 'node:child_process';",
      "const managed = fn => /withOptions\\(/.test(Function.prototype.toString.call(fn));",
      "const self = managed(spawn) && managed(spawnSync);",
      "if (process.argv[2] === 'child') { process.stdout.write(String(self)); process.exit(0); }",
      // No windowsHide passed, exactly like the script that opened the windows.
      "const child = spawnSync(process.execPath, [process.argv[1], 'child'], { encoding: 'utf8' });",
      "process.stdout.write(JSON.stringify({ self, grandchild: child.stdout === 'true' }));",
    ].join('\n'));
    // Start without the test runner's own NODE_OPTIONS preload, so only what
    // the helper adds can install the policy.
    const base = { ...process.env };
    delete base.NODE_OPTIONS;
    delete base.ELECTRON_RUN_AS_NODE;
    const run = env => {
      const result = spawnSync('node', [probe], { encoding: 'utf8', env, windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    // Control: a plain agent command gets Node's native spawn, so windowsHide
    // is whatever the script passes (nothing, in the incident).
    assert.deepEqual(run(base), { self: false, grandchild: false });
    assert.deepEqual(run(withHeadlessNodeDescendants(base)), { self: true, grandchild: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
