import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { inspectCanonicalProjectStates } from '../src/autonomy-stall-detector.js';

test('fleet autonomy inspection keeps Git concurrency bounded under 64-project stress', async () => {
  const projects = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [
    `project-${index}`,
    { path: `/fixture/project-${index}`, canonicalBranch: 'main' },
  ]));
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let yields = 0;
  const runGit = async (_command, args) => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setImmediate(resolve));
    active -= 1;
    if (args[0] === 'symbolic-ref') return { ok: true, status: 0, stdout: 'main\n', stderr: '' };
    if (args[0] === 'status') return { ok: true, status: 0, stdout: '', stderr: '' };
    if (args[0] === 'for-each-ref') return { ok: true, status: 0, stdout: '', stderr: '' };
    if (args[0] === 'show-ref') return { ok: false, status: 1, stdout: '', stderr: '' };
    throw new Error(`unexpected Git probe: ${args.join(' ')}`);
  };

  const states = await inspectCanonicalProjectStates(projects, {
    runGit,
    yieldToEventLoop: async () => { yields += 1; await new Promise(resolve => setImmediate(resolve)); },
  });

  assert.equal(states.length, 64);
  assert.equal(calls, 64 * 4);
  assert.equal(yields, 63);
  assert.ok(maxActive <= 2, `fleet scan opened ${maxActive} concurrent Git probes`);
});

test('queue polling cannot trigger fleet observation or mechanical Git repair', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const pollBody = server.slice(server.indexOf('async function poll()'), server.indexOf('function startQueueRunner()'));

  assert.doesNotMatch(pollBody, /_runMechanicalStallHealSweep/);
  assert.doesNotMatch(pollBody, /_autonomyStallDetector\?\.cycle/);
  assert.match(server, /_dashboardReadyPromise\.then\(async \(\) => \{[\s\S]*?_bootReadinessGate\.whenIdle\(\)[\s\S]*?autonomyStallDetector\.start/);
  assert.match(server, /_ioGovernor\.run\(\s*'autonomy-stall-project-scan'/);
  assert.match(server, /_runMechanicalStallOperatorAction/);
});
