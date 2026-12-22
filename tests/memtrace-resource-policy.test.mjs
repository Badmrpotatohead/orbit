import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MEMTRACE_MACOS_TASKPOLICY,
  buildMemtraceResourceManagedLaunch,
  isMemtraceResourcePolicyEnabled,
} from '../src/memtrace-resource-policy.js';

test('Memtrace resource policy follows the Orbit CPU governor environment flag', () => {
  assert.equal(isMemtraceResourcePolicyEnabled({ MEMTRACE_CPU_GOVERNOR: 'on' }), true);
  assert.equal(isMemtraceResourcePolicyEnabled({ MEMTRACE_CPU_GOVERNOR: 'off' }), false);
  assert.equal(isMemtraceResourcePolicyEnabled({}), false);
});

test('macOS launches governed Memtrace work under inherited background CPU and I/O policy', () => {
  const launch = buildMemtraceResourceManagedLaunch('/opt/memtrace', ['start', '--workspace', 'orbit-projects'], {
    platform: 'darwin',
    env: { MEMTRACE_CPU_GOVERNOR: 'on' },
  });
  assert.deepEqual(launch, {
    command: MEMTRACE_MACOS_TASKPOLICY,
    args: ['-b', '-c', 'background', '-d', 'throttle', '/opt/memtrace', 'start', '--workspace', 'orbit-projects'],
    resourceManaged: true,
  });
});

test('disabled and non-macOS launches preserve the original command', () => {
  for (const options of [
    { platform: 'darwin', env: {} },
    { platform: 'win32', env: { MEMTRACE_CPU_GOVERNOR: 'on' } },
    { platform: 'linux', env: { MEMTRACE_CPU_GOVERNOR: 'on' } },
  ]) {
    assert.deepEqual(buildMemtraceResourceManagedLaunch('memtrace', ['mcp'], options), {
      command: 'memtrace',
      args: ['mcp'],
      resourceManaged: false,
    });
  }
});
