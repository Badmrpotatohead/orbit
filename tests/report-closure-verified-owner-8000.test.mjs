import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { prepareRunReport, attachRunReport, closeRunReports } from '../src/run-report-runtime.js';
import { publishRunReport } from '../src/run-report-file.js';
import { registerLiveProcessHandle } from '../src/process-identity-authority.js';
import { ensureProcessOwnershipSchema } from '../src/verified-process-ownership.js';
import { prepareVerifiedRunnerLaunch, inspectVerifiedRunnerProcess, commitVerifiedRunnerProcess, terminateVerifiedRunnerEntry } from '../src/verified-process-runtime.js';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { brokerControlOutcomeResult, readBrokerControlOutcome } from '../src/broker-control-ledger.js';
import { recordBrokerProcessOwner } from '../src/broker-exit-delivery.js';
const require = createRequire(import.meta.url);
const report = '<completion_report>\nSTATUS: Shipped\nSUMMARY: Closure fixture.\nFILES: src/example.js\nCOMMIT: abcdef123456789\nVERIFICATION: none declared\n</completion_report>';
test('7956 reproduction: failed generic tree kill strands a real owned PTY; verified broker owner closes it', {timeout:30000}, async t => {
  const root = fs.mkdtempSync(resolve('.orbit/tmp/report-close-8000-'));
  const db = new DatabaseSync(resolve(root, 'control.db')); ensureProcessOwnershipSchema(db);
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT,
    owner_pid INTEGER, owner_session_id TEXT, metadata TEXT);
    CREATE TABLE prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT,
    broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
  const logs=[];
  const broker=createAgentPtyBroker({controlDb:db,controlDbPath:resolve(root,'control.db'),helperRegistry:{register(){},unregister(){}},resolveHelperIdentity:async()=>null,evidencePath:resolve(root,'broker-evidence.jsonl')});
  let pty,child,observeExit; let exitResolve;
  const exited=new Promise(r=>exitResolve=r);
  t.after(async()=>{closeRunReports(); if(pty && child?.exitCode==null) await pty.kill(); broker.shutdown(); db.close(); await fs.promises.rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
  pty=await broker.spawn({nodePtyEntry:require.resolve('node-pty'),command:process.platform==='win32'?'cmd.exe':'/bin/sh',args:process.platform==='win32'?['/d','/k','echo report-close-ready']:['-c','echo report-close-ready; while :; do sleep 1; done'],cwd:process.cwd(),env:{...process.env},cols:80,rows:24,useConpty:process.platform==='win32'});
  child=new EventEmitter(); child.pid=pty.pid; child.exitCode=null; child.signalCode=null; child.killed=false; child.stdin={end(){pty.write('\x04');}};
  pty.onExit(e=>{child.exitCode=e.exitCode; child.emit('exit',e.exitCode); observeExit?.(e); exitResolve(e);});
  const identity=prepareRunReport({root,queueRowId:8000,launchAttemptId:'closure-attempt',project:'orbit',runToken:'closure-token'});
  const row={id:8000,status:'running',project:'orbit',launch_attempt_id:identity.launchAttemptId,metadata:{reportDelivery:identity}};
  registerLiveProcessHandle({pid:pty.pid,registrationToken:identity.runToken,child});
  const prepared=prepareVerifiedRunnerLaunch(db,{queueRowId:row.id,project:'orbit',runToken:identity.runToken,launchAttemptId:identity.launchAttemptId,sessionId:'closure-session',runnerType:'grok',maxDurationMs:600000,serverInstanceId:'closure-server'});
  const inspected=await inspectVerifiedRunnerProcess(prepared,{pid:pty.pid,inspectIdentity:()=>assert.fail('live handle must avoid inspector')}); assert.equal(inspected.ok,true);
  const registered=commitVerifiedRunnerProcess(db,prepared,inspected.proof,{stampProcessStartIdentity:false}); assert.equal(registered.ok,true);
  assert.equal((await pty.installTerminationGrant(registered.grant)).accepted,true);
  db.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?, ?)').run(row.id, row.project, row.status,
    identity.launchAttemptId, pty.pid, registered.grant.sessionId, '{}');
  db.prepare('INSERT INTO prompt_launch_attempts VALUES (1, ?, ?, ?, ?, ?)').run(row.id, identity.launchAttemptId,
    pty._brokerSessionId, pty._brokerGeneration, pty.pid);
  recordBrokerProcessOwner(db, { grant: registered.grant, brokerSessionId: pty._brokerSessionId,
    brokerGeneration: pty._brokerGeneration, contract: pty._brokerExitContract });
  const entry={pid:pty.pid,queueRowId:row.id,exitCode:null,_child:child,_verifiedOwnership:registered.ownership};
  const foreign=await pty.terminateVerified({...registered.grant,runToken:'foreign-token'},'SIGTERM','foreign fixture must refuse');
  assert.equal(foreign.accepted,false); assert.equal(child.exitCode,null);
  const server=fs.readFileSync('src/server.js','utf8'); const start=server.indexOf('  async function _killWindowsProcessTreeAfterGitGrace('); const end=server.indexOf('  async function killProcessTreeAndWait(',start);
  let failedResolve; const failed=new Promise(r=>failedResolve=r);
  const context=vm.createContext({Date,setTimeout,process:{platform:'win32'},isProtectedOrbitPid:()=>false,auditKill:()=>{},invalidateWindowsProcess:()=>{},getWindowsDescendants:async()=>{throw Object.assign(new Error('inspector unavailable'),{code:'INSPECTOR_REQUEST_TIMEOUT'});},execFileAsync:async()=>{throw Object.assign(new Error('injected taskkill deadline'),{code:'ETIMEDOUT'});},isProcessAlive:()=>child.exitCode==null,log:s=>{logs.push(s);if(s.includes('taskkill failed'))failedResolve();}});
  vm.runInContext(`${server.slice(start,end)}; this.kill=killProcessTree;`,context);
  attachRunReport({entry,child,row,getRow:()=>row,mergeMetadata:(_id,patch)=>Object.assign(row.metadata,patch),log:s=>logs.push(s),terminate:()=>context.kill(child.pid,child,'delivered terminal report')});
  const negative=report.replace('VERIFICATION: none declared','VERIFICATION:\n- FAIL | real fixture verification | deliberately failed');
  publishRunReport(identity.path,negative,identity); child._checkDeliveredRunReport(); await failed;
  assert.equal(child.exitCode,null); assert.equal(row.status,'running'); assert.notEqual(entry._ptyDetectorCloseRequested,true);
  assert.ok(logs.some(s=>s.includes('Killed PID'))); assert.ok(logs.some(s=>s.includes('INSPECTOR_REQUEST_TIMEOUT'))); assert.ok(logs.some(s=>s.includes('taskkill failed')));
  const before=db.prepare('SELECT termination_evidence_json FROM runner_process_ownership WHERE queue_row_id=?').get(row.id); assert.equal(before.termination_evidence_json,null);
  // Reattach the same accepted report with the production verified owner.
  // The real broker exit event, not the test, releases the handle.
  let termination,terminationCalls=0; const brokerReplies=[];
  const spawnSource=fs.readFileSync('src/spawn/spawn-claude-code.js','utf8');
  const attachStart=spawnSource.indexOf('  attachRunReport('); const attachEnd=spawnSource.indexOf('  // Interactive Codex',attachStart);
  const launchContext=vm.createContext({attachRunReport,_spawnedEntry:entry,child,row,queueGetById:()=>row,queueMergeMetadata:(_id,patch)=>Object.assign(row.metadata,patch),log:s=>logs.push(s),killProcessTree:()=>assert.fail('fresh delivered report must not use generic kill'),terminateVerifiedRunner:(owned,reason,policy)=>{terminationCalls++;return termination=terminateVerifiedRunnerEntry(db,owned,{reason,policy,killImpl:async(_pid,signal)=>{const reply=await pty.terminateVerified(owned._verifiedOwnership,signal,reason);brokerReplies.push(reply);return reply.accepted===true;},log:s=>logs.push(s)});}});
  // Use the real wrapper getter and real exit-classification inputs. Broker
  // exit happens before the authority's grace wait returns, so the latch is
  // still clear here; accepted report truth already owns classification.
  const getter=server.match(/^\s*wrapped\._ptyCompletionReportRequestedClose = .*;$/m)?.[0];
  assert.ok(getter); vm.runInNewContext(getter,{wrapped:child});
  let atExit;
  observeExit=e=>{
    const functionStart=server.indexOf('export function resolveAuthoritativeExitObservation(');
    const functionEnd=server.indexOf('\n}\n',functionStart)+3;
    const inputStart=server.indexOf('    const _parkedDetectorRequestedClose =');
    const inputEnd=server.indexOf('    exitCtx._operatorCancellationObservedAtExit =',inputStart);
    const context=vm.createContext({exitCtx:{child},_exitEntry:entry});
    vm.runInContext(`${server.slice(functionStart,functionEnd).replace('export function','function')}\n${server.slice(inputStart,inputEnd)}\nthis.observed=resolveAuthoritativeExitObservation({wrapperExitCode:${Number(e.exitCode)||0},ptyMode:true,completionEvidenceClose:_closedAfterCompletionEvidence,parkedDetectorExitCode:_parkedDetectorRequestedClose?_exitEntry._ptyDetectorExitCode:null});`,context);
    atExit={observation:context.observed,latch:entry._ptyDetectorCloseRequested};
  };
  vm.runInContext(spawnSource.slice(attachStart,attachEnd),launchContext);
  for(let repeat=0;repeat<50;repeat++) child._checkDeliveredRunReport();
  assert.notEqual(entry._ptyDetectorCloseRequested,true); await Promise.resolve();
  const result=await termination;
  assert.equal(result.ok,true); await exited; assert.notEqual(child.exitCode,null);
  // The verified owner closed it with its graceful signal: no escalation, and the
  // exact identity is gone. #7961 N measured the one timing-dependent part: under
  // load the broker can settle the SIGTERM after the client's 2s control deadline,
  // so the reply is `broker-control-deadline` (unknown), never a refusal. In that
  // case the broker's durable ledger must show the same request accepted.
  assert.equal(result.evidence.forceKilled,false); assert.equal(result.evidence.finalIdentityResult,'dead');
  assert.equal(brokerReplies.length,1);
  if(result.evidence.signalAccepted!==true){
    assert.equal(brokerReplies[0].reason,'broker-control-deadline',JSON.stringify(brokerReplies[0]));
    const durable=brokerControlOutcomeResult(readBrokerControlOutcome(db,brokerReplies[0].requestId));
    assert.equal(durable?.accepted,true,JSON.stringify(durable)); assert.equal(durable.payloadHash,brokerReplies[0].payloadHash);
  }
  assert.equal(entry._ptyDetectorCloseRequested,true); assert.equal(terminationCalls,1);
  assert.notEqual(atExit.latch,true); assert.equal(atExit.observation.layer,'terminal-completion-evidence'); assert.equal(atExit.observation.code,0);
  assert.match(entry._latchedCompletionReport.rawReport,/FAIL \| real fixture verification/);
  assert.equal(row.metadata.deliveredRunReport.text,negative);
  console.log('REPRO: injected inspector/taskkill refusal strands a real PTY; report delivery through exact live-handle broker authority closes it.');
});

