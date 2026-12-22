import { authorizeLedger, ledgerHttpAuthorization } from '../ledger/authorization.js';
import { createPrimaryLedgerService } from '../ledger/service.js';

export function mountLedgerRoutes(app,{service,requireAuthority,projects,isPrimary=()=>true,relaySummary=null}) {
  if (typeof requireAuthority!=='function') throw new Error('Ledger requires the existing authentication guard.');
  const ledger=createPrimaryLedgerService({service,isPrimary,relaySummary:relaySummary || (()=>{throw Object.assign(new Error('Primary Ledger unavailable'),{status:503});})});
  app.get('/api/ledger/credentials',requireAuthority,async(req,res)=>{
    try {
      const auth=ledgerHttpAuthorization(req);authorizeLedger(auth,null,projects());
      if(auth.authority!=='operator')throw Object.assign(new Error('Operator authority required'),{status:403});
      res.set('Cache-Control','no-store').json({candidates:await ledger.credentials()});
    } catch(error) {res.status(error.status || 503).json({error:error.status ? error.message : 'Vault metadata is unavailable. Open Vault, then refresh the key list.'});}
  });
  app.get('/api/ledger/summary',requireAuthority,async (req,res)=>{
    try {
      const project=req.query.project || null;
      authorizeLedger(ledgerHttpAuthorization(req),project,projects());
      const range = req.query.from || req.query.to ? [req.query.from,req.query.to] : null;
      const args={month:req.query.month || new Date().toISOString().slice(0,7),project,range,day:req.query.day || null};
      res.type('json').send(await ledger.summaryJson(args,req));
    } catch(error) {res.status(error.status || 500).json({error:error.status ? error.message : 'Ledger could not read the recorded spending. Try again.'});}
  });
  app.get('/api/ledger/lines',requireAuthority,async(req,res)=>{
    try {
      const project=req.query.project || null;
      authorizeLedger(ledgerHttpAuthorization(req),project,projects());
      const args={month:req.query.month,project,source_id:req.query.source_id || null,internal:req.query.internal==='true',
        currency:req.query.currency || null,basis:req.query.basis || null,projection:req.query.projection || 'source',after:req.query.after || 0,limit:Number(req.query.limit || 200)};
      res.type('json').send(await ledger.linesJson(args,req));
    } catch(error) {res.status(error.status || 500).json({error:error.status?error.message:'Ledger could not read this page of source records.'});}
  });
  app.get('/api/ledger/renewals',requireAuthority,async(req,res)=>{
    try {
      const project=req.query.project || null;authorizeLedger(ledgerHttpAuthorization(req),project,projects());
      const rows=await ledger.renewals(14,project,req);
      const through=new Date();through.setUTCDate(through.getUTCDate()+14);
      res.json(rows.filter(r=>(!project || r.project===project) && r.next_renewal<=through.toISOString().slice(0,10)));
    } catch(error) {res.status(error.status || 503).json({error:error.status===403 || error.status===404 ? error.message : 'Renewals are unavailable from the primary Ledger.'});}
  });
  app.post('/api/ledger/manage',requireAuthority,async(req,res)=>{
    try {
      const auth=ledgerHttpAuthorization(req);authorizeLedger(auth,null,projects());
      if(auth.authority!=='operator')throw Object.assign(new Error('Operator authority required'),{status:403});
      if(!isPrimary())throw Object.assign(new Error('Open Ledger on the primary node to make changes.'),{status:409});
      res.json(await ledger.manage(req.body?.action,req.body?.input));
    } catch(error) {res.status(error.status || 400).json({error:error.status ? error.message : 'Ledger could not apply the change. Check the fields and source status.'});}
  });
}
