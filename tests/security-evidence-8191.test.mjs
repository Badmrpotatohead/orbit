import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { JSDOM } from 'jsdom';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createSecurityStore } from '../src/security/store.js';
import { createSecurityService } from '../src/security/service.js';
import { buildSecurityEvidence } from '../src/security/evidence.js';
import { verifySecurityEvidence, digest } from '../src/security/evidence-format.js';
import { resetResponseJsonWorkerForTests } from '../src/response-json-worker-client.js';
import { mountSecurityRoutes } from '../src/routes/security.js';
import { executeSecurityMcpTool } from '../src/mcp-security-tools.js';
import { createSecurityClient, renderRun, downloadSecurityEvidence } from '../src/modules/security-mode.js';

const canary='evidence-canary-8191-SECRET';
const cutoff='2026-01-02T00:00:00.000Z';
function fixture(t,{count=1,type='code',projects=['alpha'],registered=['alpha','beta'],status='completed',known=null}={}) {
  const db=new Database(':memory:');let now='2026-01-01T00:00:00.000Z';
  const store=createSecurityStore(db,{now:()=>now});
  const run=store.createRun({projects});
  for(const project of projects)store.reconcileProjectResult(run.id,project,{status:'completed',coverage:[{scanner:'sast',path:'src/a.js',status:'scanned',metadata:{version:canary,extra:canary},reason:canary}],findings:Array.from({length:count},(_,i)=>({type,ruleId:`rule-${i}`,container:`file-${i}`,severity:'important',scanner:'sast',title:canary,impact:canary,path:`src/${canary}-${i}.js`,details:{raw:canary},remediation:{patch:canary}}))});
  // Seed terminal outcomes directly: reconciliation auto-finishes a one-project
  // completed fixture, and production correctly forbids changing terminal state.
  db.prepare('UPDATE security_runs SET status=?,error=? WHERE id=?').run(status,canary,run.id);now=cutoff;
  const mutate=()=>{throw new Error('Mutation invoked');};
  const service=createSecurityService({store,getProjects:()=>Object.fromEntries(registered.map(p=>[p,{name:canary}])),resolveProject:mutate,scanProject:mutate,queueFix:mutate,
    now:()=>now,getKnownSecrets:known|| (async()=>({status:'ready',entries:[canary]}))});
  service.fixes.preview=mutate;service.fixes.read=mutate;
  t.after(async()=>{await service.dispose();await resetResponseJsonWorkerForTests();db.close();});
  return {db,store,service,run,setNow:value=>{now=value;},snapshot:()=>store.evidenceSnapshot(run.id,()=>{})};
}
const record=(pkg,id)=>JSON.parse(pkg.records.find(r=>r.id===id).payload);
function rehash(pkg,id,change){const r=pkg.records.find(r=>r.id===id);const data=JSON.parse(r.payload);change(data);r.payload=JSON.stringify(data);const m=pkg.manifest.components.find(c=>c.id===id);m.bytes=Buffer.byteLength(r.payload);m.sha256=digest(r.payload);}

test('501 complete findings, passive database, canaries, deterministic bytes and worker loop impact',async t=>{
  const f=fixture(t,{count:501});const before=f.db.prepare('SELECT total_changes() n').get().n;
  const snapshotStart=performance.now();f.snapshot();const snapshotMs=performance.now()-snapshotStart;
  const started=performance.now();let loopTick=false,firstYieldMs;const tick=new Promise(resolve=>setImmediate(()=>{loopTick=true;firstYieldMs=performance.now()-started;resolve();}));
  const bytes=await f.service.exportEvidence(f.run.id);await tick;
  const pkg=JSON.parse(bytes);assert.equal(record(pkg,'observations').length,501);assert.deepEqual(pkg.manifest.inventory.observations,{expected:501,included:501});
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n,before);assert.ok(loopTick);assert.ok(!bytes.toString().includes(canary));
  assert.deepEqual(await f.service.exportEvidence(f.run.id),bytes);
  assert.equal(verifySecurityEvidence(bytes.toString()).packageIntegrity,'verified');
  console.log(`EVIDENCE_METRICS findings=501 bytes=${bytes.length} twoExportsElapsedMs=${(performance.now()-started).toFixed(2)} snapshotMs=${snapshotMs.toFixed(2)} firstEventLoopYieldMs=${firstYieldMs.toFixed(2)} eventLoopYield=${loopTick}`);
});

