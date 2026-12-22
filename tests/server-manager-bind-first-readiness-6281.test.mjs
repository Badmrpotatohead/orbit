import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { isServerStartupHealth } from '../src/server-manager.js';

test('bind-first health never means dashboard-ready', () => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    assert.equal(isServerStartupHealth({
      ok: true,
      status: 'starting',
      phase: attempt < 25 ? 'queue-init' : 'create-app',
      listening: true,
      ready: false,
    }), true);
  }

  assert.equal(isServerStartupHealth({ ok: true, status: 'starting' }), true);
  assert.equal(isServerStartupHealth({ ok: true, status: 'ok', ready: false }), true);
  assert.equal(isServerStartupHealth({ ok: true, status: 'ok' }), false);
  assert.equal(isServerStartupHealth({ ok: true, status: 'degraded' }), false);
});

test('adoption and polling preserve starting state until the app is ready', () => {
  const source = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
  const pollStart = source.indexOf('async function doPoll()');
  const pollEnd = source.indexOf('\nfunction writePidFile(', pollStart);
  const adoptStart = source.indexOf('export async function adoptIfRunning()');
  const adoptEnd = source.length;
  assert.ok(pollStart > 0 && pollEnd > pollStart);
  assert.ok(adoptStart > 0 && adoptEnd > adoptStart);

  const poll = source.slice(pollStart, pollEnd);
  const adopt = source.slice(adoptStart, adoptEnd);
  assert.match(poll, /if \(isServerStartupHealth\(health\)\) \{[\s\S]*?if \(_state !== 'starting'\) setState\('starting'\);[\s\S]*?return;/);
  assert.ok(
    poll.indexOf('if (isServerStartupHealth(health))') < poll.indexOf('setState(nextOnlineState)'),
    'polling must reject bind-first health before publishing online',
  );
  assert.match(adopt, /if \(isServerStartupHealth\(data\)\) \{[\s\S]*?setState\('starting'\);[\s\S]*?startPolling\(\);[\s\S]*?return true;/);
  assert.ok(
    adopt.indexOf('if (isServerStartupHealth(data))') < adopt.indexOf('setState(adoptedState)'),
    'adoption must reject bind-first health before publishing online',
  );
});
