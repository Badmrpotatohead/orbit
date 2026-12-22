import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = new URL('..', import.meta.url);

function run(source, env = {}) {
  return spawnSync(process.execPath, ['-e', source], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('Sweep maps reject non-loopback and non-HTTP capture URLs', () => {
  for (const [file, variable] of [
    ['./.sweep/surfaces.cjs', 'ORBIT_BASE_URL'],
    ['./.sweep/security.surfaces.cjs', 'ORBIT_SECURITY_SWEEP_URL'],
  ]) {
    for (const candidate of ['https://example.com/', 'file:///tmp/orbit.html', 'http://user@127.0.0.1:4853/']) {
      const result = run(`require(${JSON.stringify(file)})`, { [variable]: candidate });
      assert.notEqual(result.status, 0, `${file} accepted ${candidate}`);
      assert.match(result.stderr, /isolated loopback HTTP\(S\) URL/);
    }
  }
});

test('Security Sweep accepts only an explicit isolated loopback harness URL', () => {
  for (const candidate of ['http://127.0.0.1:62117/', 'https://localhost:62117/', 'http://[::1]:62117/']) {
    const output = execFileSync(process.execPath, ['-e', [
      "const { TARGET } = require('./.sweep/security.surfaces.cjs');",
      "process.stdout.write(new URL(TARGET.baseURL).hostname);",
    ].join('')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_SECURITY_SWEEP_URL: candidate },
    });
    assert.ok(output);
  }
});

test('general Sweep never reads the operator mobile token as an auth fallback', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-sweep-auth-'));
  try {
    mkdirSync(join(home, '.orbit'));
    writeFileSync(join(home, '.orbit', 'config.json'), JSON.stringify({ mobileTokenPlaintext: 'fixture-mobile-token' }));
    const output = execFileSync(process.execPath, ['-e', [
      "const { SURFACES } = require('./.sweep/surfaces.cjs');",
      "const scripts = SURFACES[0].webDriver.initScripts;",
      "process.stdout.write(JSON.stringify({ count: scripts.length, hasTokenArg: scripts.some((entry) => entry.arg?.token) }));",
    ].join('')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, ORBIT_BASE_URL: 'http://127.0.0.1:4853/', ORBIT_DASHBOARD_TOKEN: '' },
    });
    assert.deepEqual(JSON.parse(output), { count: 1, hasTokenArg: false });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('explicit dashboard token is written only on the validated capture origin', () => {
  const output = execFileSync(process.execPath, ['-e', [
    "const { SURFACES } = require('./.sweep/surfaces.cjs');",
    "const script = SURFACES[0].webDriver.initScripts.find((entry) => entry.arg?.token);",
    "let writes = 0; global.localStorage = { setItem() { writes += 1; } };",
    "global.window = { location: { origin: 'http://127.0.0.1:9999' } }; script.content(script.arg);",
    "window.location.origin = script.arg.origin; script.content(script.arg);",
    "process.stdout.write(JSON.stringify({ writes, origin: script.arg.origin }));",
  ].join('')], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_BASE_URL: 'http://127.0.0.1:4853/', ORBIT_DASHBOARD_TOKEN: 'fixture-explicit-token' },
  });
  assert.deepEqual(JSON.parse(output), { writes: 1, origin: 'http://127.0.0.1:4853' });
});
