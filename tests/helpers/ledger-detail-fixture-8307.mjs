// The small design fixtures exercise detail rendering by combining the new
// summary with one bounded page per month. Production never hydrates a month.
import assert from 'node:assert/strict';
export function ledgerDetailFixture(service,args) {
  const data=service.summary(args),out={...data};delete out.aggregates;
  const pages=new Map(data.months.map(m=>{const page=service.lines({month:m.month,project:args.project});assert.equal(page.next,null,'detail fixture must fit one bounded page');return [m.month,page.lines];}));
  out.lines=pages.get(args.month) || [];out.unallocated=out.lines.filter(l=>l.project==='Unallocated');
  out.months=data.months.map(m=>({...m,lines:pages.get(m.month)}));
  out.sources=data.sources.map(s=>({...s,periods:s.periods.map(p=>({...p,lines:(pages.get(p.period) || []).filter(l=>l.source_id===s.id)}))}));
  return out;
}
