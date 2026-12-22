import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { runScanTaskInWorker, scanExecutorDiagnostics, resetScanExecutorForTests } from '../src/scan-executor.js';
import { defineCliDiscoveryTarget, discoverCli, resetCliDiscoveryForTests } from '../src/cli-discovery.js';
import { createLaunchStageDeadlineController } from '../src/launch-stage-deadline.js';

test.after(async () => { await resetScanExecutorForTests(); });
const target = name => defineCliDiscoveryTarget(name, {label:name, providerCli:false,
  candidates: () => [process.execPath], args:['-e','process.stdout.write("fixture 1.0")']});
const occupy = () => runScanTaskInWorker('cli-probe', {
  candidates:[{command:process.execPath,args:['-e','setTimeout(()=>process.stdout.write("fixture"),200)']}],
  timeoutMs:5000,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},
});

test('#8017 concurrent discovery waits on existing capacity and resolves one executable', async () => {
  resetCliDiscoveryForTests(); target('capacity-8017');
  const jobs=Array.from({length:4}, occupy);
  assert.equal(scanExecutorDiagnostics().inFlight,4);
  const results=await Promise.all(Array.from({length:12},()=>discoverCli('capacity-8017')));
  await Promise.all(jobs);
  for(const result of results) assert.equal(result.path,process.execPath);
  assert.equal((await discoverCli('capacity-8017')).state,'available');
});

test('#8017 cancelled admission is not cached as missing CLI', async () => {
  resetCliDiscoveryForTests(); target('cancel-8017');
  const jobs=Array.from({length:4},occupy);
  const abort=new AbortController();
  const pending=discoverCli('cancel-8017',{signal:abort.signal});
  abort.abort(new Error('fixture launch cancelled'));
  const result=await pending;
  assert.equal(result.path,null); assert.match(result.reason,/cancelled/);
  await Promise.all(jobs);
  assert.equal((await discoverCli('cancel-8017')).path,process.execPath);
});

test('#8017 completed missing-executable search stays distinct from infrastructure failure', async () => {
  resetCliDiscoveryForTests();
  const root=mkdtempSync(join(tmpdir(),'missing-cli-8017-'));
  try {
    defineCliDiscoveryTarget('missing-8017',{label:'missing',providerCli:false,
      candidates:()=>[join(root,'absent.exe')],args:['--version']});
    const result=await discoverCli('missing-8017');
    assert.equal(result.path,null); assert.equal(result.reason,'no-candidate-answered');
    assert.equal(result.attempts,1);
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep)); rmSync(root,{recursive:true,force:true});
  }
});

test('#8017 discovery continuation preserves the existing stage budget and retires its deadline', async () => {
  let elapsed=0; let persisted=0; let expired=0;
  const controller=createLaunchStageDeadlineController({rowId:1,launchAttemptId:'fixture-8017',
    nowMs:()=>elapsed,persistStage:()=>{persisted++;return true;},persistTimeout:()=>{expired++;return true;}});
  await controller.enter('runner_selected');
  elapsed=4500;
  await assert.rejects(controller.run('runner_selected',async()=>{elapsed=5100;return null;},
    {continueCurrentStage:true}), /timed out/);
  assert.equal(persisted,1,'continuation must not reset the stage budget');
  assert.equal(expired,1);
  controller.complete();
  assert.equal(controller.active,false);
});

test('#8017 real Codex selection branch has one outcome owner and closes its deadline', async () => {
  const source=readFileSync(new URL('../src/spawn/spawn-claude-code.js',import.meta.url),'utf8');
  const start=source.indexOf('  } else if (isCodex) {');
  const end=source.indexOf("  } else if (runner === 'codewhale')",start);
  assert.ok(start>0&&end>start);
  const body=source.slice(start+'  } else if (isCodex) {'.length,end);
  for(const reason of ['probe-failed:fixture worker failure','no-candidate-answered','Provider checks are paused while using sandbox data.']) {
    let expiry; let terminal=0; let pending=0; let held=0;
    const controller=createLaunchStageDeadlineController({rowId:17,launchAttemptId:'branch-8017',
      setTimer:fn=>{expiry=fn;return {unref(){}};},clearTimer:()=>{},
      persistStage:()=>true,persistTimeout:()=>{throw new Error('retired deadline wrote an outcome');}});
    await controller.enter('runner_selected');
    const context={row:{id:17},sessionId:'fixture',log:()=>{},
      resolveCodexBinaryAsync:async()=>({path:null,reason}),
      _runLaunchStage:(name,fn,options)=>controller.run(name,fn,options),
      _completeLaunchStage:()=>controller.complete(),
      releasePreSpawnClaimToPending:()=>{assert.equal(controller.active,false);pending++;},
      failLaunchSetup:async()=>{assert.equal(controller.active,false);terminal++;},
      // #8579 - a missing Codex executable parks the row on the no_agent_available hold.
      holdForNoAgentAvailable:()=>{assert.equal(controller.active,false);held++;return 'held';},
      releaseLock:()=>{},_exitPreRegistration:()=>{},
    };
    await vm.runInNewContext('(async()=>{let resolvedCodexBin,useCodex;'+body+'})()',context);
    expiry();
    assert.equal(terminal,0);
    assert.equal(held,reason.startsWith('probe-failed:')?0:1);
    assert.equal(pending,reason.startsWith('probe-failed:')?1:0);
  }
});

test('#8017 common preparation exit retires the deadline for every runner', async () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const start = source.indexOf('const _exitPreRegistration =');
  const end = source.indexOf('  const _throwPreRegistration', start);
  assert.ok(start > 0 && end > start);
  for (const registered of [false, true]) {
    let expiry;
    let closed = 0;
    let diagnosed = 0;
    const controller = createLaunchStageDeadlineController({ rowId: 17, launchAttemptId: 'exit-8017',
      setTimer: fn => { expiry = fn; return { unref() {} }; }, clearTimer() {},
      persistStage: () => true, persistTimeout: () => { throw new Error('exit left a live deadline'); } });
    await controller.enter('runner_selected');
    const context = { claim: { launchStageController: controller }, row: { id: 17 },
      _verifiedOwnershipIntent: null, _closeProcessTreeJob: async () => { closed++; },
      _recordLaunchPreparationDiagnostic: () => { diagnosed++; } };
    const exit = vm.runInNewContext(source.slice(start, end) + '\n_exitPreRegistration;', context);
    assert.equal(exit('fixture-exit', 'fixture finished', 42, { registered }), 42);
    expiry();
    assert.equal(controller.active, false);
    assert.equal(closed, 1);
    assert.equal(diagnosed, 1);
  }
});
