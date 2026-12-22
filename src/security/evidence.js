import { scrubSecurity } from './safety.js';
import { createSecurityKnownValueRedactor } from './vault-matcher.js';
import { securityStoreInternals } from './store.js';
import { securityCoverageGaps } from '../modules/security-coverage.js';
import { COMPONENTS,EVIDENCE_SCHEMA,EVIDENCE_MAX_BYTES,digest,verifySecurityEvidence } from './evidence-format.js';

const parse = (value, fallback) => value==null?fallback:JSON.parse(value);
const location = value => {const p=String(value||'').replaceAll('\\','/');return !p||p.startsWith('/')||/^[a-z]:/i.test(p)||p.includes('\0')||p.split('/').some(s=>s==='..')?null:p;};

// Worker-only: allowlist first, redact every string before bounding/serializing/hashing.
export function buildSecurityEvidence({snapshot:s,entries}) {
  const redact=createSecurityKnownValueRedactor(entries);
  const text=(v,max=500)=>v==null?'not recorded':redact(scrubSecurity(String(v))).replace(/(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|etc)\/)[^\s"'<>]*/g,'[host path omitted]').slice(0,max);
  const at=v=>text(v,100);
  const findings=new Map(),coverage=[],projects=[];
  let expectedFindings=0,expectedCoverage=0;
  for(const p of s.projects){
    const result=parse(p.result_json,{});
    const rev=result.sourceRevision;
    const flag=key=>typeof rev?.[key]==='boolean'?rev[key]:'not recorded';
    projects.push({id:text(p.project_id),status:text(p.status),sourceRevision:rev&&typeof rev.commit==='string'?{commit:text(rev.commit),previousCommit:text(rev.previousCommit),dirty:flag('dirty'),mergeCommit:flag('mergeCommit'),initialCommit:flag('initialCommit')}:'not recorded',timeBasis:'scan'});
    for(const f of result.findings||[]){
      expectedFindings++;
      const id=securityStoreInternals.findingIdentity(p.project_id,f);
      if(findings.has(id))throw new Error('Ambiguous finding identity.');
      findings.set(id,{id,project:text(p.project_id),ruleId:text(f.ruleId),severity:text(f.severity),scanner:text(f.scanner),summary:text(f.title),impact:text(f.impact),location:location(redact(f.path)),timeBasis:'scan'});
    }
    const recorded=parse(p.coverage_json,[]);
    expectedCoverage+=recorded.length || 1;
    for(const [i,c] of recorded.entries())coverage.push({id:`coverage:${text(p.project_id)}:${i}`,project:text(p.project_id),scanner:text(c.scanner),version:text(c.metadata?.version||c.metadata?.toolVersion),status:text(c.status),reason:text(c.reason),location:location(redact(c.path)),timeBasis:'scan'});
    if(!recorded.length)coverage.push({id:`coverage:${text(p.project_id)}:unavailable`,project:text(p.project_id),scanner:'not recorded',version:'not recorded',status:'unavailable',reason:'No coverage outcomes recorded.',location:null,timeBasis:'scan'});
  }
  if(findings.size!==expectedFindings)throw new Error('Incomplete observation inventory.');
  const gaps=securityCoverageGaps({scope:parse(s.run.scope_json,{}),projects:s.projects.map(p=>p.project_id)},coverage);
  expectedCoverage+=gaps.length;
  for(const [i,g] of gaps.entries())coverage.push({id:`unavailable:${i}`,project:text(g.project),scanner:text(g.scanner),version:'not recorded',status:'unavailable',reason:text(g.reason),location:null,timeBasis:'scan'});
  const relevant=rows=>rows.filter(r=>findings.has(r.finding_id)&&r.created_at<=s.cutoff);
  const lifecycle=[...relevant(s.events).map(e=>({id:`event:${e.id}`,findingId:e.finding_id,type:text(e.to_state),at:at(e.created_at),timeBasis:e.run_id===s.run.id?'scan':'through export cutoff'})),
    ...relevant(s.triage).map(e=>({id:`triage:${e.id}`,findingId:e.finding_id,type:text(e.kind),at:at(e.created_at),timeBasis:'through export cutoff'})),
    ...relevant(s.marks).map(e=>({id:`mark:${e.id}`,findingId:e.finding_id,type:'marked fixed',at:at(e.created_at),timeBasis:'through export cutoff'})),
    ...relevant(s.rotations).map(e=>({id:`rotation:${e.id}`,findingId:e.finding_id,type:'rotation confirmed',at:at(e.created_at),timeBasis:'through export cutoff'}))];
  const fixes=relevant(s.fixes).map(f=>{
    const payload=parse(f.payload_json,{});
    return {id:text(f.id),findingId:f.finding_id,status:text(f.status),commit:text(payload.commit),createdAt:at(f.created_at),updatedAt:at(f.updated_at),timeBasis:'through export cutoff'};
  });
  const reviews=relevant(s.receipts).map(r=>({id:text(r.id),findingId:r.finding_id,fixId:text(r.preview_id),status:text(r.status),createdAt:at(r.created_at),consumedAt:at(r.consumed_at),timeBasis:'through export cutoff'}));
  const reviewIds=new Set(relevant(s.receipts).map(r=>r.id));
  const outcomes=s.outcomes.filter(o=>reviewIds.has(o.receipt_id)&&o.created_at<=s.cutoff).map(o=>({id:`outcome:${o.id}`,reviewId:text(o.receipt_id),outcome:text(o.outcome),commit:text(o.commit_hash),at:at(o.created_at),timeBasis:'through export cutoff'}));
  const scope=projects.map(p=>p.id).sort(),runId=text(s.run.id),cutoff=at(s.cutoff);
  const sourceCounts={run:1,projects:s.projects.length,observations:expectedFindings,coverage:expectedCoverage,
    lifecycle:[s.events,s.triage,s.marks,s.rotations].reduce((n,rows)=>n+relevant(rows).length,0),fixes:relevant(s.fixes).length,reviews:relevant(s.receipts).length,
    outcomes:s.outcomes.filter(o=>reviewIds.has(o.receipt_id)&&o.created_at<=s.cutoff).length,limitations:1};
  const data={run:{id:runId,baselineId:text(s.run.baseline_id),kind:text(s.run.kind),status:text(s.run.status),createdAt:at(s.run.created_at),startedAt:at(s.run.started_at),finishedAt:at(s.run.finished_at),cutoff,scope,engineRevision:text(parse(s.run.scope_json,{}).engineRevision),error:text(s.run.error),timeBasis:'scan'},
    projects,observations:[...findings.values()].sort((a,b)=>a.id.localeCompare(b.id)),coverage,lifecycle,fixes,reviews,outcomes,
    limitations:{unavailable:['Scanner versions without recorded coverage metadata: not recorded','Source revisions not retained in scan results: not recorded','Historical fix/triage snapshots: not recorded'],
      omissions:['Raw source, snippets, patches, logs, details, remediation, actor/reason text, provider configuration, plan bodies and credential artifacts excluded by allowlist','Locations outside repository-relative scope omitted','Lifecycle and fix state describe records through export cutoff; not historical scan-time state'],unsigned:true}};
  const records=COMPONENTS.map(id=>({id,payload:JSON.stringify(redact(data[id]))}));
  const pkg={schema:EVIDENCE_SCHEMA,manifest:{runId,scope,cutoff,components:records.map(r=>({id:r.id,bytes:Buffer.byteLength(r.payload),sha256:digest(r.payload)})),
    inventory:Object.fromEntries(COMPONENTS.map(id=>{const count=Array.isArray(data[id])?data[id].length:1;return [id,{expected:sourceCounts[id],included:count}];}))},records};
  verifySecurityEvidence(pkg);
  const json=JSON.stringify(pkg);
  // Structural labels must remain strict v1. A known secret colliding with a
  // label/hash cannot be rewritten without invalidating the package: refuse.
  if(JSON.stringify(redact(pkg))!==json)throw Object.assign(new Error('Required evidence redaction could not preserve the schema.'),{code:'evidence_redaction_unavailable',status:503});
  if(Buffer.byteLength(json)>EVIDENCE_MAX_BYTES)throw Object.assign(new Error('Complete evidence exceeds delivery size policy.'),{code:'evidence_too_large',status:413});
  return json;
}
