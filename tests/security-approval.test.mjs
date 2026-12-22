import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { securityApprovalRefusal } from '../src/security/approval.js';
const scratch=tmpdir();
const suiteRoot=mkdtempSync(join(scratch,'security-approval-native-'));
const configRoot=join(suiteRoot,'config');mkdirSync(configRoot);
process.env.ORBIT_CONFIG_DIR=configRoot;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP='1';
writeFileSync(join(configRoot,'config.json'),JSON.stringify({settings:{},projects:{demo:{path:suiteRoot,settings:{dispatchWithoutHumanApproval:false}}}}));
const { computeApprovalSubjectHash,resolveDispatchApproval,approveQueueRow } = await import('../src/dispatch-approval-authority.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const queue=await import('../src/queue.js');
const config=await import('../src/config.js');
await queue.initQueue();
const queueDb=queue.getDb();
test.after(async()=>{
  queueDb.close();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  await rm(suiteRoot,{recursive:true,force:true,maxRetries:30,retryDelay:200});
});
function fixture(t){const root=mkdtempSync(join(scratch,'security-approval-'));const content='const allowed = false;';writeFileSync(join(root,'auth.js'),content);t.after(()=>rm(root,{recursive:true,force:true,maxRetries:30,retryDelay:200}));
const security={fixId:'fix-1',findingId:'finding-1',previewHash:'preview-1',projectRoot:root,baseCommit:'a'.repeat(40),beforeFiles:{'auth.js':createHash('sha256').update(content).digest('hex')},expectedFiles:['auth.js'],oneApproval:true};
const row={id:1,project:'demo',status:'pending_approval',content:'Implement one approved auth fix',approval_policy_version:1,metadata:JSON.stringify({security})};return {root,row,security};}
function receipt(row,overrides={}){return {id:'receipt-1',queue_row_id:row.id,project_id:row.project,approval_subject_hash:computeApprovalSubjectHash(row),event_type:'approved',actor:'operator',surface:'security',approved_at:'2026-09-12T00:00:00Z',...overrides};}
test('only the individual Security preview surface can authorize a security row',t=>{
const {row}=fixture(t);for(const surface of ['approve_all','policy_claim','dashboard','coordinator_delegate','mcp']){assert.equal(securityApprovalRefusal(row,{surface}),'security_fix_requires_individual_preview_approval');const db={prepare:()=>({get:()=>row})};assert.equal(approveQueueRow(db,{rowId:1,surface,actor:'test'}).ok,false);}
assert.equal(securityApprovalRefusal(row,{surface:'security'}),null);
assert.equal(securityApprovalRefusal(row,{surface:'security',eventType:'auto_approved_by_policy'}),'security_fix_requires_individual_preview_approval');
});
test('dispatch checks source drift and rejects a stale security receipt before claim',async t=>{
const {row:input,root}=fixture(t);
assert.equal(resolveDispatchApproval(input,{events:[receipt(input)]}).authority,'legacy_unverified','a fabricated Security receipt is not native authority');
config.patchProject('demo',project=>({...project,path:root}));
const id=queue.enqueue('demo',input.content,JSON.parse(input.metadata),'pending_approval');
const native=createNativeApprovalService({db:queueDb,configAuthority:config.nativeConfigAuthority,confirmNative:async()=>true});
await native.execute(native.prepare({action:'approve',project:'demo',rowIds:[id]}));
const row=queueDb.prepare('SELECT * FROM prompts WHERE id=?').get(id);
assert.equal(resolveDispatchApproval(row,{db:queueDb}).authority,'human_approved');
assert.equal(queueDb.prepare('SELECT surface FROM queue_approval_receipts WHERE queue_row_id=?').get(id).surface,'native');
writeFileSync(join(root,'auth.js'),'changed after approval');
assert.equal(resolveDispatchApproval(row,{db:queueDb}).reason,'security_fix_source_changed');
assert.equal(queue.claimPromptForRunner(id).ok,false,'source drift must refuse the actual claim');
});
test('scope hashes are bound into approval subjects without changing ordinary row shape',t=>{
const {row,security}=fixture(t);const event=receipt(row);const changed={...row,metadata:JSON.stringify({security:{...security,previewHash:'different'}})};assert.equal(resolveDispatchApproval(changed,{events:[event]}).authority,'stale');
const legacy={...row,approval_policy_version:0};assert.notEqual(resolveDispatchApproval(legacy,{events:[]}).authority,'grandfathered');
assert.equal(resolveDispatchApproval(row,{events:[receipt(row,{surface:'approve_all'})]}).authority,'invalid');
});
test('symlink replacement is refused even if target bytes match the approved digest',t=>{
const {row,root}=fixture(t);writeFileSync(join(root,'other.js'),'const allowed = false;');rmSync(join(root,'auth.js'));symlinkSync(join(root,'other.js'),join(root,'auth.js'));assert.equal(securityApprovalRefusal(row,{surface:'security'}),'security_fix_source_changed');
});

test('ancestor symlink replacement is refused before an approved file is read',t=>{
const {row,root}=fixture(t);const outside=mkdtempSync(join(scratch,'security-approval-outside-'));t.after(()=>rmSync(outside,{recursive:true,force:true}));writeFileSync(join(outside,'auth.js'),'const allowed = false;');mkdirSync(join(root,'nested'));rmSync(join(root,'nested'),{recursive:true,force:true});symlinkSync(outside,join(root,'nested'));const nestedRow={...row,metadata:JSON.stringify({security:{...JSON.parse(row.metadata).security,beforeFiles:{'nested/auth.js':createHash('sha256').update('const allowed = false;').digest('hex')}}})};assert.equal(securityApprovalRefusal(nestedRow,{surface:'security'}),'security_fix_source_changed');
});
