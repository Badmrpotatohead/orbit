// Operator repair for #8434. No scheduler, allocator, or coordinator behavior changes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { queueDb, configPath, orbitDir } from '../src/paths.js';
import { mutateConfig } from '../src/config.js';
import { reseatPromptNumberAuthorityWithDb, assignPromptNumberWithDb } from '../src/prompt-number-block-leases.js';
import { rebuildPromptNumberCorrectionMirror, canonicalizePromptNumberLabel, validatePromptNumberCorrectionLedger } from '../src/prompt-number-correction-ledger.js';

const project = 'orbit';
const reason = 'Coordinator reservation compaction; original 204-reservation incident plus measured continuation; repair #8434';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const tables = db => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name));
const columns = (db,t) => new Set(db.pragma(`table_info('${t}')`).map(x=>x.name));
const active = row => !['completed','cancelled','replaced','cleared_error','failed','pending_approval','pending_review','pending','waiting','superseded'].includes(row.status)
  || (row.launch_state && row.launch_state !== 'terminal');

export function snapshot(db) {
  const assignments = db.prepare("SELECT * FROM prompt_number_assignments WHERE project=? AND assigned_number>=7965 AND assigned_number<1000000 ORDER BY assigned_number,assignment_id").all(project);
  const names=tables(db), rows=[];
  for(const t of ['prompts','prompts_archive']) if(names.has(t)) {
    for(const r of db.prepare(`SELECT * FROM ${t} WHERE project=?`).all(project)) {
      if(assignments.some(a=>a.queue_row_id===r.id)) rows.push({table:t,...r});
    }
  }
  return {assignments,rows};
}

export function buildPlan(db, ledger) {
  const state=snapshot(db);
  const live=state.assignments.filter(a=>a.state!=='orphaned');
  assert(live.length>0,'No assignments to compact');
  const orphaned=state.assignments.filter(a=>a.state==='orphaned');
  assert.equal(orphaned.filter(a=>(a.assigned_number>=7965&&a.assigned_number<=8166)||[8170,8171].includes(a.assigned_number)).length,204,'Original incident must match');
  for(const a of orphaned) {
    assert.equal(a.queue_row_id,null,'Orphan attached to work');
    assert.match(a.orphan_reason||'',/^coordinator subtask \d+ reused an existing active queue entry$/,'Unrelated orphan requires investigation');
    assert(!a.bound_commit_hash,'Orphan has commit evidence');
  }
  const mapping=live.map((a,i)=>({assignmentId:a.assignment_id,from:String(a.assigned_number),to:String(7965+i),queueRowId:a.queue_row_id}));
  for(const m of mapping) {
    const row=state.rows.find(r=>r.id===m.queueRowId);
    assert(row,`Missing work for ${m.from}`);
    assert(!active(row),`Executing identity ${m.from}; retry only at its existing terminal boundary`);
    assert.equal(JSON.parse(row.metadata||'{}').promptNumberAssignmentId,m.assignmentId,'Assignment identity mismatch');
    assert(!ledger.corrections.some(c=>c.from===m.from),'Existing correction requires investigation');
  }
  const nextNumber=7965+mapping.length;
  const corrections=mapping.map(m=>({id:`coordinator-gap-${m.assignmentId}`,type:'renumber',from:m.from,to:m.to,identity:{assignmentUuids:[m.assignmentId],labels:[m.from],commitHashes:[...new Set(state.rows.filter(r=>r.id===m.queueRowId).flatMap(r=>[r.commit_verified_hash,r.run_commit_hash,r.integrated_commit_hash]).filter(Boolean))]},reason}));
  const document={...ledger,corrections:[...ledger.corrections,...corrections]};
  assert(validatePromptNumberCorrectionLedger(document).valid);
  return {version:1,reason,stateDigest:digest(state),state,mapping,nextNumber,ledger:document};
}

