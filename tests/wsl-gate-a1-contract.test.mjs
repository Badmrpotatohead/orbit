import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  chooseEndpoint,
  negotiateProtocol,
  parseReadinessLine,
  verifyCleanupIdentity,
} from '../scripts/wsl-gate-a1/run-gate-a1.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const servicePath = join(root, 'scripts', 'wsl-gate-a1', 'wsl-test-service.py');
const orchestratorPath = join(root, 'scripts', 'wsl-gate-a1', 'run-gate-a1.mjs');
const clientPath = join(root, 'scripts', 'wsl-gate-a1', 'client.mjs');

test('Windows identity lookup imports and calls production getSivantsNodeId', () => {
  const source = readFileSync(orchestratorPath, 'utf8');
  assert.match(source, /import\s+\{\s*getSivantsNodeId\s*\}\s+from\s+['"]\.\.\/\.\.\/src\/multi-node\.js['"]/);
  assert.match(source, /const windowsNodeId = getSivantsNodeId\(\)/);
  assert.doesNotMatch(source, /windowsNodeId\s*=\s*randomUUID\(/);
});

test('Python identity implementation reloads, converges concurrently, and quarantines corruption', () => {
  const output = execFileSync('python', [servicePath, '--self-test-json'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  const result = JSON.parse(output);
  assert.equal(result.stableReload, true);
  assert.equal(result.concurrentSingleIdentity, true);
  assert.equal(result.corruptQuarantined, true);
  assert.equal(result.cloneRetainsIdentity, true);
});

test('credential comparison, protocol negotiation, and fixed resource bounds fail closed', () => {
  const result = JSON.parse(execFileSync('python', [servicePath, '--self-test-json'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  }));
  assert.equal(result.credentialCompareRejects, true);
  assert.deepEqual(result.protocol, {
    majorMismatch: null,
    matching: '1.1',
    minorMismatch: null,
    overlap: '1.3',
  });
  assert.deepEqual(result.bounds, {
    log: 1024 * 1024,
    operations: 4,
    request: 16 * 1024,
    response: 64 * 1024,
  });
  assert.equal(negotiateProtocol({ min: '1.1', max: '1.1' }), '1.1');
  assert.equal(negotiateProtocol({ min: '1.2', max: '1.4' }), '1.3');
  assert.equal(negotiateProtocol({ min: '2.0', max: '2.2' }), null);
  assert.equal(negotiateProtocol({ min: '1.8', max: '1.9' }), null);
});

test('port-0 readiness parsing and endpoint rediscovery treat endpoints as mutable', () => {
  const first = parseReadinessLine(JSON.stringify({
    type: 'ready',
    port: 41001,
    nodeId: 'wsl-node',
    serviceBootId: 'boot-a',
    pid: 101,
    processStartIdentity: '101:11',
    runId: 'run-a',
  }));
  const second = parseReadinessLine(JSON.stringify({
    ...first,
    port: 41002,
    serviceBootId: 'boot-b',
    pid: 102,
    processStartIdentity: '102:12',
  }));
  assert.equal(first.nodeId, second.nodeId);
  assert.notEqual(first.serviceBootId, second.serviceBootId);
  assert.notEqual(chooseEndpoint(first), chooseEndpoint(second));
  assert.equal(chooseEndpoint(second, '172.20.1.4'), 'http://172.20.1.4:41002');
  assert.throws(() => parseReadinessLine('{"type":"ready","port":0}'), /invalid readiness/);
});

test('fallback cleanup requires PID, process-start, run, and boot identities to match', () => {
  const recorded = {
    runId: 'run-a',
    serviceBootId: 'boot-a',
    pid: 4401,
    processStartIdentity: '4401:991',
  };
  assert.deepEqual(verifyCleanupIdentity(recorded, { ...recorded }), {
    safe: true,
    reason: 'exact_harness_identity_match',
  });
  for (const [key, value] of [
    ['runId', 'run-b'],
    ['serviceBootId', 'boot-b'],
    ['pid', 4402],
    ['processStartIdentity', '4401:992'],
  ]) {
    assert.equal(verifyCleanupIdentity(recorded, { ...recorded, [key]: value }).safe, false);
  }
  assert.equal(verifyCleanupIdentity(recorded, null).safe, false);
});

test('disposable-client exit and explicit cancellation are separate executable paths', () => {
  const service = readFileSync(servicePath, 'utf8');
  const client = readFileSync(clientPath, 'utf8');
  const orchestrator = readFileSync(orchestratorPath, 'utf8');
  assert.match(service, /"operation_cancelled"/);
  assert.match(service, /"explicit_cancel"/);
  assert.match(orchestrator, /watcher\.child\.kill\(\)/);
  assert.match(orchestrator, /'operation-query'/);
  assert.match(orchestrator, /'operation-cancel'/);
  const watchBranch = client.slice(client.indexOf("bootstrap.mode === 'watch'"), client.indexOf("const result = await request"));
  assert.doesNotMatch(watchBranch, /operation-cancel/);
});

test('cleanup is idempotent and scoped to the recorded run while retaining identity', () => {
  const source = readFileSync(orchestratorPath, 'utf8');
  assert.match(source, /if run_dir\.exists\(\):/);
  assert.match(source, /meta\.get\("runId"\)!=run_id/);
  assert.match(source, /shutil\.rmtree\(run_dir\)/);
  assert.match(source, /identityRetained/);
  assert.doesNotMatch(source, /rmtree\(root\)/);
});

test('executable harness paths contain no forbidden distro lifecycle, bridge, or relay path', () => {
  const executableSources = [servicePath, orchestratorPath, clientPath]
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');
  const lifecycleFlags = ['termi' + 'nate', 'shut' + 'down', 'unreg' + 'ister', 'imp' + 'ort', 'inst' + 'all'];
  for (const flag of lifecycleFlags) {
    assert.doesNotMatch(executableSources, new RegExp(`wsl(?:\\.exe)?[^\\n]{0,80}--${flag}`, 'i'));
  }
  assert.doesNotMatch(executableSources, /\\\\{2}wsl(?:\$|\.localhost)/i);
  assert.doesNotMatch(executableSources, /\/mnt\/c(?:\/|['"])/i);
  assert.doesNotMatch(executableSources, /cloudflared|relay-client|wss:\/\/|orbit_relay/i);
  assert.doesNotMatch(executableSources, /\bnohup\b|shell:\s*true/i);
});
