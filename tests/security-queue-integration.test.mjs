import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const root=mkdtempSync(join(tmpdir(),'orbit-security-queue-'));
const configRoot=join(root,'config');const projectRoot=join(root,'project');
mkdirSync(configRoot);mkdirSync(projectRoot);
process.env.ORBIT_CONFIG_DIR=configRoot;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP='1';
writeFileSync(join(configRoot,'config.json'),JSON.stringify({settings:{nodeName:'Security Test'},projects:{demo:{path:projectRoot,settings:{dispatchWithoutHumanApproval:true}}}}));
const queue=await import('../src/queue.js');
const {resolveDispatchApproval}=await import('../src/dispatch-approval-authority.js');await queue.initQueue();
const {createNativeApprovalService}=await import('../src/native-approval-authority.js');
const config=await import('../src/config.js');
const approveNative=async id=>{const native=createNativeApprovalService({db:queue.getDb(),configAuthority:config.nativeConfigAuthority,confirmNative:async()=>true});
 return native.execute(native.prepare({action:'approve',project:'demo',rowIds:[id]}));};
// Windows refuses to remove a directory while a short-lived Git child spawned by
// the queue still has it as its working directory, which happens under load.
// Stop the Git workers, then remove asynchronously with backoff.
test.after(async()=>{try{queue.getDb().close();await (await import('../src/git-executor.js')).resetGitExecutorForTests();}finally{await rm(root,{recursive:true,force:true,maxRetries:30,retryDelay:200});}});
const contents='export const allowed = false;\n';
function enqueueFix(label){
 const path=label+'.js';writeFileSync(join(projectRoot,path),contents);
 return queue.enqueue('demo',`[Orbit] Prompt #NEXT — Security ${label}\ncomplexity: low\n\nImplement one individually reviewed Security fix.`,{security:{fixId:label,findingId:'finding-'+label,previewHash:'preview-'+label,projectRoot,baseCommit:'a'.repeat(40),expectedFiles:[path],beforeFiles:{[path]:createHash('sha256').update(contents).digest('hex')},oneApproval:true}},'pending_approval');
}
test('real queue mints a native Security receipt and claims exactly the individually approved row',async()=>{
 const id=enqueueFix('approved');
 assert.equal(queue.approveAll('demo',{actor:'operator',surface:'approve_all'}),0);
 assert.equal(queue.approvePrompt(id,{surface:'dashboard'}).ok,false);
 assert.equal(queue.dequeueById(id),null,'project policy cannot approve a Security row');
 assert.equal(queue.approvePrompt(id,{actor:'operator',surface:'security'}).ok,false,'raw Security surface cannot grant native authority');
 const approved=await approveNative(id);
 assert.equal(approved.ok,true,approved.error);
 const receipt=queue.getDb().prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? AND event_type = ?').get(id,'approved');
 assert.equal(receipt.surface,'native');
 const claimed=queue.dequeueById(id);
 assert.equal(claimed.id,id);assert.equal(queue.getById(id).status,'launching');
});
test('real queue rejects a file change made after Security approval',async()=>{
 const id=enqueueFix('drift');assert.equal((await approveNative(id)).ok,true);
 writeFileSync(join(projectRoot,'drift.js'),'export const allowed = true;\n');
 assert.equal(queue.dequeueById(id),null);
 assert.equal(queue.getById(id).dispatchEligibility.eligible,false);
 assert.equal(queue.getById(id).dispatchEligibility.reason,'approval_receipt_invalid');
 assert.equal(resolveDispatchApproval(queue.getById(id),{db:queue.getDb()}).reason,'security_fix_source_changed');
});