const mapped = (v,map) => v == null ? v : (map.get(String(v)) ?? v);
// Only explicit project-local number references, never arbitrary integers or subtask IDs.
export function mapReferences(text,map) {
  if(typeof text!=='string')return text;
  return text.replace(/\borbit#(\d+)(?![\w~])/gi,(s,n)=>map.has(n)?`orbit#${map.get(n)}`:s)
    .replace(/(?<![\w])#(\d+)(?![\w~])/g,(s,n)=>map.has(n)?`#${map.get(n)}`:s);
}
function mapDependencies(value,map) {
  if(!value)return value;
  return value.split(',').map(x=>x.replace(/^(\s*)(?:orbit#|#)?(\d+)(\s*)$/i,(s,l,n,r)=>map.has(n)?l+map.get(n)+r:s)).join(',');
}

export function applyPlan(db,plan,{beforeCommit=()=>{}}={}) {
  const map=new Map(plan.mapping.map(m=>[m.from,m.to]));
  return db.transaction(()=>{
    const state=snapshot(db);
    if(plan.mapping.every(m=>state.assignments.find(a=>a.assignment_id===m.assignmentId)?.canonical_number===Number(m.to))) {
      const audit=db.prepare('SELECT * FROM prompt_number_reseats WHERE project=? AND reason=? ORDER BY rowid DESC LIMIT 1').get(project,plan.reason);
      assert(audit,'Missing reseat audit');
      const counter=db.prepare('SELECT next_number FROM prompt_number_assignment_counters WHERE project=?').get(project);
      beforeCommit({actor:audit.actor,reason:audit.reason,createdAt:audit.created_at,newNumber:counter.next_number});
      return {alreadyApplied:true,nextNumber:counter.next_number};
    }
    assert.equal(digest(state),plan.stateDigest,'Concurrent allocation or work change; rebuild plan');
    const names=tables(db), affectedIds=new Set(plan.mapping.map(m=>m.queueRowId));
    for(const t of ['prompts','prompts_archive'])if(names.has(t)) {
      for(const row of db.prepare(`SELECT * FROM ${t} WHERE project=?`).all(project)) {
        const n=Number(row.prompt_number||row.authoritative_prompt_number);
        assert(!(n>=7965&&n<=plan.nextNumber&&!affectedIds.has(row.id)),`Collision in ${t} row ${row.id}`);
        const deps=mapDependencies(row.depends_on,map);
        // Prose, reports, and old mappings are historical evidence. Only routing references change.
        const content=String(row.content||'').replace(/^depends_on:.*$/gm,line=>mapReferences(line,map));
        if(deps!==row.depends_on||content!==row.content||affectedIds.has(row.id)) {
          assert(!active(row),`Active affected row ${row.id}`);
          const metadata=JSON.parse(row.metadata||'{}');
          if(affectedIds.has(row.id)) {
            const m=plan.mapping.find(x=>x.queueRowId===row.id);
            metadata.promptNumberHistoricalAliases=[...new Set([...(metadata.promptNumberHistoricalAliases||[]),m.from])];
            if(metadata.assignedNumber!=null)metadata.assignedNumber=mapped(metadata.assignedNumber,map);
          }
          db.prepare(`UPDATE ${t} SET prompt_number=?,authoritative_prompt_number=?,content=?,depends_on=?,metadata=? WHERE id=?`).run(mapped(row.prompt_number,map),mapped(row.authoritative_prompt_number,map),content,deps,JSON.stringify(metadata),row.id);
        }
      }
    }
    // Immutable receipt/event/report payloads retain their historical labels and resolve through the ledger.
    // Mutable lookup/projection columns are corrected without changing evidence or identity keys.
    const projections=['completion_registrations','prompt_commit_ownership','prompt_terminal_records','prompt_validations','issue_correlations','integrity_flags','integrity_overrides','reference_delta_outcomes','audits'];
    for(const t of projections)if(names.has(t)) {
      const cs=columns(db,t), scope=cs.has('project')?'project':cs.has('project_slug')?'project_slug':null;
      const cols=['prompt_number','authoritative_prompt_number','prompt_label','source_prompt_number','linked_fix_prompt_number','owner_prompt_number'].filter(c=>cs.has(c));
      for(const [from,to] of map)for(const c of cols) {
        if(scope)db.prepare(`UPDATE ${t} SET ${c}=? WHERE ${scope}=? AND ${c}=?`).run(to,project,from);
        else if(cs.has('queue_row_id'))db.prepare(`UPDATE ${t} SET ${c}=? WHERE ${c}=? AND queue_row_id IN (${[...affectedIds].map(()=>'?').join(',')})`).run(to,from,...affectedIds);
      }
    }
    if(names.has('subtasks'))for(const r of db.prepare('SELECT s.id,s.prompt FROM subtasks s JOIN coordinators c ON c.id=s.coordinator_id WHERE c.project=?').all(project)) {
      const prompt=mapReferences(r.prompt,map);if(prompt!==r.prompt)db.prepare('UPDATE subtasks SET prompt=? WHERE id=?').run(prompt,r.id);
    }
    for(const a of plan.state.assignments.filter(a=>a.state==='orphaned'))db.prepare('UPDATE prompt_number_assignments SET canonical_number=NULL WHERE assignment_id=? AND state=\'orphaned\'').run(a.assignment_id);
    for(const m of plan.mapping)db.prepare('UPDATE prompt_number_assignments SET canonical_number=? WHERE assignment_id=?').run(Number(m.to),m.assignmentId);
    rebuildPromptNumberCorrectionMirror(db,project,plan.ledger);
    const audit=reseatPromptNumberAuthorityWithDb(db,{project,newNumber:plan.nextNumber,actor:'operator-authorized-direct-repair-8434',reason:plan.reason});
    // The real allocator is exercised under a savepoint, then rolled back: no test reservation leaks.
    db.exec('SAVEPOINT allocation_probe');
    const allocated=assignPromptNumberWithDb(db,{project,sourceNodeId:'repair-probe',authorityNodeId:plan.state.assignments[0].authority_node_id,requestKey:'repair-probe-8434',minimumNumber:99999,authorityMinimumNumber:99999});
    assert.equal(allocated.canonicalNumber,plan.nextNumber);
    db.exec('ROLLBACK TO allocation_probe; RELEASE allocation_probe');
    beforeCommit(audit);
    return {alreadyApplied:false,nextNumber:plan.nextNumber,corrected:plan.mapping.length,released:plan.state.assignments.filter(a=>a.state==='orphaned').length};
  }).immediate();
}

async function main() {
  const mode=process.argv[2], root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  const dir=resolve(orbitDir,'repairs','coordinator-gap-8434');
  const planPath=resolve(dir,'plan.json');
  if(mode==='prepare') {
    mkdirSync(dir,{recursive:true});assert(!existsSync(planPath),'Plan exists; inspect it before replacing');
    const db=new Database(queueDb);
    const ledger=JSON.parse(readFileSync(resolve(root,'context/prompt-number-corrections.json')));
    const plan=buildPlan(db,ledger);
    await db.backup(resolve(dir,'queue.before.db'),{progress:()=>10000});
    copyFileSync(configPath,resolve(dir,'config.before.json'));
    writeFileSync(planPath,JSON.stringify(plan,null,2));
    writeFileSync(resolve(root,'context/prompt-number-corrections.json'),JSON.stringify(plan.ledger,null,2)+'\n');
    db.close();console.log(JSON.stringify({planPath,nextNumber:plan.nextNumber,mapping:plan.mapping,orphans:plan.state.assignments.length-plan.mapping.length}));return;
  }
  assert.equal(mode,'apply','Usage: prepare | apply');
  const plan=JSON.parse(readFileSync(planPath));
  const cfg=JSON.parse(readFileSync(configPath));
  const published=JSON.parse(readFileSync(resolve(cfg.projects.orbit.path,'context/prompt-number-corrections.json')));
  for(const m of plan.mapping)assert.equal(canonicalizePromptNumberLabel(m.from,published).number,m.to,'Publish durable ledger before applying');
  const db=new Database(queueDb);
  const result=applyPlan(db,plan,{beforeCommit:audit=>mutateConfig(c=>{
    const p=c.projects.orbit;p.nextPromptNumber=audit.newNumber;
    p.promptNumberFloorOverride={active:true,nextPromptNumber:audit.newNumber,actor:audit.actor,reason:audit.reason,reseatedAt:audit.createdAt};
  })});
  db.close();writeFileSync(resolve(dir,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e.message);process.exitCode=1;});
