import { getLedgerVendors,LEDGER_METRIC_VERSION } from '../mcp-registry.js';

export const METRIC_VERSION = LEDGER_METRIC_VERSION;
export function approvedMetric(vendor, service, name, version) {
  const manifest=getLedgerVendors().find(v=>v.id===vendor);
  const metrics=vendor==='fixture' && service==='hosting'?['requests']:manifest?.metrics?.[service] || [];
  return version === (manifest?.metricVersion || METRIC_VERSION) && metrics.includes(name);
}
export function metricAllocation(db, entry, rule) {
  const fail = reason => ({...rule,complete:false,reason});
  const persisted=rule.id && db.prepare("SELECT * FROM ledger_allocation_rules WHERE id=? AND basis='metric'").get(rule.id);
  if (!persisted || persisted.vendor!==entry.vendor || (persisted.service && persisted.service!==entry.service) ||
    (persisted.vendor_resource_id && persisted.vendor_resource_id!==entry.vendor_resource_id) ||
    (persisted.date_start && persisted.date_start>entry.period_start) || (persisted.date_end && persisted.date_end<=entry.period_start))
    return fail('Metric coverage requires a persisted rule and source evidence');
  rule={...persisted,projects:JSON.parse(persisted.projects)};
  if (!approvedMetric(entry.vendor,entry.service,rule.metric_name,rule.metric_version)) return fail('Metric or version is not approved for this service by the vendor manifest');
  const projects = rule.projects.map(project => ({project:typeof project === 'string' ? project : project.project}));
  for (const item of projects) {
    const metric = db.prepare(`SELECT * FROM ledger_metrics WHERE source_id=? AND service=? AND name=? AND version=? AND project=?
      AND period_start=? AND period_end=?`).get(entry.source_id,entry.service,rule.metric_name,rule.metric_version,item.project,entry.period_start,entry.period_end);
    if (!metric || metric.status !== 'complete' || !Number.isSafeInteger(metric.value) || metric.value < 0)
      return fail(`Metric coverage incomplete or query failed for ${item.project}; Not assigned`);
    item.weight=metric.value;
  }
  return {...rule,complete:true,projects};
}

export function seedProjectMap(store, settings, neonEntries=[]) {
  const insert=store.db.prepare(`INSERT OR IGNORE INTO ledger_project_map(vendor,vendor_resource_id,orbit_project,confidence) VALUES(?,?,?,'setting')`);
  return store.db.transaction(()=>{
    let changed=0;
    for (const [project,config] of Object.entries(settings)) {
      for (const [vendor,value] of [['vercel',config.vercelProjectId],['railway',config.railwayProjectId],
        ['github',config.githubRepo || config.github?.repo || config.repo],['neon',config.neonProjectName]]) {
        if (typeof value === 'string' && value.trim()) changed+=insert.run(vendor,vendor==='github'?value.trim().toLowerCase():value.trim(),project).changes;
      }
      const names=new Set(neonEntries.filter(e=>e.vendor_resource_name===config.neonProjectName &&
        (!config.neonOrgId || e.vendor_resource_id.startsWith(`${config.neonOrgId}/`))).map(e=>e.vendor_resource_id));
      if(names.size===1)changed+=insert.run('neon',[...names][0],project).changes;
    }
    if(changed) {
      let cursor=0;
      for(;;) {
        const page=store.db.prepare('SELECT id FROM ledger_entries WHERE id>? ORDER BY id LIMIT 100').all(cursor);
        if(!page.length)break;
        for(const entry of page)store.replaceAllocations(entry.id);
        cursor=page.at(-1).id;
      }
      store.refresh();
    }
    return changed;
  }).immediate();
}
