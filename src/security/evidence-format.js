import { createHash } from 'node:crypto';

export const EVIDENCE_SCHEMA = 'orbit-security-evidence/v1';
// Existing Security file policy (readSecurityFile), applied to complete delivery.
export const EVIDENCE_MAX_BYTES = 2_000_000;
export const COMPONENTS = ['run','projects','observations','coverage','lifecycle','fixes','reviews','outcomes','limitations'];
export const digest = text => createHash('sha256').update(text,'utf8').digest('hex');
const fail = () => { throw new Error('Invalid or inconsistent Security evidence package.'); };
const object = v => v && typeof v==='object' && !Array.isArray(v);
const keys = (v, expected) => { if(!object(v)||Object.keys(v).sort().join('|')!==[...expected].sort().join('|'))fail(); };
const string = v => { if(typeof v!=='string'||!v.length)fail(); };
const unique = (items, field='id') => { const ids=items.map(v=>v[field]);ids.forEach(string);if(new Set(ids).size!==ids.length)fail(); };
const shapes = {
  projects:['id','status','sourceRevision','timeBasis'],
  observations:['id','project','ruleId','severity','scanner','summary','impact','location','timeBasis'],
  coverage:['id','project','scanner','version','status','reason','location','timeBasis'],
  lifecycle:['id','findingId','type','at','timeBasis'],
  fixes:['id','findingId','status','commit','createdAt','updatedAt','timeBasis'],
  reviews:['id','findingId','fixId','status','createdAt','consumedAt','timeBasis'],
  outcomes:['id','reviewId','outcome','commit','at','timeBasis'],
};

/** Offline consistency only: never executes payloads or authenticates a producer. */
export function verifySecurityEvidence(input) {
  const pkg=typeof input==='string'?JSON.parse(input):input;
  if(typeof input==='string' && input.trim()!==JSON.stringify(pkg))fail();
  keys(pkg,['schema','manifest','records']);if(pkg.schema!==EVIDENCE_SCHEMA)fail();
  const m=pkg.manifest;keys(m,['runId','scope','cutoff','components','inventory']);
  string(m.runId);string(m.cutoff);if(!Number.isFinite(Date.parse(m.cutoff)))fail();
  if(!Array.isArray(m.scope)||!m.scope.length||new Set(m.scope).size!==m.scope.length)fail();m.scope.forEach(string);
  if(!Array.isArray(m.components)||!Array.isArray(pkg.records)||m.components.length!==COMPONENTS.length||pkg.records.length!==COMPONENTS.length)fail();
  unique(m.components);unique(pkg.records);keys(m.inventory,COMPONENTS);
  const data={};
  for(const c of m.components){
    keys(c,['id','bytes','sha256']);if(!COMPONENTS.includes(c.id)||!Number.isSafeInteger(c.bytes)||c.bytes<0||!/^[a-f0-9]{64}$/.test(c.sha256))fail();
    const r=pkg.records.find(r=>r.id===c.id);keys(r,['id','payload']);if(typeof r.payload!=='string'||Buffer.byteLength(r.payload,'utf8')!==c.bytes||digest(r.payload)!==c.sha256)fail();
    data[c.id]=JSON.parse(r.payload);if(JSON.stringify(data[c.id])!==r.payload)fail();
    const n=m.inventory[c.id];keys(n,['expected','included']);if(!Number.isSafeInteger(n.expected)||n.expected<0||n.expected!==n.included||n.included!==(Array.isArray(data[c.id])?data[c.id].length:1))fail();
  }
  keys(data.run,['id','baselineId','kind','status','createdAt','startedAt','finishedAt','cutoff','scope','engineRevision','error','timeBasis']);
  const run=data.run;if(run.id!==m.runId||run.cutoff!==m.cutoff||JSON.stringify(run.scope)!==JSON.stringify(m.scope)||!['completed','partial','failed','cancelled'].includes(run.status)||run.timeBasis!=='scan')fail();
  for(const [key,value] of Object.entries(run))if(key!=='scope'&&typeof value!=='string')fail();
  for(const [component,shape] of Object.entries(shapes)){
    const list=data[component];if(!Array.isArray(list))fail();unique(list);
    for(const row of list){keys(row,shape);for(const [key,value] of Object.entries(row)){
      if(key==='sourceRevision')continue;
      if(key==='location') {if(value!==null&&(typeof value!=='string'||value.startsWith('/')||/^[A-Za-z]:/.test(value)||value.includes('\0')||value.split('/').includes('..')))fail();}
      else if(typeof value!=='string')fail();
    }}
  }
  if(JSON.stringify(data.projects.map(p=>p.id).sort())!==JSON.stringify([...m.scope].sort()))fail();
  const findings=new Set(data.observations.map(f=>f.id));
  for(const f of data.observations){if(!m.scope.includes(f.project)||!['urgent','important','smaller'].includes(f.severity)||f.timeBasis!=='scan')fail();}
  for(const c of data.coverage){if(!m.scope.includes(c.project)||!['scanned','partial','gap','not_applicable','unavailable','failed'].includes(c.status)||c.timeBasis!=='scan')fail();}
  for(const p of data.projects){if(p.timeBasis!=='scan'||!['pending','running','completed','partial','cancelled','failed'].includes(p.status))fail();if(p.sourceRevision!=='not recorded'){keys(p.sourceRevision,['commit','previousCommit','dirty','mergeCommit','initialCommit']);if(typeof p.sourceRevision.commit!=='string'||typeof p.sourceRevision.previousCommit!=='string'||['dirty','mergeCommit','initialCommit'].some(k=>typeof p.sourceRevision[k]!=='boolean'&&p.sourceRevision[k]!=='not recorded'))fail();}}
  for(const e of data.lifecycle){if(!findings.has(e.findingId)||!['scan','through export cutoff'].includes(e.timeBasis)||!Number.isFinite(Date.parse(e.at))||e.at>m.cutoff)fail();}
  for(const f of data.fixes){if(!findings.has(f.findingId)||f.timeBasis!=='through export cutoff'||f.updatedAt>m.cutoff)fail();}
  for(const r of data.reviews){if(!findings.has(r.findingId)||r.timeBasis!=='through export cutoff'||r.createdAt>m.cutoff||(r.consumedAt!=='not recorded'&&r.consumedAt>m.cutoff))fail();}
  const reviews=new Set(data.reviews.map(r=>r.id));
  for(const o of data.outcomes){if(!reviews.has(o.reviewId)||!Number.isFinite(Date.parse(o.at))||o.at>m.cutoff||o.timeBasis!=='through export cutoff')fail();}
  keys(data.limitations,['unavailable','omissions','unsigned']);if(data.limitations.unsigned!==true||!Array.isArray(data.limitations.unavailable)||!Array.isArray(data.limitations.omissions))fail();[...data.limitations.unavailable,...data.limitations.omissions].forEach(string);
  const statuses=data.coverage.reduce((a,c)=>(a[c.status]=(a[c.status]||0)+1,a),{});
  return {packageIntegrity:'verified',declaredExportCompleteness:'verified',scanCoverage:{runStatus:run.status,checks:statuses},
    authenticity:'not authenticated; unsigned package',sourceCompleteness:'not independently provable',
    message:'Package integrity verified. Scan coverage is reported separately. This package is not independently signed.'};
}
