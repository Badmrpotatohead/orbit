import { safeMinor } from './money.js';
import { MONETARY_EVIDENCE } from './actual.js';

// One deliberately small DTO, shared by runtime and direct store imports.
export function safeEvidence(input) {
  const row={...input};
  if(row.financial_evidence!=null) {
    const fields=['contract','connection_id','identity','provider','accountRef','externalCampaignRef','marketingCampaignId','component',
      'reportingDay','accountTimezone','periodStart','periodEndExclusive','currency','currencyExponent','amountMinor','provenance',
      'classification','status','observedAt','sourceUpdatedAt','snapshotRevision','revision','evidence','reconciliation'];
    const evidenceFields=['kind','monetaryField','sourceUnit','sourceAmount','rounding','roundingAdjustmentMicros','settlement'];
    let f=row.financial_evidence;
    if(typeof f==='string')f=JSON.parse(f);
    if(!f || Object.keys(f).some(k=>!fields.includes(k)) || !f.evidence || Object.keys(f.evidence).some(k=>!evidenceFields.includes(k)) ||
      Buffer.byteLength(JSON.stringify(f))>4096 || Object.entries(f).some(([k,v])=>k!=='evidence' && v!==null && !['string','number'].includes(typeof v)) ||
      Object.values(f).some(v=>typeof v==='string' && v.length>1000) ||
      Object.values(f.evidence).some(v=>typeof v!=='string' || v.length>200))throw new Error('Invalid retained financial evidence');
    row.financial_evidence=Object.fromEntries(fields.filter(k=>f[k]!==undefined).map(k=>[k,k==='evidence'?Object.fromEntries(evidenceFields.filter(key=>f.evidence[key]!==undefined).map(key=>[key,f.evidence[key]])):f[k]]));
  }
  if(row.monetary_evidence!=null && !MONETARY_EVIDENCE.includes(row.monetary_evidence))throw new Error('Invalid monetary evidence');
  if(row.quantity!=null) {
    const quantity=String(row.quantity);
    if(!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(quantity) || !Number.isFinite(Number(quantity)) || !row.unit)
      throw new Error('Invalid metered quantity or unit');
    row.quantity=quantity;
  }
  if(row.unit!=null && (typeof row.unit!=='string' || !/^[\w ./%-]{1,80}$/.test(row.unit)))throw new Error('Invalid quantity unit');
  if(row.line_evidence!==undefined) {
    if(!Array.isArray(row.line_evidence))throw new Error('Invalid line evidence');
    const ids=new Set();
    row.line_evidence=row.line_evidence.map(line=>{
      if(typeof line.id!=='string' || !line.id || ids.has(line.id) || typeof line.currency!=='string' ||
        line.currency.toUpperCase()!==row.currency)throw new Error('Invalid line identity or currency');
      ids.add(line.id);safeMinor(line.amount_minor);
      const clean={};
      for(const field of ['id','price','product','project','amount_minor','currency']) {
        if(line[field]!=null && field!=='amount_minor' && typeof line[field]!=='string')throw new Error('Invalid line evidence field');
        if(line[field]!==undefined)clean[field]=line[field];
      }
      return clean;
    });
  }
  if(row.allocation?.basis==='vendor' && row.allocation.projects?.length>1) {
    const weights=new Map();
    for(const line of row.line_evidence || []) {
      if(!line.project || line.amount_minor<0)throw new Error('Vendor split requires resolved positive line amounts');
      weights.set(line.project,(weights.get(line.project)||0n)+BigInt(line.amount_minor));
    }
    if(weights.size!==row.allocation.projects.length || row.allocation.projects.some(p=>
      weights.get(p.project)!==BigInt(safeMinor(p.weight))))throw new Error('Vendor split must match complete line evidence');
    const total=[...weights.values()].reduce((n,value)=>n+value,0n);
    if(['charge','revenue'].includes(row.kind) && total!==BigInt(safeMinor(row.amount_minor)))
      throw new Error('Vendor charge or revenue split must match the complete monetary amount');
  }
  return row;
}
