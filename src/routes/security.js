import express from 'express';
import { createSecurityStore } from '../security/store.js';
import { scanProject } from '../security/scanners.js';
import { createSecurityService } from '../security/service.js';
import { scrubSecurity } from '../security/safety.js';
import { resolveNativeSecurityFixAuthority } from '../security/fixes.js';
import { assertSecurityHttpAuthority } from '../security/http-authority.js';

// Security is a desktop-local surface. Never silently replace this guard with allow-all.
export function mountSecurityRoutes(app, { getDb, resolveProject, getConfig, requireLocalhost, queueFix, getQueueRow, findQueuedFix, approveQueueRow, pauseProject, getKnownSecrets,
  account, broadcast, getFullRunner, cancelQueueRun, service: injectedService = null, startScheduler = true, toolchain = null } = {}) {
  if (!app || typeof requireLocalhost !== 'function') throw new Error('Security routes require the application and a real locality/authentication guard.');
  let service=injectedService;
  let store = null;
  function getStore() { getService(); if (!store) throw Object.assign(new Error('Security records are unavailable.'), {status:503}); return store; }
  function getService() {
    if(service) return service;
    store = createSecurityStore(getDb());
    service=createSecurityService({queueDb:getDb(),store,scanProject,resolveProject,getProjects:()=>getConfig().projects,getKnownSecrets,toolchain,
      queueFix,getQueueRow,findQueuedFix,approveQueueRow,pauseProject,getFullRunner,cancelQueueRun,getReadiness:input=>account.readiness(input),getFallbackReadiness:input=>account.fallbackReadiness?.(input) ?? {available:false,configured:false},callModel:input=>account.call(input),broadcast,getSpend:()=>{
        try {
          const date=new Date(); const since=Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),1);
          const row=getDb().prepare("SELECT count(*) AS calls, coalesce(sum(cost_usd),0) AS usd, sum(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unknownCosts FROM api_usage WHERE call_type = 'security_scan' AND ts >= ?").get(since);
          return {available:true,...row,usd:row.unknownCosts ? null : row.usd,unknownCosts:row.unknownCosts || 0,since:new Date(since).toISOString()};
        } catch { return {available:false}; }
      }});
    service.recoverInterrupted();
    if(startScheduler)service.startScheduler();
    return service;
  }
  function sendSecurityError(error,res) {
    const status=Number(error.status)||({BASELINE_SCOPE_MISMATCH:409,VERSION_CONFLICT:409,LATE_RUN_RESULT:409}[error.code])||(error.type==='entity.too.large'?413:500);
    res.status(status>=400&&status<600?status:500).json({error:status>=500?'Security could not complete this action. Your saved findings were kept.':scrubSecurity(error.message),code:error.code || 'security_action_failed'});
  }
  const securityRequestGuard=(req,res,next)=>{
    if(['GET','HEAD','OPTIONS'].includes(req.method))return next();
    if(req.headers.origin) {
      try { if(new URL(req.headers.origin).host!==req.headers.host)return res.status(403).json({error:'Security actions must come from this Orbit window.',code:'origin_mismatch'}); }
      catch { return res.status(403).json({error:'Invalid request origin.',code:'origin_mismatch'}); }
    }
    if(!req.is('application/json'))return res.status(415).json({error:'Security actions require JSON.',code:'json_required'});
    next();
  };
  const securityJsonParserImpl=express.json({limit:'32kb',strict:true});
  const securityJsonParser=(req,res,next)=>securityJsonParserImpl(req,res,error=>error?sendSecurityError(error,res):next());
  const wrap=fn=>async(req,res)=>{try{assertSecurityHttpAuthority(req,getDb);await fn(req,res,getService());}catch(error){sendSecurityError(error,res);}};
  function gateNativeSecurityFix(id, res) {
    if (resolveNativeSecurityFixAuthority(getDb(), id ? getStore().getFix(id) : null).allowed) return true;
    res.status(403).json({ code:'automated_approval_not_permitted', error:'Confirm this exact staged fix in Orbit desktop using native confirmation.' });
    return false;
  }
  app.get('/api/security/readiness',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>res.json({deterministic:true,tools:toolchain ? await toolchain.list() : [],deep:await account.readiness(req.query),deepFallback:await (account.fallbackReadiness?.(req.query) ?? {available:false,configured:false})})));
  app.get('/api/security/tools',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>res.json({tools:toolchain ? await toolchain.list() : []})));
  app.post('/api/security/tools/:tool/install',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>{
    if(!toolchain)throw Object.assign(new Error('Managed scanning tools are unavailable.'),{status:503});
    if(Object.keys(req.body).length)return res.status(400).json({error:'Install accepts no options; this Orbit build chooses the pinned version.'});
    res.json({tool:await toolchain.install(req.params.tool)});
  }));
  app.post('/api/security/tools/:tool/update',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>{
    if(!toolchain)throw Object.assign(new Error('Managed scanning tools are unavailable.'),{status:503});
    if(Object.keys(req.body).length)return res.status(400).json({error:'Update accepts no version; this Orbit build chooses the pinned version.'});
    res.json({tool:await toolchain.update(req.params.tool)});
  }));
  app.delete('/api/security/tools/:tool',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>{
    if(!toolchain)throw Object.assign(new Error('Managed scanning tools are unavailable.'),{status:503});
    if(Object.keys(req.body).some(key=>key!=='version'))return res.status(400).json({error:'Remove accepts only the displayed managed version.'});
    res.json({tool:await toolchain.remove(req.params.tool,req.body.version)});
  }));
  app.patch('/api/security/preferences',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({preferences:s.updatePreferences(req.body)})));
  app.patch('/api/security/projects/:project/cost-policy',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({costPolicy:await s.updateCostPolicy(req.params.project,req.body)})));
  app.get('/api/security/cost-watch',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json(await s.costWatch({projects:req.query.project?[String(req.query.project)]:null}))));
  app.patch('/api/security/projects/:project/cost-watch',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({settings:await s.updateCostWatchSettings(req.params.project,req.body)})));
  app.post('/api/security/cost-watch/check',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    if(Object.keys(req.body).some(key=>key!=='projects'))return res.status(400).json({error:'Check now accepts only registered project selections.'});
    res.json(await s.checkCostWatchNow({projects:req.body.projects}));
  }));
  app.get('/api/security/dashboard',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json(scrubSecurity(await s.dashboard()))));
  app.get('/api/security/notifications',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>res.json({notifications:getStore().listSecurityNotifications({after:Number(req.query.after)})})));
  app.get('/api/security/checklist',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>{
    const level=Number(req.query.level || 1);
    if(![1,2,3].includes(level))return res.status(400).json({error:'Choose checklist level 1, 2, or 3.'});
    res.json(getStore().getChecklist({baselineId:req.query.baselineId,projectId:req.query.project,level}));
  }));
  app.post('/api/security/checklist/assessments',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res)=>{
    const allowed=new Set(['baselineId','project','controlId','status','evidence','expectedVersion']);
    if(!req.body || Object.keys(req.body).some(key=>!allowed.has(key)))return res.status(400).json({error:'Submit one checklist review with its current version.'});
    res.json({assessment:getStore().recordChecklistAssessment({...req.body,projectId:req.body.project},{actor:'operator'})});
  }));
  app.post('/api/security/runs',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    const allowed=new Set(['projects','profile','model','provider','baselineId','baselinePolicy','baselineReason','breadth','budget','confirmed']);
    if(!req.body || Array.isArray(req.body) || Object.keys(req.body).some(key=>!allowed.has(key)))return res.status(400).json({error:'Choose projects and a supported audit profile.',code:'invalid_run_request'});
    res.status(202).json({run:await s.start(req.body)});
  }));
  app.get('/api/security/runs/:id',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json(s.runResults(req.params.id))));
  app.get('/api/security/runs/:id/reports/:name',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    const content=await s.fullArtifact(req.params.id,req.params.name);
    res.set('Cache-Control','no-store');res.set('Content-Disposition',`attachment; filename="${req.params.name}"`);
    res.type('text/plain').send(content);
  }));
  app.get('/api/security/runs/:id/evidence',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    const controller=new AbortController();
    const abort=()=>{if(!res.writableFinished)controller.abort();};
    res.on('close',abort);
    try {
      const bytes=await s.exportEvidence(req.params.id,{signal:controller.signal});
      if(controller.signal.aborted)return;
      res.set('Content-Type','application/json; charset=utf-8');
      res.set('Content-Disposition','attachment; filename="orbit-security-evidence.json"');
      res.set('Cache-Control','no-store');res.set('Content-Length',String(bytes.length));res.send(bytes);
    } finally {res.off('close',abort);}
  }));
  app.post('/api/security/runs/:id/cancel',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({run:await s.cancel(req.params.id)})));
  app.get('/api/security/findings/:id',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({finding:s.finding(req.params.id)})));
  app.post('/api/security/findings/:id/triage',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    const allowed=new Set(['kind','reason','notes','returnAt','suppressPattern']);
    if(!req.body || Array.isArray(req.body) || Object.keys(req.body).some(key=>!allowed.has(key)) || (Object.hasOwn(req.body,'suppressPattern') && typeof req.body.suppressPattern!=='boolean')) return res.status(400).json({error:'Review one finding; future matching must be an explicit boolean choice.'});
    res.json({finding:s.triage(req.params.id,req.body)});
  }));
  app.post('/api/security/findings/:id/suppression/disable',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    if(!req.body || Array.isArray(req.body) || Object.keys(req.body).length) return res.status(400).json({error:'Disable only the displayed finding’s future-match policy.'});
    res.json({finding:s.disablePatternSuppression(req.params.id)});
  }));
  app.post('/api/security/findings/:id/restore',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({finding:s.restore(req.params.id)})));
  app.post('/api/security/findings/:id/mark-fixed',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({finding:s.markFixed(req.params.id)})));
  app.post('/api/security/findings/:id/rotation',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({finding:s.rotation(req.params.id)})));
  app.post('/api/security/findings/:id/verify',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.status(202).json({run:await s.verify(req.params.id)})));
  app.post('/api/security/findings/:id/fix-preview',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({fix:await s.fixes.preview(req.params.id)})));
  app.get('/api/security/fixes/:id',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({fix:await s.fixes.get(req.params.id)})));
  app.post('/api/security/fixes/:id/prepare-native-approval',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    res.json(await s.fixes.stage(req.params.id,{previewHash:req.body.previewHash}));
  }));
  app.post('/api/security/fixes/:id/approve',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    if(!gateNativeSecurityFix(req.params.id,res))return;
    if(Object.keys(req.body).some(k=>k!=='previewHash'))return res.status(400).json({error:'Approve one unchanged preview at a time.',code:'individual_approval_required'});
    res.json({fix:await s.fixes.approve(req.params.id,{previewHash:req.body.previewHash,actor:'operator'})});
  }));
  app.post('/api/security/plans',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.status(201).json({plan:s.createPlan(req.body)})));
  app.get('/api/security/plans/:id',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({plan:s.getPlan(req.params.id)})));
  app.post('/api/security/plans/:id/start',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({plan:s.startCampaign(req.params.id)})));
  app.post('/api/security/plans/:id/pause',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json({plan:s.pauseCampaign(req.params.id)})));
  app.get('/api/security/plans/:id/steps/:step',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json(await s.campaignStep(req.params.id,req.params.step))));
  app.post('/api/security/plans/:id/steps/:step/preview',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    if(Object.keys(req.body).length)return res.status(400).json({error:'Preview one existing campaign step.'});
    res.json(await s.previewCampaignStep(req.params.id,req.params.step));
  }));
  app.post('/api/security/plans/:id/steps/:step/approve',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    const plan=getStore().getPlan(req.params.id);
    const step=(plan?.phases || []).flatMap(phase=>phase.steps || []).find(item=>Number(item.n)===Number(req.params.step));
    if(!gateNativeSecurityFix(step?.fixId,res))return;
    if(Object.keys(req.body).some(key=>key!=='previewHash') || typeof req.body.previewHash!=='string' || !req.body.previewHash)return res.status(400).json({error:'Approve one reviewed campaign preview with its unchanged hash.',code:'individual_approval_required'});
    res.json(await s.approveCampaignStep(req.params.id,req.params.step,{previewHash:req.body.previewHash,actor:'operator'}));
  }));
  app.post('/api/security/plans/:id/steps/:step/prepare-native-approval',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    const step=await s.campaignStep(req.params.id,req.params.step);
    const staged=await s.fixes.stage(step.step.fixId,{previewHash:req.body.previewHash});
    res.json({...staged,planId:req.params.id,stepId:Number(req.params.step)});
  }));
  app.post('/api/security/plans/:id/steps/:step/verify',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    if(Object.keys(req.body).length)return res.status(400).json({error:'Verify one existing campaign step.'});
    res.status(202).json(await s.verifyCampaignStep(req.params.id,req.params.step));
  }));
  app.post('/api/security/plans/:id/steps/:step/rotation',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    if(Object.keys(req.body).length)return res.status(400).json({error:'Confirm the displayed credential rotation step.'});
    res.json(await s.confirmCampaignRotation(req.params.id,req.params.step));
  }));
  app.get('/api/security/plans/:id/export',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.type('text/markdown').set('Content-Disposition','attachment; filename="orbit-security-fix-plan.md"').send(await s.exportPlan(req.params.id))));
  app.get('/api/security/trends',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.json(s.trends())));
  app.post('/api/security/schedules',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>res.status(201).json({schedule:await s.schedule(req.body)})));
  app.patch('/api/security/schedules/:id',requireLocalhost,securityRequestGuard,securityJsonParser,wrap(async(req,res,s)=>{
    if(typeof req.body.enabled!=='boolean'||Object.keys(req.body).some(k=>k!=='enabled'))return res.status(400).json({error:'Set enabled to true or false.'});
    res.json({schedule:s.updateSchedule(req.params.id,{enabled:req.body.enabled})});
  }));
  // getDb is initialized before production routes mount; tests may inject their own service.
  if(startScheduler)getService();
  // The MCP Security tools use this same service, store, and readiness adapter.
  return {getService,getStore,getProjects:()=>getConfig?.()?.projects || {},readiness:input=>account.readiness(input),toolReadiness:async()=>toolchain ? (await toolchain.list()).map(({tool,status,version,pinnedVersion,source})=>({tool,status,version,pinnedVersion,source})) : [],dispose:()=>service?.dispose()};
}