function reportFixture(t, terminate) {
  const root=fs.mkdtempSync(resolve('.orbit/tmp/report-refusal-8000-'));
  t.after(()=>{closeRunReports();fs.rmSync(root,{recursive:true,force:true});});
  const identity=prepareRunReport({root,queueRowId:8000,launchAttemptId:'refusal-attempt',project:'orbit',runToken:'refusal-token'});
  const row={id:8000,status:'running',project:'orbit',launch_attempt_id:identity.launchAttemptId,metadata:{reportDelivery:identity}};
  const child=new EventEmitter(); child.stdin={end(){}};
  const entry={queueRowId:row.id,exitCode:null,_child:child}; const logs=[];
  attachRunReport({entry,child,row,getRow:()=>row,mergeMetadata:(_id,patch)=>Object.assign(row.metadata,patch),terminate,log:s=>logs.push(s)});
  const negative=report.replace('VERIFICATION: none declared','VERIFICATION:\n- FAIL | fixture negative verification | deliberately failed');
  publishRunReport(identity.path,negative,identity); child._checkDeliveredRunReport();
  return {row,entry,child,logs,negative,fire:()=>Promise.resolve()};
}

test('refused or thrown closure retains report and negative verification without a false close or settlement', async t=>{
  for (const mode of ['refused','thrown']) {
    await t.test(mode,async st=>{
      let calls=0;
      const f=reportFixture(st,async()=>{calls++; if(mode==='thrown')throw new Error('broker refused'); return {ok:false,reason:'ownership-tuple-mismatch'};});
      await f.fire(); await new Promise(setImmediate);
      for(let repeat=0;repeat<50;repeat++) f.child._checkDeliveredRunReport();
      assert.equal(calls,1); assert.notEqual(f.entry._ptyDetectorCloseRequested,true);
      assert.equal(f.row.status,'running'); assert.equal(f.entry._latchedCompletionReport.rawReport,f.negative);
      assert.match(f.row.metadata.deliveredRunReport.text,/FAIL \| fixture negative verification/);
      assert.ok(f.logs.some(s=>s.includes('delivered report retained')&&s.includes('process exit remains pending')));
    });
  }
});

