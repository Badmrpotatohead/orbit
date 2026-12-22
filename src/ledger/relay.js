import { createHash } from 'node:crypto';

// Session cache of authorized statement DTOs only. A restart intentionally
// requires a fresh authenticated sync; neither credentials nor a DB are saved.
export function createLedgerRelay({primaryId,forward,now=()=>new Date()}) {
  const cache=new Map();
  return async (req,args)=>{
    const target=primaryId();
    const identity=createHash('sha256').update(JSON.stringify([req.authorization || null,
      req.tokenEntry || req.cliTokenEntry || null,req.headers || {}])).digest('hex');
    const key=JSON.stringify([target,identity,args]);
    try {
      const params=Object.fromEntries(Object.entries(args).filter(([k,v])=>v!=null && k!=='range' && k!=='detail'));
      const result=await forward(target,args.detail?'orbit_ledger_lines':args.range?'orbit_ledger_project':'orbit_ledger_summary',args.range?{project:args.project,range:args.range}:params,{headers:req.headers});
      if(result.isError)throw new Error('Primary Ledger unavailable');
      const data=JSON.parse(result.content.find(c=>c.type==='text').text);
      if(data.node?.secondary)throw new Error('Primary ownership changed');
      if((data.project || null)!==(args.project || null))throw new Error('Primary returned an incorrect project scope');
      const asOf=now().toISOString();
      const view={...data,node:{secondary:true,stale:false,asOf}};
      // Detail pages are ephemeral: retaining every cursor would rebuild a
      // full month in the secondary server even though each response is bounded.
      if(!args.detail)cache.set(key,view);return view;
    } catch {
      if(cache.has(key))return {...cache.get(key),node:{...cache.get(key).node,stale:true}};
      throw Object.assign(new Error('The primary Ledger is unavailable. Reconnect to read its data.'),{status:503});
    }
  };
}