test('coherent snapshot precedes concurrent remediation; later state never replaces scan observations',async t=>{
  let f,release;const gate=new Promise(r=>{release=r;});
  f=fixture(t,{known:async()=>{await gate;return {status:'ready',entries:[canary]};}});
  const id=f.store.listFindings({includeSetAside:true})[0].id;
  const snapshot=f.snapshot();const bytesPromise=f.service.exportEvidence(f.run.id);
  f.setNow('2026-01-03T00:00:00.000Z');f.store.markFixed(id,{actor:'operator'});release();
  const pkg=JSON.parse(await bytesPromise);assert.equal(pkg.manifest.cutoff,cutoff);assert.ok(!record(pkg,'lifecycle').some(e=>e.type==='marked fixed'));
  assert.deepEqual(buildSecurityEvidence({snapshot,entries:[canary]}),JSON.stringify(pkg));
  f.setNow('2026-01-04T00:00:00.000Z');const later=JSON.parse(await f.service.exportEvidence(f.run.id));
  assert.ok(record(later,'lifecycle').some(e=>e.type==='marked fixed'&&e.timeBasis==='through export cutoff'));
  assert.equal(record(later,'observations')[0].timeBasis,'scan');assert.equal(record(later,'projects')[0].sourceRevision,'not recorded');
  const row=f.db.prepare('SELECT result_json FROM security_run_projects WHERE run_id=?').get(f.run.id);const result=JSON.parse(row.result_json);
  result.sourceRevision={commit:'recorded-commit',previousCommit:'recorded-parent',mergeCommit:false};f.db.prepare('UPDATE security_run_projects SET result_json=? WHERE run_id=?').run(JSON.stringify(result),f.run.id);
  const revision=record(JSON.parse(await f.service.exportEvidence(f.run.id)),'projects')[0].sourceRevision;assert.equal(revision.commit,'recorded-commit');assert.equal(revision.dirty,'not recorded');
});

test('terminal status, active/unknown run, fail closed redaction and cancellation',async t=>{
  const f=fixture(t);
  for(const status of ['partial','failed','cancelled']){const terminal=fixture(t,{status});assert.equal(record(JSON.parse(await terminal.service.exportEvidence(terminal.run.id)),'run').status,status);}
  await assert.rejects(f.service.exportEvidence('unknown'),{code:'not_found'});
  const active=f.store.createRun({projects:['alpha']});await assert.rejects(f.service.exportEvidence(active.id),{code:'active_run'});
  const controller=new AbortController();controller.abort();await assert.rejects(f.service.exportEvidence(f.run.id,{signal:controller.signal}),{code:'export_cancelled'});
  const pendingController=new AbortController();const pending=f.service.exportEvidence(f.run.id,{signal:pendingController.signal});setImmediate(()=>pendingController.abort());await assert.rejects(pending,{code:'export_cancelled'});
  const unavailable=fixture(t,{known:async()=>({status:'limited',entries:[canary]})});await assert.rejects(unavailable.service.exportEvidence(unavailable.run.id),{code:'evidence_redaction_unavailable'});
  const collision=fixture(t,{known:async()=>({status:'ready',entries:['observations']})});await assert.rejects(collision.service.exportEvidence(collision.run.id),{code:'evidence_redaction_unavailable'});
});

test('strict portable verifier rejects corruption, omissions, extras, duplicate identities, malformed/recomputed records',async t=>{
  const f=fixture(t);const original=JSON.parse(await f.service.exportEvidence(f.run.id));
  const cases=[p=>{p.records[0].payload+=' ';},p=>p.records.pop(),p=>p.records.push({id:'extra',payload:'{}'}),p=>{p.records[1]=p.records[0];},p=>{p.schema='v2';},p=>{p.manifest.inventory.observations.expected++;},
    p=>rehash(p,'observations',a=>a.push(a[0])),p=>rehash(p,'observations',a=>{a[0].summary={raw:'malformed'};}),p=>rehash(p,'coverage',a=>{a[0].location='C:/private/a';})];
  for(const change of cases){const p=structuredClone(original);change(p);assert.throws(()=>verifySecurityEvidence(p));}
  const forged=structuredClone(original);rehash(forged,'observations',a=>{a[0].summary='Forged';});const result=verifySecurityEvidence(forged);
  assert.equal(result.packageIntegrity,'verified');assert.match(result.authenticity,/not authenticated/);assert.ok(result.scanCoverage.checks.unavailable>0);
});

