import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import {
  compareExactRegisteredProcess,
  compareProcessIdentity,
  processStartIdentityAsync,
} from '../src/antigravity-isolation.js';

function successfulProbe(output, calls) {
  return (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', output);
      child.emit('close', 0);
    });
    return child;
  };
}

test('async start identity uses injected win32, darwin, linux, and unsupported probes', async () => {
  const calls = [];
  const windows = await processStartIdentityAsync(4101, {
    platform: 'win32', inspectImpl: async (pid) => {
      calls.push(pid);
      return { ok: true, startedAt: '2026-07-21T12:00:00.000Z' };
    },
  });
  assert.equal(windows, '4101:2026-07-21T12:00:00.000Z');
  assert.equal(calls[0], 4101);

  const darwin = await processStartIdentityAsync(4102, {
    platform: 'darwin', spawnImpl: successfulProbe('Mon   Jul  21  12:00:00  2026\n', calls),
  });
  assert.equal(darwin, '4102:Mon Jul 21 12:00:00 2026');
  assert.equal(calls[1].command, 'ps');
  assert.deepEqual(calls[1].args, ['-p', '4102', '-o', 'lstart=']);

  const linux = await processStartIdentityAsync(4103, {
    platform: 'linux',
    readFileImpl: async () => Array.from({ length: 22 }, (_, index) => index === 21 ? '777' : 'x').join(' '),
  });
  assert.equal(linux, '4103:777');
  assert.equal(await processStartIdentityAsync(4104, { platform: 'freebsd' }), null);
});

test('async timeout resolves null, does not throw, and terminates its probe', async () => {
  let killed = 0;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.kill = () => { killed += 1; };
  const identity = await processStartIdentityAsync(4201, {
    platform: 'darwin', timeoutMs: 1, spawnImpl: () => child,
  });
  assert.equal(identity, null);
  assert.equal(killed, 1);
});

test('comparison only returns alive for the same PID identity and never dead', async () => {
  const identity = await processStartIdentityAsync(process.pid);
  assert.ok(identity);
  assert.deepEqual(await compareProcessIdentity(process.pid, identity), {
    verdict: 'alive', signal: 'pid-identity',
  });
  assert.deepEqual(await compareProcessIdentity(process.pid, `${process.pid}:reused`), {
    verdict: 'unknown', reason: 'probe-unavailable',
  });
  assert.deepEqual(await compareProcessIdentity(process.pid, null), {
    verdict: 'unknown', reason: 'probe-unavailable',
  });
  assert.deepEqual(await compareProcessIdentity(-1, identity), {
    verdict: 'unknown', reason: 'probe-unavailable',
  });

  const source = readFileSync(new URL('../src/process-identity-authority.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from ['"]\.\/process-identity-windows\.js['"]/,
    'the Windows inspector must be loaded lazily only on Windows');
  assert.doesNotMatch(compareProcessIdentity.toString(), /verdict:\s*['\"]dead['\"]/);
});

test('exact registered-process comparison distinguishes definitive end from unavailable proof', async () => {
  const absent = new Error('missing');
  absent.code = 'ESRCH';
  assert.deepEqual(await compareExactRegisteredProcess(4201, '4201:stored', {
    killImpl: () => { throw absent; },
  }), { verdict: 'ended', reason: 'pid-absent' });

  const denied = new Error('denied');
  denied.code = 'EPERM';
  assert.deepEqual(await compareExactRegisteredProcess(4201, '4201:stored', {
    killImpl: () => { throw denied; },
    inspectImpl: async () => ({ ok: false, reason: 'access-denied' }),
  }), { verdict: 'unknown', reason: 'probe-unavailable' });

  const calls = [];
  assert.deepEqual(await compareExactRegisteredProcess(4201, '4201:777', {
    killImpl: () => {},
    platform: 'darwin',
    spawnImpl: successfulProbe('9999\n', calls),
  }), { verdict: 'ended', reason: 'pid-identity-replaced' });
  assert.equal(calls.length, 1);
});

test('agent owner registration is durable before optional identity hydration begins', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const registrationStart = source.indexOf('async function _registerAgentCliProcess');
  const registrationEnd = source.indexOf('function _markAgentCliProcessExited', registrationStart);
  assert.ok(registrationStart > 0 && registrationEnd > registrationStart);
  const registrationSource = source.slice(registrationStart, registrationEnd);
  assert.doesNotMatch(
    registrationSource,
    /await\s+processStartIdentityAsync/,
    'durable registration must not wait for optional OS identity evidence',
  );
  const durableWrite = registrationSource.indexOf('`).run(');
  const hydration = registrationSource.indexOf('void _hydrateRegisteredAgentCliProcessIdentity');
  assert.ok(durableWrite > 0 && hydration > durableWrite);
  assert.ok(
    registrationSource.includes('registeredStartedAtMs'),
    'background hydration must retain the exact launch-start fence',
  );
});
