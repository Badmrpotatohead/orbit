import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { constants as fsConstants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resetGitExecutorForTests } from '../src/git-executor.js';
import Database from 'better-sqlite3';
import { JSDOM } from 'jsdom';
import { fullAuditOptions, fullAuditReadiness, fullSkillVersion, prepareFullAudit, fullAuditPrompt, mapFullAuditRecords, ingestFullAudit, FULL_ARTIFACTS } from '../src/security/full.js';
import { createSecurityStore } from '../src/security/store.js';
import { createSecurityService } from '../src/security/service.js';
import { securityCoverageGaps } from '../src/modules/security-coverage.js';
import { renderFullAuditChoices, renderFullAuditDisclosure, renderFullAuditSummary, renderRun } from '../src/modules/security-mode.js';
import { confirmed, needsValidation, rejected, unit } from './fixtures/security-full.mjs';
const require=createRequire(import.meta.url);
const schema=require('../src/security/vendor/security-audit/report-schema.json');
const fv=require('../src/security/vendor/security-audit/validate-findings.cjs');
const cv=require('../src/security/vendor/security-audit/validate-coverage-ledger.cjs');
const sourceRef='a'.repeat(40);
const metadata={run_status:'completed',profile:'standard'};
const records=()=>[confirmed(),needsValidation(),rejected()];
const ledger=()=>[unit({status:'out_of_scope',unresolved:['Outside this bounded pass.']})];
const capable={available:true,parallelSubagents:true,enforcedInvocationBudget:true,redactedSourceOnly:true,isolatedSourceRef:true,noVaultEnvironment:true,inspectionOnly:true,cancel:true,runner:'fixture',model:'fixture',provider:'fixture'};