test('closure awaits authority and never latches a replaced attempt',async t=>{
  let resolveTermination,calls=0;
  const pending=new Promise(r=>resolveTermination=r);
  const f=reportFixture(t,()=>{calls++;return pending;});
  await f.fire(); assert.equal(calls,1); assert.notEqual(f.entry._ptyDetectorCloseRequested,true);
  f.row.metadata.reportDelivery={...f.row.metadata.reportDelivery,launchAttemptId:'new-attempt',runToken:'new-token'};
  resolveTermination({ok:true}); await new Promise(setImmediate);
  assert.notEqual(f.entry._ptyDetectorCloseRequested,true); assert.equal(f.row.status,'running');
});

test('a retired report attempt cannot request any signal',async t=>{
  let calls=0; const f=reportFixture(t,async()=>{calls++;return {ok:true};});
  f.row.metadata.reportDelivery={...f.row.metadata.reportDelivery,runToken:'replacement-token'};
  await f.fire(); await new Promise(setImmediate); assert.equal(calls,0);
});

test('fresh and adopted delivery callbacks use the same verified termination owner',()=>{
  const server=fs.readFileSync('src/server.js','utf8'); const spawn=fs.readFileSync('src/spawn/spawn-claude-code.js','utf8');
  const injected=server.slice(server.indexOf('_spawnClaudeCodeImplementation = createSpawnClaudeCodeImpl('),server.indexOf('return _spawnClaudeCodeImplementation;'));
  assert.match(injected,/terminateVerifiedRunner: _terminateVerifiedRunner/);
  const start=spawn.indexOf('  attachRunReport('); const end=spawn.indexOf('  // Interactive Codex',start);
  assert.ok(start>0&&end>start); const attach=spawn.slice(start,end);
  assert.match(attach,/terminate: terminateVerifiedRunner/); assert.doesNotMatch(attach,/killProcessTree/);
  assert.match(server,/if \(row\) attachRunReport\([^;]*terminate: _terminateVerifiedRunner/);
});
