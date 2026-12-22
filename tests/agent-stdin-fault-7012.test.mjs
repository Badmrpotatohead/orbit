import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { observeAgentStdinFault } from '../src/spawn/agent-stdin-close.js';

test('real child reader closure fences its input without an uncaught server exception', async t => {
  const child = spawn(process.execPath, ['-e', "require('fs').closeSync(0);process.stdout.write('ready');setInterval(()=>{},1000)"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let resolveFault; const fault = new Promise(resolve => { resolveFault = resolve; });
  assert.equal(observeAgentStdinFault(child, { onFault: resolveFault }), true);
  await once(child.stdout, 'data');
  child.stdin.write('finished agent no longer reads this');
  const observed = await fault;
  assert.equal(observed.code, 'EPIPE');
  assert.equal(child._orbitStdinFault.code, 'EPIPE');
  assert.equal(child.exitCode, null, 'an input-channel failure never invents process exit');
});
