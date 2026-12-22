import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createAgentPtyBroker, isBrokerSessionTreeLive } from '../src/agent-pty-broker-client.js';
import { createProcessTreeAuthority } from '../src/process-tree-authority.js';

const require = createRequire(import.meta.url);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(predicate, timeoutMs = 15_000) {
  const started = performance.now();
  while (!await predicate()) {
    assert.ok(performance.now() - started < timeoutMs, 'condition did not become true');
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
}

test('broker liveness proof requires the native payload AND an assigned holder', () => {
  const session = { payloadAlive: true, processTree: { assigned: true } };
  assert.equal(isBrokerSessionTreeLive(session), true);
  assert.equal(isBrokerSessionTreeLive({ ...session, payloadAlive: false }), false);
  assert.equal(isBrokerSessionTreeLive({ ...session, processTree: null }), false);
  assert.equal(isBrokerSessionTreeLive({ ...session, processTree: { assigned: false } }), false);
  assert.equal(isBrokerSessionTreeLive({ ...session, exitResult: { exitCode: 0 } }), false);
});

test('server facade retains broker failures as launch deferrals and owns no shutdown registry', async () => {
  const facade = createProcessTreeAuthority({ platform: 'win32', broker: {
    acquireProcessTreeJob: async () => ({ ok: false, code: 'holder-exited', detail: 'native holder died' }),
    getProcessTreeJob: () => null,
  } });
  const result = await facade.acquire({ runKey: 'run', queueRowId: 10 });
  assert.equal(result.deferral.consumesLaunchAttempt, false);
  assert.equal(result.deferral.isProvisioningTimeout, false);
  assert.equal(result.deferral.queueRowId, 10);
  assert.equal(facade.closeAll, undefined);
});

for (const mode of ['broker-force-kill', 'explicit-app-quit']) {
  test(`${mode} reaps every payload and detached descendant through broker-owned job holders`,
    { skip: process.platform !== 'win32', timeout: 90_000 }, async t => {
      mkdirSync('.orbit/tmp', { recursive: true });
      const root = resolve(mkdtempSync('.orbit/tmp/job-8049-'));
      const broker = createAgentPtyBroker({ registryRoot: root,
        controlDbPath: join(root, 'queue.db'), resolveHelperIdentity: async () => null });
      const jobs = [], proxies = [], trees = [];
      let brokerPid;
      t.after(async () => {
        if (brokerPid && alive(brokerPid)) {
          for (const job of jobs) { try { await job.close('test-cleanup'); } catch {} }
        }
        // Cleanup runs only after the death assertions, never as death evidence.
        for (const pid of trees.flat()) { try { process.kill(pid); } catch {} }
        try { broker.shutdown(); } catch {}
        if (brokerPid && alive(brokerPid)) { try { process.kill(brokerPid); } catch {} }
      });
      const treeScript = join(root, 'detached-tree.mjs');
      writeFileSync(treeScript, `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[3], String(process.pid) + '\\n');
if (Number(process.argv[2]) > 1) {
  const child = spawn(process.execPath, [process.argv[1], String(Number(process.argv[2]) - 1), process.argv[3]],
    { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
}
setInterval(() => {}, 1000);
`);
      for (const id of [1, 2]) {
        const runKey = `orbit:${id}:test-${id}`;
        const acquired = await broker.acquireProcessTreeJob({ runKey, queueRowId: id, sessionId: `test-${id}` });
        assert.equal(acquired.ok, true, JSON.stringify(acquired));
        const job = acquired.job;
        jobs.push(job);
        const proxy = await broker.spawn({ processTreeRunKey: runKey, queueRowId: id, serverSessionId: `test-${id}`,
          command: 'cmd.exe', args: ['/q', '/k'], cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          nodePtyEntry: require.resolve('node-pty'), useConpty: true });
        proxies.push(proxy);
        brokerPid = proxy._workerPid;
        if (mode === 'broker-force-kill' && id === 1) {
          const unassignedProbe = createAgentPtyBroker({ registryRoot: root, controlDbPath: join(root, 'queue.db') });
          const unassigned = await unassignedProbe.adopt({ inspectOnly: true });
          assert.equal(unassigned.sessions.length, 0, 'a live payload without job assignment is not adoptable');
          assert.match(unassigned.failures[0].reason, /payload-holder-not-assigned/);
          assert.equal(alive(proxy.pid), true, 'refusal must preserve the unassigned payload for launch unwind');
        }
        assert.equal((await job.assign(proxy.pid)).ok, true);
        const wrongPid = await job.assign(process.pid);
        assert.equal(wrongPid.ok, false, 'a different payload cannot enter this run job');
        const pidFile = join(root, `pids-${id}.txt`);
        proxy.write(`"${process.execPath}" "${treeScript}" 3 "${pidFile}"\r`);
        await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().split('\n').length === 3);
        const descendants = readFileSync(pidFile, 'utf8').trim().split('\n').map(Number);
        trees.push([proxy.pid, ...descendants]);
        const members = await job.memberPids();
        for (const pid of trees.at(-1)) assert.ok(members.includes(pid), `job must contain ${pid}`);
      }
      const probe = createAgentPtyBroker({ registryRoot: root, controlDbPath: join(root, 'queue.db') });
      const listing = await probe.adopt({ inspectOnly: true });
      assert.equal(listing.sessions.length, 2);
      assert.ok(listing.sessions.every(isBrokerSessionTreeLive));
      assert.equal(proxies[0]._workerPid, proxies[1]._workerPid);
      if (mode === 'broker-force-kill') process.kill(brokerPid, 'SIGKILL');
      else broker.shutdown();
      await until(() => [...trees.flat(), ...jobs.map(job => job.holderPid)].every(pid => !alive(pid)));
      assert.ok(trees.flat().every(pid => !alive(pid)), 'all payloads and detached descendants must exit');
      assert.ok(jobs.every(job => !alive(job.holderPid)), 'every holder must exit');
      if (mode === 'explicit-app-quit') await until(() => !alive(brokerPid));
      t.diagnostic('Disposable native broker test only; no live queued canary verdict is certified.');
    });
}
