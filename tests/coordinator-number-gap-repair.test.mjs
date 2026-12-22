import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {ensurePromptNumberAssignmentSchema,assignPromptNumberWithDb} from '../src/prompt-number-block-leases.js';
import {buildPlan,applyPlan,mapReferences} from '../scripts/coordinator-number-gap-repair.mjs';
import {canonicalizePromptNumberLabel} from '../src/prompt-number-correction-ledger.js';

function fixture() {
 const db=new Database(':memory:');ensurePromptNumberAssignmentSchema(db);
 db.exec('CREATE TABLE prompts(id INTEGER PRIMARY KEY,project TEXT,prompt_number TEXT,authoritative_prompt_number TEXT,content TEXT,metadata TEXT,status TEXT,launch_state TEXT,depends_on TEXT); CREATE TABLE prompts_archive AS SELECT * FROM prompts;');
 const insert=db.prepare("INSERT INTO prompt_number_assignments(assignment_id,project,assigned_number,canonical_number,authority_node_id,source_node_id,request_key,state,queue_row_id,created_at,orphan_reason) VALUES (?,'orbit',?,?,'primary','primary',?,?,?,'fixture',?)");
 const live=[8167,8168,8169,8172,8173,8174,8175];
 for(let n=7965;n<=8175;n++) {
  const isLive=live.includes(n),id='assignment-'+n;
  insert.run(id,n,n,id,isLive?'assigned':'orphaned',isLive?n:null,isLive?null:'coordinator subtask 259 reused an existing active queue entry');
  if(isLive)db.prepare("INSERT INTO prompts VALUES (?,'orbit',?,?,?,?,'completed','terminal',?)").run(n,String(n),String(n),`[Orbit] Prompt #${n} — work`,JSON.stringify({promptNumberAssignmentId:id}),n===8175?'8168,orbit#8172':null);
 }
 return db;
}
test('exact 204 reservations, identity aliases, dependencies, idempotency, next allocation',()=>{
 const db=fixture(),plan=buildPlan(db,{schemaVersion:1,project:'orbit',corrections:[]});
 assert.equal(plan.nextNumber,7972);assert.equal(plan.state.assignments.length-plan.mapping.length,204);
 applyPlan(db,plan);
 for(const m of plan.mapping){assert.equal(canonicalizePromptNumberLabel(m.from,plan.ledger).number,m.to);assert.equal(db.prepare('SELECT canonical_number FROM prompt_number_assignments WHERE assignment_id=?').get(m.assignmentId).canonical_number,Number(m.to));}
 assert.equal(db.prepare('SELECT depends_on FROM prompts WHERE id=8175').get().depends_on,'7966,7968');
 assert.equal(applyPlan(db,plan).alreadyApplied,true);
 assert.equal(assignPromptNumberWithDb(db,{project:'orbit',sourceNodeId:'primary',authorityNodeId:'primary',requestKey:'next',minimumNumber:99000}).canonicalNumber,7972);
 db.close();
});
test('concurrent allocation, active harness, and collisions refuse without partial mutations',()=>{
 for(const kind of ['concurrent','active','collision','failure']){
  const db=fixture(),plan=buildPlan(db,{schemaVersion:1,corrections:[]});
  if(kind==='concurrent')assignPromptNumberWithDb(db,{project:'orbit',sourceNodeId:'primary',authorityNodeId:'primary',requestKey:'other'});
  if(kind==='active')db.exec("UPDATE prompts SET status='running',launch_state='running' WHERE id=8167");
  if(kind==='collision')db.exec("INSERT INTO prompts VALUES (1,'orbit','7965','7965','collision','{}','completed','terminal',NULL)");
  assert.throws(()=>applyPlan(db,plan,{beforeCommit:()=>{if(kind==='failure')throw Error('disk failure');}}));
  assert.equal(db.prepare("SELECT canonical_number FROM prompt_number_assignments WHERE assignment_id='assignment-8167'").get().canonical_number,8167);db.close();
 }
});
test('archived work is corrected, immutable identity stays, other project refs untouched',()=>{
 const db=fixture();db.exec('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id=8167; DELETE FROM prompts WHERE id=8167');
 const plan=buildPlan(db,{schemaVersion:1,corrections:[]});applyPlan(db,plan);
 assert.equal(db.prepare('SELECT prompt_number FROM prompts_archive WHERE id=8167').get().prompt_number,'7965');
 assert.equal(mapReferences('orbit#8167 other#8167 #8167 #81670',new Map([['8167','7965']])),'orbit#7965 other#8167 #7965 #81670');db.close();
});