test('real HTTP, MCP, protected retrieval and actual UI download consumer',async t=>{
  const f=fixture(t),app=express();app.use((req,res,next)=>{if(req.headers['x-scope'])req.tokenEntry={scope:req.headers['x-scope']};next();});
  mountSecurityRoutes(app,{getDb:()=>f.db,service:f.service,startScheduler:false,requireLocalhost:(req,res,next)=>next()});
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`,path=`/api/security/runs/${f.run.id}/evidence`;
  for(const scope of ['readonly','project:alpha','project:beta']){const res=await fetch(base+path,{headers:{'x-scope':scope}});assert.equal(res.status,403);assert.ok(!(await res.text()).includes(canary));}
  const res=await fetch(base+path);assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');verifySecurityEvidence(await res.text());
  assert.equal((await fetch(base+'/api/security/runs/unknown/evidence')).status,404);
  const mode={getService:()=>f.service,getStore:()=>f.store,getProjects:()=>({alpha:{}})};
  for(const authority of ['project','readonly'])assert.equal((await executeSecurityMcpTool('orbit_security_evidence_export',{run_id:f.run.id},{securityMode:mode,authorization:{authority}})).isError,true);
  const mcp=await executeSecurityMcpTool('orbit_security_evidence_export',{run_id:f.run.id},{securityMode:mode,authorization:{authority:'operator'}});
  assert.equal(mcp.isError,undefined);assert.equal(JSON.parse(mcp.content[0].text).result.downloadPath,path);
  const mixed=fixture(t,{projects:['alpha','beta']});const denied=await executeSecurityMcpTool('orbit_security_evidence_export',{run_id:mixed.run.id},{securityMode:{...mode,getService:()=>mixed.service},authorization:{authority:'operator'}});assert.equal(denied.isError,true);assert.ok(!denied.content[0].text.includes('beta'));
  const unauthorized=fixture(t,{projects:['alpha','beta'],registered:['alpha']});await assert.rejects(unauthorized.service.exportEvidence(unauthorized.run.id),{code:'security_scope_denied'});
  const client=createSecurityClient({apiRoot:base+'/api/security'});let clicked=0,revoked=0;const links=[];
  await downloadSecurityEvidence(client,f.run.id,{documentImpl:{createElement:()=>{const link={click:()=>clicked++};links.push(link);return link;}},urlApi:{createObjectURL:()=> 'blob:fixture',revokeObjectURL:()=>revoked++}});
  assert.equal(clicked,1);assert.equal(revoked,1);assert.equal(links[0].download,'orbit-security-evidence.json');
  for(const status of ['completed','partial','failed','cancelled'])assert.match(renderRun({id:f.run.id,status,projects:['alpha']},[],[]),/data-security-action="export-evidence"/);
  assert.doesNotMatch(renderRun({id:f.run.id,status:'running'},[],[]),/export-evidence/);
  await assert.rejects(downloadSecurityEvidence({exportEvidence:async()=>{throw new Error('I/O failure');}},f.run.id));
  await assert.rejects(downloadSecurityEvidence(client,f.run.id,{documentImpl:{createElement:()=>{throw new Error('I/O failure');}},urlApi:{createObjectURL:()=> 'blob:fixture',revokeObjectURL:()=>revoked++}}));assert.equal(revoked,2);
});

test('all allowed text categories and metadata redacted; reviewed outcomes and missing previews preserved',async t=>{
  const f=fixture(t);const id=f.store.listFindings({includeSetAside:true})[0].id;
  const fix=f.store.createFix({id:`fix-${canary}`,findingId:id,project:'alpha',status:canary,commit:canary,previewHash:canary,preview:{before:canary,after:canary}});
  const receipt=f.store.issueApprovalReceipt({findingId:id,previewId:fix.id,previewHash:'hash',scopeHash:'scope',actor:canary,expiresAt:'2099-01-01T00:00:00.000Z'});
  f.store.recordFixOutcome(receipt.id,{outcome:canary,commitHash:canary,detail:canary});
  f.store.triageFinding(id,{kind:'risk_accepted',actor:'operator',reason:canary,notes:canary});
  // Secret canaries in normally structural fields exercise every textual edge.
  f.db.prepare('UPDATE security_lifecycle_events SET to_state=? WHERE finding_id=?').run(canary,id);
  f.db.prepare('UPDATE security_runs SET id=?,error=? WHERE id=?').run(f.run.id,canary,f.run.id);
  const bytes=await f.service.exportEvidence(f.run.id),pkg=JSON.parse(bytes);
  assert.ok(!bytes.toString().includes(canary));assert.equal(record(pkg,'reviews').length,1);assert.equal(record(pkg,'outcomes').length,1);assert.equal(record(pkg,'fixes').length,1);
  assert.equal(record(pkg,'outcomes')[0].commit,'[REDACTED:Vault]');
  assert.equal(record(pkg,'coverage')[0].version,'[REDACTED:Vault]');
  f.db.prepare('DELETE FROM security_fixes WHERE id=?').run(fix.id);
  const missing=JSON.parse(await f.service.exportEvidence(f.run.id));assert.equal(record(missing,'fixes').length,0);assert.equal(record(missing,'outcomes').length,1);
  const snapshot=f.snapshot();snapshot.run.id=canary;snapshot.run.scope_json=JSON.stringify({projectIds:[canary],engineRevision:canary});snapshot.projects[0].project_id=canary;
  const result=JSON.parse(snapshot.projects[0].result_json);result.findings[0].ruleId=canary;result.findings[0].scanner=canary;result.findings[0].title=`${canary} C:/Users/private/file.txt`;snapshot.projects[0].result_json=JSON.stringify(result);
  snapshot.projects[0].coverage_json=JSON.stringify([{scanner:canary,status:'gap',reason:canary,metadata:{version:canary},path:'C:/private/source.txt'}]);
  const synthetic=buildSecurityEvidence({snapshot,entries:[canary]});assert.ok(!synthetic.includes(canary));assert.ok(!synthetic.includes('C:/'));verifySecurityEvidence(synthetic);
  const rotation=fixture(t,{type:'secret'});rotation.store.recordRotation(rotation.store.listFindings({includeSetAside:true})[0].id,{actor:'operator',credentialRef:canary,notes:canary});
  const rotated=JSON.parse(await rotation.service.exportEvidence(rotation.run.id));assert.ok(record(rotated,'lifecycle').some(e=>e.type==='rotation confirmed'));assert.ok(!JSON.stringify(rotated).includes(canary));
});

test('selected failed run delegated UI action downloads exact service bytes',async t=>{
  const f=fixture(t,{status:'failed'}),expected=await f.service.exportEvidence(f.run.id);
  const dom=new JSDOM('<div class="canvas-zone"></div><div id="security-mode-panel"><div id="security-mode-shell"></div></div>',{url:'http://localhost/'});
  const old={window:globalThis.window,document:globalThis.document,localStorage:globalThis.localStorage,fetch:globalThis.fetch,URL:globalThis.URL};
  let blob,clicked=0,revoked=0;
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage});
  dom.window.HTMLAnchorElement.prototype.click=function(){clicked++;assert.equal(this.download,'orbit-security-evidence.json');};
  globalThis.URL={createObjectURL:value=>{blob=value;return 'blob:fixture';},revokeObjectURL:()=>revoked++};
  globalThis.fetch=async url=>{
    if(String(url).endsWith('/evidence'))return new Response(expected,{headers:{'content-type':'application/json'}});
    if(String(url).includes('/runs/'))return new Response(JSON.stringify(f.service.runResults(f.run.id)),{headers:{'content-type':'application/json'}});
    return new Response(JSON.stringify({projects:[{slug:'alpha'}],runs:[{id:f.run.id,status:'failed',projects:['alpha']}],findings:[],summary:{},readiness:{}}),{headers:{'content-type':'application/json'}});
  };
  const tick=()=>new Promise(r=>setImmediate(r));
  let ui;
  try {
    ui=await import('../src/modules/security-mode.js?evidence-ui-8191');ui.enterSecurityMode();await tick();
    dom.window.document.querySelector(`[data-security-action="recent-run"][data-security-id="${f.run.id}"]`).click();await tick();
    dom.window.document.querySelector('[data-security-action="export-evidence"]').click();await tick();await tick();
    assert.equal(clicked,1);assert.equal(revoked,1);assert.equal(await blob.text(),expected.toString());
  } finally {ui?.exitSecurityMode();Object.assign(globalThis,old);dom.window.close();}
});

test('oversize explicitly refused; CLI verifies locally and reports I/O failure without raw contents',async t=>{
  const f=fixture(t,{count:501});const snapshot=f.snapshot();
  const result=JSON.parse(snapshot.projects[0].result_json);for(const finding of result.findings){finding.title='x'.repeat(500);finding.impact='y'.repeat(500);}
  result.findings=Array.from({length:6},(_,n)=>result.findings.map(f=>({...f,container:f.container+n}))).flat();snapshot.projects[0].result_json=JSON.stringify(result);
  assert.throws(()=>buildSecurityEvidence({snapshot,entries:[canary]}),{code:'evidence_too_large'});
  await mkdir('.orbit/tmp',{recursive:true});const dir=await mkdtemp('.orbit/tmp/evidence-8191-');t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=dir+'/evidence.json';await writeFile(path,await f.service.exportEvidence(f.run.id));
  const run=spawnSync(process.execPath,['scripts/verify-security-evidence.mjs',path],{encoding:'utf8',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});assert.equal(run.status,0,run.stderr);assert.match(run.stdout,/not authenticated/);
  const missing=spawnSync(process.execPath,['scripts/verify-security-evidence.mjs',dir+'/missing.json'],{encoding:'utf8',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});assert.equal(missing.status,1);assert.ok(!missing.stderr.includes(canary));
});