async function directory(t) {
  const scratch=resolve('.orbit/tmp');await mkdir(scratch,{recursive:true});
  const root=await mkdtemp(join(scratch,'security-full-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  return root;
}
function serviceFixture(t,overrides={}) {
  const db=new Database(':memory:');const store=createSecurityStore(db);
  const submitted=[];
  const service=createSecurityService({store,getProjects:()=>({demo:{name:'Demo'}}),resolveProject:()=>({project:{path:process.cwd()}}),
    scanProject:async()=>({status:'completed',findings:[],coverage:[]}),getKnownSecrets:async()=>({status:'ready',entries:[]}),
    queueFix:async input=>{submitted.push(input);return {success:true,id:1};},...overrides});
  t.after(async()=>{await service.dispose();db.close();});
  return {service,store,submitted,db};
}

test('pin and every packaged upstream file have a verified content hash',async()=>{
  const version=await fullSkillVersion();assert.match(version.commit,/^[a-f0-9]{40}$/);assert.match(version.contentHash,/^[a-f0-9]{64}$/);
  assert.match(version.source,/cloudflare\/security-audit-skill/);
});
test('budget gate reserves four reconnaissance calls, critics and a verifier before any delegation',()=>{
  for(const breadth of ['quick','standard','deep']) {
    const minimum=breadth==='quick'?6:7;
    assert.throws(()=>fullAuditOptions({breadth,budget:minimum-1,confirmed:true}),{code:'full_budget_insufficient'});
    assert.deepEqual(fullAuditOptions({breadth,budget:minimum,confirmed:true}),{breadth,budget:minimum});
  }
  for(const budget of [null,0,-1,1.5,'8',Infinity])assert.throws(()=>fullAuditOptions({budget,confirmed:true}));
  assert.throws(()=>fullAuditOptions({budget:8}),{code:'full_confirmation_required'});
});
test('unsupported sub-agents and unenforced runner policies refuse explicitly',()=>{
  assert.equal(fullAuditReadiness({available:true}).code,'full_subagents_unavailable');
  assert.equal(fullAuditReadiness({available:true,parallelSubagents:true}).code,'full_runner_policy_unavailable');
  assert.equal(fullAuditReadiness(capable).available,true);
});
test('full profile is recognized, never default or schedulable, and requires complete Vault matching',async t=>{
  const {service,store,submitted}=serviceFixture(t,{getKnownSecrets:async()=>({status:'limited',entries:[],reason:'Matching incomplete.'})});
  await assert.rejects(service.schedule({projects:['demo'],profile:'full'}),{code:'recurring_model_requires_approval'});
  await assert.rejects(service.start({projects:['demo'],profile:'full',breadth:'quick',budget:8,confirmed:true}),{code:'vault_coverage_incomplete'});
  await assert.rejects(service.start({projects:['demo'],profile:'invented'}));
  assert.equal(store.listRuns().length,0);assert.equal(submitted.length,0);
});
test('runner and budget refusal launch no agents and never invoke Deep',async t=>{
  let deep=0;
  const {service,submitted}=serviceFixture(t,{runDeepScan:async()=>{deep++;}});
  await assert.rejects(service.start({projects:['demo'],profile:'full',budget:8,confirmed:true}),{code:'full_subagents_unavailable'});
  await assert.rejects(service.start({projects:['demo'],profile:'full',budget:5,confirmed:true}),{code:'full_budget_insufficient'});
  assert.equal(submitted.length,0);assert.equal(deep,0);
});
test('second run metadata passes prior directories to all-phase budgeted inspection-only prompt',async t=>{
  const root=await directory(t);const args={root:join(root,'outputs'),target:join(root,'target'),project:'demo',sourceRef,breadth:'quick',budget:8};
  const first=await prepareFullAudit({...args,runId:'first'});
  await writeFile(join(first.directory,'findings.json'),'[]');await writeFile(join(first.directory,'coverage-ledger.json'),'[]');
  const second=await prepareFullAudit({...args,runId:'second'});
  assert.match(second.directory,/run-2$/);assert.deepEqual(second.metadata.prior_run_paths,[first.directory]);
  const saved=JSON.parse(await readFile(join(second.directory,'run-metadata.json'),'utf8'));
  assert.equal(saved.execution_policy,'inspection-only');assert.equal(saved.execution_controls.enforcedSandbox,false);
  const prompt=fullAuditPrompt({...args,directory:second.directory,metadata:saved});
  assert.match(prompt,/Strict budget: 8/);assert.ok(prompt.includes(first.directory.replaceAll('\\','\\\\')));assert.match(prompt,/Expected outcome: none/);
  assert.match(prompt,/No target-controlled code/);assert.match(prompt,/Do not access Vault/);
});
test('fixtures satisfy the pinned upstream schema and both validator entry points',()=>{
  assert.equal(schema.items.oneOf.length,3);
  assert.deepEqual(fv.validateDocument(records(),schema),[]);assert.deepEqual(cv.validateDocument(ledger()),[]);
});
test('mapping separates severity-bearing confirmed, severity-free leads and counted rejections',()=>{
  const result=mapFullAuditRecords({findings:records(),ledger:ledger(),metadata});
  assert.equal(result.findings.length,1);assert.equal(result.findings[0].severity,'smaller');
  assert.match(result.findings[0].occurrences[0].evidence,/independent check/i);
  assert.equal(result.fullAudit.needsValidation.length,1);assert.equal(Object.hasOwn(result.fullAudit.needsValidation[0],'severity'),false);
  assert.deepEqual(result.fullAudit.counts,{confirmed:1,needs_validation:1,rejected:1});
  assert.equal(result.coverage[0].status,'gap');assert.equal(result.coverage[0].metadata.unitStatus,'out_of_scope');
});
test('validator failure in either document imports no confirmed findings',()=>{
  const bad=records();bad[1].severity={overall_severity:'high'};
  for(const [findings,units] of [[bad,ledger()],[records(),[{}]]]) {
    const result=mapFullAuditRecords({findings,ledger:units,metadata});
    assert.equal(result.status,'partial');assert.deepEqual(result.findings,[]);
    assert.ok(result.fullAudit.validatorOutput.length);assert.equal(result.fullAudit.reason,'validator_failure');
  }
});
test('incomplete exact reasons and quick coverage stay partial',()=>{
  const result=mapFullAuditRecords({findings:records(),ledger:ledger(),metadata:{...metadata,run_status:'incomplete',incomplete_reason:'validation_budget_exhausted'}});
  assert.equal(result.status,'partial');assert.equal(result.fullAudit.reason,'validation_budget_exhausted');
  const quick=mapFullAuditRecords({findings:[],ledger:[],metadata:{...metadata,profile:'quick'}});
  assert.ok(quick.coverage.some(row=>row.reason==='quick_breadth_partial_coverage'));
});
test('ingestion validates immutable approval metadata and invocation count and redacts retained source',async t=>{
  const root=await directory(t);
  const prepared=await prepareFullAudit({root:join(root,'outputs'),target:join(root,'target'),project:'demo',sourceRef,breadth:'quick',budget:8,runId:'id'});
  const binding={runId:'id',directory:prepared.directory,sourceRef,budget:8,breadth:'quick',skillHash:prepared.version.contentHash};
  await writeFile(join(binding.directory,'findings.json'),JSON.stringify(records()));
  await writeFile(join(binding.directory,'coverage-ledger.json'),JSON.stringify(ledger()));
  for(const name of FULL_ARTIFACTS)await writeFile(join(binding.directory,name),'An audit report.');
  const finish={...prepared.metadata,run_status:'completed',agent_invocations:8};
  await writeFile(join(binding.directory,'run-metadata.json'),JSON.stringify(finish));
  const valid=await ingestFullAudit(binding);
  if(!fsConstants.O_NOFOLLOW || !fsConstants.O_NONBLOCK) {
    assert.equal(valid.status,'partial');assert.deepEqual(valid.findings,[]);
    assert.match(valid.fullAudit.validatorOutput.join('\n'),/no-follow|nonblocking/i);
    return;
  }
  assert.equal(valid.findings.length,1);assert.equal(valid.fullAudit.artifacts.length,3);
  await writeFile(join(binding.directory,'run-metadata.json'),JSON.stringify({...finish,agent_invocations:9}));
  const invalid=await ingestFullAudit(binding);assert.deepEqual(invalid.findings,[]);assert.equal(invalid.status,'partial');
});
test('store preserves full audit evidence and separate comparison scope across service recreation',async t=>{
  const {store,service}=serviceFixture(t);
  const quick=store.createRun({projects:['demo'],profile:'standard'});
  store.reconcileProjectResult(quick.id,'demo',{status:'partial',findings:[],coverage:[]});
  const full=store.createRun({projects:['demo'],profile:'full',depth:'full:quick',baselinePolicy:'fork'});
  const result=mapFullAuditRecords({findings:records(),ledger:ledger(),metadata});
  store.saveFullAudit(full.id,{runId:full.id,project:'demo',queueId:4,createdAt:'fixture',usage:null});
  store.reconcileProjectResult(full.id,'demo',result);
  assert.notEqual(full.baselineId || full.baseline_id,quick.baselineId || quick.baseline_id);
  assert.equal(store.getFullAudit(full.id).queueId,4);
  assert.equal(service.run(full.id).fullAudits[0].needsValidation.length,1);
  assert.equal(service.runResults(full.id).findings[0].scanner,'full');
  assert.deepEqual(securityCoverageGaps({projects:['demo'],profile:'full'},[{scanner:'full',status:'scanned'}]),[]);
  await assert.rejects(service.verify(service.runResults(full.id).findings[0].id),{code:'recurring_model_requires_approval'});
});
test('an outstanding audit refuses a second full run before any delegation',async t=>{
  const {service,store,submitted}=serviceFixture(t,{getFullRunner:async()=>capable,cancelQueueRun:async()=>{},getQueueRow:async()=>null});
  store.createRun({projects:['demo'],profile:'full'});
  await assert.rejects(service.start({projects:['demo'],profile:'full',budget:8,confirmed:true}),{code:'scan_in_progress'});
  assert.equal(submitted.length,0);
});
test('trusted runner adapter stages the exact budget through queueFix without auto-approval or Vault values',async t=>{
  const root=await directory(t);const target=join(root,'target');await mkdir(target);
  await writeFile(join(target,'source.js'),'export const value=1;\n');
  const git=args=>execFileSync('git',['-c','core.hooksPath=.git/isolated-fixture-hooks',...args],{cwd:target,encoding:'utf8',windowsHide:true});
  git(['init','-q']);git(['add','.']);git(['-c','user.name=Security Fixture','-c','user.email=security@example.invalid','commit','-qm','fixture']);
  t.after(()=>resetGitExecutorForTests());
  let approvals=0;
  const {service,store,submitted}=serviceFixture(t,{getFullRunner:async()=>capable,getQueueRow:async()=>({id:1,status:'pending_approval',project:'demo',expected_outcome:'none',metadata:submitted[0].metadata}),
    resolveProject:()=>({project:{path:target}}),fullAuditRoot:join(root,'outputs'),cancelQueueRun:async()=>{},approveQueueRow:async()=>{approvals++;},
    getKnownSecrets:async()=>({status:'ready',entries:[{value:'opaque-fixture-secret-material'}]})});
  const run=await service.start({projects:['demo'],profile:'full',breadth:'quick',budget:8,confirmed:true});
  assert.equal(run.scope.profile,'full');assert.equal(submitted.length,1);assert.equal(approvals,0);
  assert.equal(submitted[0].expectedOutcome,'none');assert.equal(submitted[0].metadata.securityFullAudit.budget,8);
  assert.equal(submitted[0].metadata.securityFullAudit.executionPolicy,'inspection-only');
  assert.ok(!JSON.stringify(submitted[0]).includes('opaque-fixture-secret-material'));
  assert.equal(store.getFullAudit(run.id).queueId,1);
  assert.equal(JSON.parse(await readFile(join(store.getFullAudit(run.id).directory,'run-metadata.json'),'utf8')).budget,8);
});
test('cancellation uses existing queue controls and ingests partial evidence honestly',async t=>{
  const calls=[];let status='running';
  const {service,store}=serviceFixture(t,{getQueueRow:async()=>({status}),cancelQueueRun:async(project,id)=>{calls.push({project,id});status='cancelled';}});
  const run=store.createRun({projects:['demo'],profile:'full'});
  store.saveFullAudit(run.id,{runId:run.id,project:'demo',queueId:9,directory:'absent'});
  const stopped=await service.cancel(run.id);
  assert.deepEqual(calls,[{project:'demo',id:9}]);assert.equal(stopped.status,'partial');assert.deepEqual(service.runResults(run.id).findings,[]);
});
test('unrecorded full usage cannot render as zero spend',async t=>{
  const {service,store}=serviceFixture(t,{getSpend:()=>({available:true,usd:0,calls:0}),now:()=> 'fixture-month'});
  const run=store.createRun({projects:['demo'],profile:'full'});store.saveFullAudit(run.id,{runId:run.id,createdAt:'fixture-month',usage:null});
  const dashboard=await service.dashboard();assert.equal(dashboard.spend.usd,null);assert.equal(dashboard.spend.unknownCosts,1);
});
test('monthly spend exhausts bounded history pages without dropping older audits',async t=>{
  const {service,store}=serviceFixture(t,{getSpend:()=>({available:true,usd:0,calls:0}),now:()=> 'fixture-month'});
  for(let index=0;index<201;index++) {
    const run=store.createRun({projects:['demo'],profile:'full'});
    store.saveFullAudit(run.id,{runId:run.id,project:'demo',createdAt:'fixture-month',usage:null});
    store.updateRun(run.id,{status:'partial'});
  }
  assert.equal(store.listFullAudits().length,100);
  const dashboard=await service.dashboard();
  assert.equal(dashboard.spend.fullAudits,201);assert.equal(dashboard.spend.unknownCosts,201);assert.equal(dashboard.spend.usd,null);
});
test('new states use styled controls and accessible copy in light and dark themes without a live browser',()=>{
  const choices=renderFullAuditChoices({breadth:'quick',budget:8},{available:false,reason:'Enforced cap unavailable.'});
  const disclosure=renderFullAuditDisclosure({breadth:'quick',budget:8});
  const result=mapFullAuditRecords({findings:records(),ledger:ledger(),metadata});
  const run={id:'fixture',scope:{profile:'full'},projects:['demo'],status:'partial',fullAudits:[result.fullAudit],coverage:result.coverage};
  const summary=renderFullAuditSummary(run);
  for(const theme of ['light','dark']) {
    const dom=new JSDOM(`<html data-theme="${theme}"><body>${choices}${disclosure}${summary}</body></html>`);
    const doc=dom.window.document;assert.ok(doc.querySelector('.security-full-budget input[required]'));
    assert.equal(doc.querySelector('input[type="number"]').min,'6');
    assert.match(doc.body.textContent,/provider sees your project source/);assert.match(doc.body.textContent,/no cost estimate/);
    assert.match(doc.body.textContent,/Needs a closer look/);assert.match(doc.body.textContent,/not recorded/);
    assert.ok(!doc.querySelector('.security-needs-validation .security-severity'));
    dom.window.close();
  }
  assert.match(renderRun(run,[],result.coverage),/Needs a closer look/);
  assert.doesNotMatch(summary,/\$0\.00/);
});
