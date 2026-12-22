import { createSecurityFixService, resolveNativeSecurityFixAuthority } from './fixes.js';
import { runDeepSecurityScan } from './deep.js';
import { fullAuditOptions, fullAuditReadiness, prepareFullAudit, fullAuditPrompt, ingestFullAudit, FULL_ARTIFACTS } from './full.js';
import { execGitInWorker } from '../git-executor.js';
import { readSecurityFile } from './safety.js';
import { scanSecurityIntroductions } from './ambient.js';
import { scrubSecurity, securityActor, securityError } from './safety.js';
import { getChecklistForFinding } from './checklist.js';
import { createSecurityKnownValueRedactor, loadSecurityKnownSecrets } from './vault-matcher.js';
import { securityCoverageGaps, withholdSecuritySourceEvidence } from '../modules/security-coverage.js';
import { recurrenceCount } from './patches.js';
import { scanCostAutomationRepository } from './cost-automation.js';
import { checkCostWatchProvider, costWatchCredentialLabels } from './cost-watch.js';
import { serializeResponseJsonOffThread } from '../response-json-worker-client.js';
const TERMINAL = new Set(['completed','partial','cancelled','failed']);
const OPEN = new Set(['open','regressed','marked-resolved']);
const WEEK = 7 * 24 * 60 * 60 * 1000;
const EXPORT_PREVIEW_LIMIT = 100;

export function securityFindingDto(f, options = {}) {
  // `map(securityFindingDto)` supplies an index as the second argument; only
  // an explicit clock object is accepted to keep age calculations injectable.
  const clock = options && typeof options === 'object' && typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const nowMs = Date.parse(clock());
  const baselineId=f.baselineId || f.baseline_id || f.series?.[0]?.baseline_id;
  const selectedSeries=f.series?.find(item=>item.baseline_id===baselineId) || f.series?.[0];
  const firstSeenAt=f.firstSeenAt || f.first_seen_at || selectedSeries?.first_seen_at || f.created_at;
  const lastSeenAt=f.lastSeenAt || f.last_seen_at || selectedSeries?.last_seen_at || f.updated_at;
  const storedDwell=Number(f.dwellMs ?? f.dwell_ms ?? selectedSeries?.dwell_ms ?? 0);
  const openSince=f.openSince || f.open_since || selectedSeries?.open_since || null;
  const ongoing= openSince && Number.isFinite(Date.parse(openSince)) && Number.isFinite(nowMs) ? Math.max(0,nowMs-Date.parse(openSince)) : 0;
  const domain=f.domain || 'security';
  return scrubSecurity({ id:f.id, project:f.project || f.project_id, domain, type:f.type, ruleId:f.ruleId || f.rule_id, scanner:f.scanner,
    title:f.title, impact:f.impact, severity:f.severity, path:f.path, container:f.container, occurrences:f.occurrences || [], suppressionEligible:f.suppressionEligible===true,
    state:f.type === 'secret' && f.state === 'verified-resolved' && f.rotationRequired !== false && !f.rotationConfirmed ? 'marked-resolved' : f.state, codeVerified:f.state === 'verified-resolved', triage:f.triage?.kind === 'restored' ? null : f.triage, rotationRequired:f.rotationRequired !== false, rotationConfirmed:!!f.rotationConfirmed,
    history:f.history || [], recurrenceCount:Number.isFinite(Number(f.recurrenceCount)) ? Number(f.recurrenceCount) : recurrenceCount(f), remediation:f.remediation, details:f.details || null, checklist:domain==='security'?getChecklistForFinding(f):null, baselineId,
    firstSeenAt, lastSeenAt, openSince, dwellMs:storedDwell+ongoing, ageMs:firstSeenAt && Number.isFinite(Date.parse(firstSeenAt)) && Number.isFinite(nowMs) ? Math.max(0,nowMs-Date.parse(firstSeenAt)) : null });
}
export function createSecurityService({ queueDb = null, store, scanProject, resolveProject, getProjects, queueFix, getQueueRow, findQueuedFix, approveQueueRow,
  getReadiness = async () => ({available:false,reason:'Connect a supported model in Settings.'}), callModel = null,
  getFullRunner = async () => ({}), cancelQueueRun = null, fullAuditRoot = undefined,
  getFallbackReadiness = async () => ({available:false,configured:false}), scanCostProject = scanCostAutomationRepository,
  checkCostProvider = checkCostWatchProvider, broadcast = () => {}, now = () => new Date().toISOString(), runDeepScan = runDeepSecurityScan, scanIntroductions = scanSecurityIntroductions, getSpend = () => ({available:false}), pauseProject = null, getKnownSecrets = null, toolchain = null }) {
  const active = new Map();
  const fixes = createSecurityFixService({queueDb,store,resolveProject,queueFix,getQueueRow,findQueuedFix,approveQueueRow,now,getKnownSecrets});
  let timer = null;
  let tickRunning = false;
  let costWatchRunning = false;
  let disposed = false;
  let ambientTail = Promise.resolve();
  const ambientController = new AbortController();
  const emit = body => { try { broadcast(scrubSecurity({type:'security-updated',...body})); } catch { /* Observability does not change scan evidence. */ } };
  const projects = () => Object.entries(getProjects() || {}).map(([slug,p])=>({slug,name:p.display_name || p.name || slug}));
  const projectConfig = slug => (getProjects() || {})[slug] || {};
  function finding(id) {
    const row = store.getFinding(id);
    if (!row) throw securityError('Finding not found.','not_found',404);
    return securityFindingDto(row,{now});
  }
  function findingAtBaseline(id, baselineId) {
    const row = baselineId ? store.getFinding(id,{baselineId}) : store.getFinding(id);
    if (!row) throw securityError(baselineId ? 'Finding is outside this comparison record.' : 'Finding not found.','not_found',404);
    return securityFindingDto(row,{now});
  }
  function run(id) {
    const row = store.getRun(id);
    if (!row) throw securityError('Audit not found.','not_found',404);
    const results = row.results || row.projects || [];
    const allCoverage=row.coverage || results.flatMap(p=>(p.coverage||[]).map(c=>({...c,project:p.project_id||p.project})));
    const coverage=allCoverage.filter(item=>item.scanner!=='cost');
    if (TERMINAL.has(row.status)) coverage.push(...securityCoverageGaps({ projects: row.scope?.projectIds, scope: row.scope }, coverage));
    const costCoverage=allCoverage.filter(item=>item.scanner==='cost');
    if(TERMINAL.has(row.status)) for(const project of results) if(!TERMINAL.has(project.status)) coverage.push({project:project.project_id || project.project,scanner:'secrets',path:'.',status:'gap',reason:'This project did not finish before the audit stopped.'});
    return scrubSecurity({ id:row.id,status:row.status === 'completed' && coverage.some(item => item.status === 'gap' || item.status === 'partial') ? 'partial' : row.status,kind:row.kind,scope:row.scope,baselineId:row.baselineId || row.baseline_id,
      findingId:row.findingId || row.target_finding_id,createdAt:row.createdAt || row.created_at,finishedAt:row.finishedAt || row.finished_at,
      projects:results.length ? results.map(p=>p.project_id || p.project) : row.scope?.projectIds || [],projectResults:results.map(p=>({project:p.project_id || p.project,status:p.status})),
      coverage,costCoverage,fullAudits:results.map(p=>({project:p.project_id || p.project,...p.result?.fullAudit})).filter(p=>p.counts || p.reason),
      fullAuditQueue:row.scope?.profile==='full' ? store.getFullAudit?.(id)?.queueId || null : null,
      progress:active.get(id)?.progress || null,error:row.error || null });
  }
  function runResults(id) {
    const item = run(id);
    const observed = store.listFindings({runId:id,baselineId:item.baselineId,includeSetAside:true,limit:500})
      .filter(f=>item.projects.includes(f.project || f.project_id) && (item.kind!=='targeted'||f.id===item.findingId)).map(record=>securityFindingDto(record,{now}));
    return {run:item,findings:observed.filter(item=>item.domain==='security'),costFindings:observed.filter(item=>item.domain==='cost'),coverage:item.coverage,costCoverage:item.costCoverage};
  }
  async function exportEvidence(id, {signal} = {}) {
    const snapshot=store.evidenceSnapshot(id, subjects=>{
      const registered=getProjects() || {};
      if(!subjects.length || subjects.some(p=>!Object.hasOwn(registered,p)))throw securityError('Security evidence is outside the authorized scope.','security_scope_denied',403);
    });
    const entries=[];
    for(const project of snapshot.projects){
      const known=await loadSecurityKnownSecrets(getKnownSecrets,project.project_id);
      if(known.status!=='ready')throw securityError('Required evidence redaction is unavailable.','evidence_redaction_unavailable',503);
      entries.push(...known.entries);
    }
    return serializeResponseJsonOffThread({snapshot,entries},{operation:'security-evidence',signal});
  }
  async function dashboard() {
    const all = store.listFindings({includeSetAside:true,limit:500}).map(securityFindingDto);
    const unique = [...new Set(all.map(f=>f.id))].map(id=>securityFindingDto(store.getFinding(id)));
    const securityFindings=unique.filter(f=>f.domain==='security');
    const costFindings=unique.filter(f=>f.domain==='cost');
    const open = securityFindings.filter(f=>!f.triage && OPEN.has(f.state));
    const openCost = costFindings.filter(f=>!f.triage && OPEN.has(f.state));
    const runs = store.listRuns({limit:100}).filter(r=>r.kind!=='ambient').slice(0,30).map(r=>run(r.id));
    return { projects:projects(), findings:securityFindings, runs, plans:(store.listPlans?.({}) || []).map(planDto), schedules:store.listSchedules().map(item=>({...item,scope:store.getBaseline(item.baseline_id)?.scope})),
      preferences:store.getPreferences?.() || {haltOnSecretIntroduction:false,haltOnCostAutomationIntroduction:false}, readiness:{deterministic:true,tools:toolchain ? await toolchain.list() : [],deep:await getReadiness(),deepFallback:await getFallbackReadiness()},
      summary:Object.fromEntries(['urgent','important','smaller'].map(s=>[s,open.filter(f=>f.severity===s).length])),
      costAutomation:{findings:costFindings,summary:Object.fromEntries(['urgent','important','smaller'].map(s=>[s,openCost.filter(f=>f.severity===s).length])),settings:Object.fromEntries(projects().map(project=>[project.slug,store.getCostPolicy?.(project.slug) || {automationPolicy:'automatic',thresholds:{}}]))},
      costWatch:{results:store.listCostWatchResults?.({}) || [],settings:Object.fromEntries(projects().map(item=>[item.slug,{...store.getCostWatchSettings(item.slug),credentialLabels:costWatchCredentialLabels(projectConfig(item.slug))}]))},
      fullReadiness:fullAuditReadiness(await getFullRunner()),
      spend:await securitySpend(), coverage:runs[0]?.coverage || [], activeRun: runs.find(r=>!TERMINAL.has(r.status)) || null };
  }
  async function securitySpend() {
    const spend=await getSpend();
    const month=now().slice(0,7);
    const audits=[];
    for await(const binding of fullBindings())if(binding.createdAt?.startsWith(month))audits.push(binding);
    const unknown=audits.filter(binding=>!Number.isFinite(binding.usage?.usd)).length;
    return {...spend,available:spend.available || audits.length>0,usd:unknown ? null : spend.usd == null ? null : Number(spend.usd)+audits.reduce((sum,binding)=>sum+(binding.usage?.usd || 0),0),unknownCosts:Number(spend.unknownCosts || 0)+unknown,fullAudits:audits.length};
  }
  async function* fullBindings() {
    let after='';
    for(;;) {
      // Use the store's existing 100-row pagination convention, yielding between
      // pages. Exhaust the cursor so spend and active-run reconciliation never
      // silently omit older records when history grows beyond one page.
      const page=store.listFullAudits?.({after}) || [];
      if(!page.length)return;
      yield* page;
      after=page.at(-1).runId;
      await new Promise(resolve=>setImmediate(resolve));
    }
  }

  async function stageFullAudit(input, selected) {
    const options=fullAuditOptions(input);
    if(selected.length!==1)throw securityError('Choose one project per Full audit so its invocation budget applies to the entire run.');
    const slug=selected[0];
    const known=await loadSecurityKnownSecrets(getKnownSecrets,slug);
    if(!known.complete)throw securityError(`Full audit refused: ${known.reason}`, 'vault_coverage_incomplete',409);
    const readiness=fullAuditReadiness(await getFullRunner(slug));
    if(!readiness.available)throw securityError(readiness.reason,readiness.code,409);
    if(!queueFix || !getQueueRow || !cancelQueueRun)throw securityError('Full audit requires the coding queue approval and cancellation controls.','queue_unavailable',409);
    if(store.listRuns({limit:100}).some(row=>!TERMINAL.has(row.status)))throw securityError('An audit is already running.','scan_in_progress',409);
    const resolved=await resolveProject(slug); const project=resolved?.project ?? resolved;
    if(resolved?.error || !project?.path)throw securityError('Registered project is unavailable.');
    const sourceRef=(await execGitInWorker(project.path,['rev-parse','HEAD'],{label:'security:full-source-ref'})).stdout.trim();
    if(disposed)throw securityError('Security is shutting down.','shutting_down',503);
    const created=store.createRun({...input,projects:selected,profile:'full',depth:`full:${options.breadth}`,model:readiness.model,provider:readiness.provider,baselinePolicy:input.baselinePolicy || 'fork'});
    const id=created.id || created.run.id;
    try {
      const prepared=await prepareFullAudit({project:slug,target:project.path,sourceRef,...options,runId:id,root:fullAuditRoot});
      const binding={runId:id,project:slug,sourceRef,...options,directory:prepared.directory,skillHash:prepared.version.contentHash,createdAt:now(),usage:null};
      store.saveFullAudit(id,binding);
      if(disposed)throw securityError('Security is shutting down.','shutting_down',503);
      const redact=createSecurityKnownValueRedactor(known.entries);
      const queued=await queueFix({project:slug,content:redact(fullAuditPrompt({...binding,metadata:prepared.metadata})),expectedOutcome:'none',
        metadata:{securityFullAudit:{...binding,readOnly:true,expectedOutcome:'none',executionPolicy:'inspection-only',requiresApproval:true}}});
      if(!queued?.success || !queued.id)throw securityError('The coding queue could not stage the Full audit.','queue_rejected',409);
      const row=await getQueueRow(queued.id);
      let savedMetadata=row?.metadata;
      if(typeof savedMetadata==='string') {try {savedMetadata=JSON.parse(savedMetadata);}catch {savedMetadata=null;}}
      if(row?.project!==slug || row?.expected_outcome!=='none' || savedMetadata?.securityFullAudit?.runId!==id)
        throw securityError('The coding queue did not preserve the read-only Full audit binding.','full_queue_binding_invalid',409);
      store.saveFullAudit(id,{...binding,queueId:queued.id});
      emit({runId:id,status:'queued'});
      return run(id);
    } catch(error) {store.updateRun(id,{status:'failed',error:error.message});throw error;}
  }

  async function reconcileFullAudit(id) {
    const binding=store.getFullAudit?.(id);
    if(!binding?.queueId || TERMINAL.has(store.getRun(id)?.status))return;
    const row=await getQueueRow?.(binding.queueId);
    if(!row || !['completed','failed','cancelled','partial','rejected','launch_failed'].includes(row.status))return;
    const known=await loadSecurityKnownSecrets(getKnownSecrets,binding.project);
    const result=known.complete ? await ingestFullAudit(binding,{redact:createSecurityKnownValueRedactor(known.entries)})
      : {status:'partial',findings:[],coverage:[{scanner:'full',path:'.',status:'gap',reason:'Vault matching was incomplete at ingestion; all source evidence was withheld.'}]};
    if(row.status!=='completed') {result.status='partial';result.coverage.push({scanner:'full',path:'.',status:'gap',reason:`Coding agent ended with ${row.status}.`});}
    store.reconcileProjectResult(id,binding.project,result);
    emit({runId:id,status:store.getRun(id).status});
  }
  async function fullArtifact(id,name) {
    if(!FULL_ARTIFACTS.includes(name))throw securityError('Full audit report not found.','not_found',404);
    const binding=store.getFullAudit?.(id);
    if(!binding)throw securityError('Full audit not found.','not_found',404);
    await validateProjects([binding.project]);
    const known=await loadSecurityKnownSecrets(getKnownSecrets,binding.project);
    if(!known.complete)throw securityError('Vault matching is incomplete; source reports are withheld.','vault_coverage_incomplete',409);
    return createSecurityKnownValueRedactor(known.entries)((await readSecurityFile(binding.directory,name)).content);
  }

  async function costWatch(input = {}) {
    const selected = input.projects == null ? null : await validateProjects(input.projects);
    return { results: store.listCostWatchResults?.({ projects:selected }) || [] };
  }

  async function updateCostWatchSettings(project,input) {
    await validateProjects([project]);
    if(!input || Array.isArray(input) || typeof input!=='object') throw securityError('Choose the providers to watch.');
    const settings=store.updateCostWatchSettings(project,input);
    emit({project,costWatchSettings:settings});
    return {...settings,credentialLabels:costWatchCredentialLabels(projectConfig(project))};
  }

  async function runCostWatchChecks({ projects: requested = null, dueOnly = false } = {}) {
    if(disposed || costWatchRunning) return costWatch({projects:requested});
    const selected=requested == null ? projects().map(item=>item.slug) : await validateProjects(requested);
    costWatchRunning=true;
    try {
      for(const slug of selected) {
        const settings=store.getCostWatchSettings(slug);
        const policy=store.getCostPolicy?.(slug) || {automationPolicy:'automatic'};
        for(const provider of ['vercel','neon','github']) {
          if(settings.providers[provider]?.enabled!==true || dueOnly && !store.costWatchDue(slug,provider,now())) continue;
          let result;
          try { result=await checkCostProvider({provider,project:slug,projectConfig:projectConfig(slug),settings,policy:policy.automationPolicy,now:now()}); }
          catch { result={provider,project:slug,status:'error',checkedAt:now(),stale:false,reason:'The provider could not complete the activity check.',findings:[]}; }
          store.reconcileCostWatchResult(result);
          emit({project:slug,costWatchProvider:provider,costWatchStatus:result.status});
        }
      }
      return costWatch({projects:requested});
    } finally { costWatchRunning=false; }
  }

  async function checkCostWatchNow(input = {}) {
    const selected=input.projects == null ? projects().map(item=>item.slug) : await validateProjects(input.projects);
    return runCostWatchChecks({projects:selected,dueOnly:false});
  }
  async function validateProjects(requested) {
    if (!Array.isArray(requested) || !requested.length || requested.length > 30 || requested.some(s=>typeof s !== 'string' || !s || s.length>150)) throw securityError('Choose between one and 30 registered projects.');
    const registered = new Set(projects().map(p=>p.slug));
    const list = [...new Set(requested)];
    if (list.some(s=>!registered.has(s))) throw securityError('Only registered projects can be scanned.','unknown_project',404);
    return list;
  }
  async function start(input = {}) {
    if(disposed) throw securityError('Security is shutting down.','shutting_down',503);
    const selected = await validateProjects(input.projects);
    const profile = input.profile || 'standard';
    if (!['standard','deep','history','full'].includes(profile)) throw securityError('Unknown scan profile.');
    if (input.baselinePolicy && !['join','fork','seam'].includes(input.baselinePolicy)) throw securityError('Unknown comparison choice.');
    if (active.size) throw securityError('An audit is already running. Wait for it or cancel it first.','scan_in_progress',409);
    if(profile==='full') {
      const pending={controller:new AbortController(),promise:null};
      active.set('full-preflight',pending);
      pending.promise=stageFullAudit(input,selected);
      try {return await pending.promise;} finally {active.delete('full-preflight');}
    }
    if(store.listRuns({limit:100}).some(row=>row.scope?.profile==='full' && !TERMINAL.has(row.status)))throw securityError('An audit is already running.','scan_in_progress',409);
    let account = null;
    let fallbackAccount = null;
    if (profile === 'deep') {
      if (!callModel) throw securityError('Model review is unavailable.','model_unavailable',503);
      account = await getReadiness(input);
      if (!account.available) throw securityError(account.reason || 'Connect a supported account first.',account.code || 'account_required',409);
      // An unavailable or unconfigured fallback leaves the run at one model call
      // per file. A fallback is never substituted for a failing primary account.
      const fallback = await getFallbackReadiness(input);
      fallbackAccount = fallback?.available ? {model:fallback.model,provider:fallback.provider} : null;
    }
    if (active.size) throw securityError('An audit is already running.','scan_in_progress',409);
    const created = store.createRun({ ...input, projects:selected, profile, depth:profile==='history'?'history':'working-tree',
      model:account?.model || null,provider:account?.provider || null,baselinePolicy:input.baselinePolicy || 'fork',
      baselineReason:input.baselineReason || 'Scan choices changed; this run starts a separate comparison.' });
    const id = created.id || created.run.id;
    const controller = new AbortController();
    const job = {controller,progress:{done:0,total:selected.length},promise:null};
    active.set(id,job);
    job.promise = execute(id,selected,{...input,profile,model:account?.model,provider:account?.provider,fallback:fallbackAccount},controller.signal)
      .catch(error=>{ const current=store.getRun(id); if(current && !TERMINAL.has(current.status)) store.updateRun(id,{status:'failed',error:'Audit stopped before all results could be saved.'}); emit({runId:id,status:'failed'}); })
      .finally(()=>{active.delete(id); if(!disposed) void tick().catch(()=>{});});
    return run(id);
  }
  async function execute(id, selected, options, signal) {
    store.updateRun(id,{status:'running'}); emit({runId:id,status:'running'});
    for (let index=0;index<selected.length;index++) {
      const slug = selected[index];
      let result;
      const progress = state => { if(active.has(id)) active.get(id).progress={project:slug,done:index,total:selected.length,...state}; emit({runId:id,project:slug,progress:state}); };
      if (signal.aborted) result={status:'cancelled',findings:[],coverage:[{scanner:'secrets',path:'.',status:'gap',reason:'Cancelled before this project was scanned.'}]};
      else {
        try {
          const resolved = await resolveProject(slug);
          const project = resolved?.project ?? resolved;
          if(resolved?.error || !project?.path) throw new Error('project_unavailable');
          const knownSecretsResult = await loadSecurityKnownSecrets(getKnownSecrets, slug);
          const toolLeases = toolchain ? await Promise.all(['semgrep', 'pip-audit'].map(name => toolchain.acquire(name))) : [];
          const executionDescriptors = Object.fromEntries(toolLeases.map(lease => [lease.descriptor.tool, lease.descriptor]));
          try {
            result = await scanProject({project:slug,root:project.path,signal,profile:options.profile,scope:options.targetScope,onProgress:progress,knownSecretsResult,executionDescriptors});
            const costPolicy=store.getCostPolicy?.(slug) || {automationPolicy:'automatic',thresholds:{}};
            let costResult;
            try { costResult=await scanCostProject({project:slug,root:project.path,signal,policy:costPolicy.automationPolicy,thresholds:costPolicy.thresholds}); }
            catch { costResult={findings:[],coverage:[{scanner:'cost',path:'.',status:'gap',reason:'Cost and automation checks could not finish.'}]}; }
            result={...result,findings:[...(result.findings||[]),...(costResult.findings||[])],coverage:[...(result.coverage||[]),...(costResult.coverage||[])]};
          } finally {
            for (const lease of toolLeases) lease.release();
          }
          if (!knownSecretsResult.complete) result = { ...withholdSecuritySourceEvidence(result), status: result.status === 'cancelled' ? 'cancelled' : 'partial',
            coverage: [...result.coverage, { scanner: 'vault', path: '.', status: 'gap', reason: knownSecretsResult.reason }] };
          if(options.profile==='deep' && !signal.aborted) {
            const knownReady = knownSecretsResult.complete;
            if (!knownReady) {
              result={...result,coverage:[...result.coverage,{scanner:'deep',path:'.',status:'gap',reason:'Vault matching was unavailable or incomplete; model review was withheld to protect configured secret values.'}],status:'partial'};
            } else {
              const redactKnown = createSecurityKnownValueRedactor(knownSecretsResult?.entries || []);
              const deep=await runDeepScan({project:slug,root:project.path,signal,model:options.model,provider:options.provider,callModel,scope:options.targetScope,onProgress:progress,redactKnown,surfaces:result.surfaces||[],fallback:options.fallback||null});
              result={...result,findings:[...result.findings,...deep.findings],coverage:[...result.coverage,...deep.coverage],status:deep.status==='cancelled'?'cancelled':result.status==='completed'&&deep.status==='completed'?'completed':'partial'};
            }
          }
        } catch { result={status:signal.aborted?'cancelled':'partial',findings:[],coverage:[{scanner:'secrets',path:'.',status:'gap',reason:'Project scan could not finish. No absent finding was cleared.'}]}; }
      }
      if (result.status === 'completed' || result.status === 'partial') {
        const gaps = securityCoverageGaps({ projects: [slug], profile: options.profile }, result.coverage);
        result = { ...result, coverage: [...result.coverage, ...gaps],
          status: result.status === 'completed' && gaps.length ? 'partial' : result.status };
      }
      store.reconcileProjectResult(id,slug,scrubSecurity(result));
      progress({done:index+1,total:selected.length});
    }
    emit({runId:id,status:store.getRun(id).status});
  }
  async function verify(id, { baselineId = null } = {}) {
    const target = findingAtBaseline(id, baselineId);
    const baseline = store.getBaseline(target.baselineId);
    if (!baseline) throw securityError('This finding has no comparison record. Run another audit.','baseline_missing',409);
    const scope = baseline.scope;
    if(scope.profile==='full')throw securityError('Run another Full audit with a fresh source disclosure and invocation budget to independently verify this finding.','recurring_model_requires_approval',409);
    // Ambient discoveries verify against current source with deterministic checks;
    // this targeted run keeps its origin baseline and never creates a trend point.
    const profile=['ambient','default'].includes(scope.profile)?'standard':scope.profile || 'standard';
    const options={projects:[target.project],profile,depth:scope.depth,model:scope.model,provider:scope.provider,
      kind:'targeted',findingId:id,baselineId:baseline.id,scope,targetScope:{paths:[target.path],rules:[target.ruleId]},trigger:'targeted'};
    return start(options);
  }
  async function cancel(id) {
    const current=run(id);
    if(TERMINAL.has(current.status)) return current;
    if(current.scope?.profile==='full') {
      const binding=store.getFullAudit?.(id);
      if(binding?.queueId) {
        if(!cancelQueueRun)throw securityError('Use the Pipeline run controls to cancel this agent; Security live cancellation is unavailable.','queue_unavailable',409);
        const stopped=await cancelQueueRun(binding.project,binding.queueId);
        if(stopped?.ok===false || stopped?.status?.startsWith('failed'))throw securityError('The queue could not stop this agent. Use its Pipeline run controls.','queue_cancel_failed',409);
      }
      store.updateRun(id,{status:'cancel_requested'});
      await reconcileFullAudit(id);
      emit({runId:id,status:store.getRun(id).status});
      return run(id);
    }
    store.updateRun(id,{status:'cancel_requested'});
    active.get(id)?.controller.abort();
    emit({runId:id,status:'cancel_requested'});
    return run(id);
  }
  function triage(id,input,{actor='operator'}={}) {
    const triageActor=securityActor(actor);
    if(typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>2000) throw securityError('Add a short reason for setting this aside.');
    if(input.kind==='deferred' && (!input.returnAt || !Number.isFinite(Date.parse(input.returnAt)) || Date.parse(input.returnAt)<=Date.parse(now()))) throw securityError('Choose a future date to revisit this finding.');
    if(Object.hasOwn(input,'suppressPattern') && typeof input.suppressPattern!=='boolean') throw securityError('Future matching must be an explicit boolean choice.','invalid_suppression',400);
    const result=securityFindingDto(store.triageFinding(id,scrubSecurity({...input,actor:triageActor}))); emit({findingId:id}); return result;
  }
  function planDto(plan) {
    if(!plan) throw securityError('Fix plan not found.','not_found',404);
    const phases=plan.phases || plan.plan?.phases || [];
    const projected=phases.map(phase=>({...phase,steps:(phase.steps||[]).map(step=>{
    // Keep raw store state here. The public DTO intentionally maps an
    // unresolved secret to `marked-resolved`, which would make a verified
    // code step look incomplete when projecting campaign dependencies.
    const targets=(step.findings||[]).map(id=>store.getFinding(id,{baselineId:plan.baselineId})).filter(Boolean);
      const userRotation=step.kind==='rotation' || step.userAction==='confirm-rotation';
      if (userRotation) {
        const target=targets[0];
        const codeVerified=target?.state==='verified-resolved';
        const status=target?.rotationConfirmed && codeVerified ? 'confirmed' : codeVerified ? 'rotation_needed' : 'pending';
        return {...step,status,findingId:step.findings?.[0],fixId:null,who:'Only you',userAction:'confirm-rotation'};
      }
      const confirmed=targets.length>0&&targets.every(f=>f.state==='verified-resolved'&&(!f.type||f.type!=='secret'||f.rotationConfirmed));
      // A campaign step may only project the fix explicitly bound to that
      // step. Showing the latest fix for the finding can display a different
      // preview than the one approval will submit.
      const boundFix=step.fixId ? store.getFix(step.fixId) : null;
      const latestFix=boundFix && boundFix.findingId===step.findings?.[0] && boundFix.baselineId===plan.baselineId ? boundFix : null;
      const rotation=targets.some(f=>f.type==='secret'&&f.state==='verified-resolved'&&!f.rotationConfirmed);
      // Completion belongs to the current finding lifecycle, not a previous fix attempt.
      const priorStatus=latestFix?.status || step.status || 'pending';
      const verification=latestFix?.verificationRunId ? store.getRun(latestFix.verificationRunId) : null;
      const currentStatus=['confirmed','verified','resolved','rotation_needed','regressed'].includes(priorStatus)?'pending':priorStatus==='shipped'&&verification&&TERMINAL.has(verification.status)?'verification_needed':priorStatus;
      const codeStep=step.kind==='secret-code' || step.userAction==='approve-code';
      const status=codeStep && targets.length>0 && targets.every(f=>f.state==='verified-resolved') ? 'confirmed' : confirmed?'confirmed':rotation?'rotation_needed':targets.length>0&&targets.every(f=>f.triage)?'set_aside':currentStatus;
      return {...step,status,findingId:step.findings?.[0],fixId:latestFix?.id};
    })}));
    return scrubSecurity({id:plan.id,createdAt:plan.createdAt || plan.created_at,runId:plan.runId || plan.run_id,baselineId:plan.baselineId || plan.baseline_id,status:projected.length&&projected.every(p=>p.steps.every(step=>step.status==='confirmed'))?'completed':plan.status,summary:plan.summary || plan.plan?.summary,phases:projected,steps:projected.flatMap(p=>p.steps)});
  }

  function expandCampaignRotationSteps(plan) {
    let nextNumber=0;
    const phases=(plan.phases || []).map(phase=>({...phase,steps:(phase.steps || []).flatMap(step=>{
      nextNumber=Math.max(nextNumber,Number(step.n)||0);
      if (!step.requiresRotation || step.kind==='rotation' || step.userAction==='confirm-rotation') return [step];
      const code={...step,kind:'secret-code',userAction:'approve-code'};
      const rotation={n:0,kind:'rotation',userAction:'confirm-rotation',who:'Only you',title:`Rotate the credential for ${step.title || 'this finding'}`,findings:[...(step.findings||[])],dependsOnStep:true,note:'Code removal is separate. Confirm revocation or rotation with the provider after verification.',failure:'This step remains open until the old credential is revoked or rotated.',requiresRotation:true,status:'pending'};
      return [code,rotation];
    })}));
    nextNumber=0;
    let previous=null;
    for (const phase of phases) for (const step of phase.steps) {
      step.n=++nextNumber;
      if (step.kind==='rotation' && step.dependsOnStep) { step.dependsOn=previous?.n || null; delete step.dependsOnStep; }
      else if (previous && !step.dependsOn) step.dependsOn=previous.n;
      previous=step;
    }
    return phases;
  }

  function campaignPlan(id) {
    const plan=store.getPlan(id);
    if (!plan) throw securityError('Fix plan not found.','not_found',404);
    return plan;
  }

  async function campaignStep(planId, stepNumber) {
    const persisted=campaignPlan(planId);
    const plan=planDto(persisted);
    const step=plan.steps.find(item=>Number(item.n)===Number(stepNumber));
    if (!step) throw securityError('Campaign step not found.','not_found',404);
    const persistedStep=(persisted.phases || []).flatMap(phase=>phase.steps || []).find(item=>Number(item.n)===Number(stepNumber));
    step.fixId=persistedStep?.fixId || null;
    const result={plan,step};
    if (step.findingId && step.kind!=='rotation') {
      const boundId=persistedStep?.fixId;
      const saved=boundId ? store.getFix(boundId) : null;
      result.fix=saved && saved.findingId===step.findingId && saved.baselineId===plan.baselineId ? await fixes.get(saved.id) : null;
    } else if (step.findingId) result.finding=findingAtBaseline(step.findingId,plan.baselineId);
    return scrubSecurity(result);
  }

  async function previewCampaignStep(planId, stepNumber) {
    const persisted=campaignPlan(planId);
    if (persisted.status!=='campaign') throw securityError('Start the campaign before previewing a campaign step.','campaign_not_active',409);
    const current=await campaignStep(planId,stepNumber);
    if (current.step.kind==='rotation' || current.step.userAction==='confirm-rotation') return scrubSecurity({...current,action:'confirm-rotation'});
    const fix=await fixes.preview(current.step.findingId,{baselineId:persisted.baselineId});
    if (store.updatePlanStep) store.updatePlanStep(planId,stepNumber,{status:fix.status,fixId:fix.id},{expectedVersion:null});
    return scrubSecurity({...await campaignStep(planId,stepNumber),fix});
  }

  async function approveCampaignStep(planId, stepNumber, {previewHash,actor='operator'}={}) {
    const persisted=campaignPlan(planId);
    const boundStep=(persisted.phases || []).flatMap(phase=>phase.steps || []).find(step=>Number(step.n)===Number(stepNumber));
    if (!resolveNativeSecurityFixAuthority(queueDb, boundStep?.fixId ? store.getFix(boundStep.fixId) : null).allowed) throw securityError(
      'Confirm this exact staged fix in Orbit desktop using native confirmation.', 'automated_approval_not_permitted', 403);
    const approvalActor=securityActor(actor);
    if (persisted.status!=='campaign') throw securityError('Start the campaign before approving a campaign step.','campaign_not_active',409);
    // Rejection preflight reads stored evidence only. campaignStep refreshes
    // queue/product projection and must not run before authorization succeeds.
    const plan=planDto(persisted);
    const step=plan.steps.find(item=>Number(item.n)===Number(stepNumber));
    if (!step) throw securityError('Campaign step not found.','not_found',404);
    const current={plan,step};
    if (current.step.kind==='rotation' || current.step.userAction==='confirm-rotation') throw securityError('This campaign step requires your provider rotation confirmation.','user_action_required',409);
    if (current.step.dependsOn) {
      const dependency=current.plan.steps.find(step=>Number(step.n)===Number(current.step.dependsOn));
      if (!dependency || dependency.status!=='confirmed') throw securityError('Finish the preceding campaign step before approving this one.','campaign_dependency_pending',409);
    }
    if (!current.step.fixId) throw securityError('Preview this campaign step before approving it.','preview_required',409);
    if (typeof previewHash!=='string' || !previewHash.trim()) throw securityError('Provide the unchanged preview hash before approving this step.','preview_required',409);
    const fix=store.getFix(current.step.fixId);
    if (!fix || fix.findingId!==current.step.findingId || fix.baselineId!==persisted.baselineId) throw securityError('This campaign preview is stale. Create a new preview for this step.','stale_preview',409);
    if (previewHash!==fix.previewHash) throw securityError('This campaign preview changed. Review the current preview before approving it.','preview_mismatch',409);
    const approved=await fixes.approve(fix.id,{previewHash,actor:approvalActor});
    if (store.updatePlanStep) store.updatePlanStep(planId,stepNumber,{status:approved.status,fixId:approved.id},{expectedVersion:null});
    return campaignStep(planId,stepNumber);
  }

  async function verifyCampaignStep(planId, stepNumber) {
    const persisted=campaignPlan(planId);
    if (persisted.status!=='campaign') throw securityError('Start the campaign before verifying a campaign step.','campaign_not_active',409);
    const current=await campaignStep(planId,stepNumber);
    if (current.step.kind==='rotation' || current.step.userAction==='confirm-rotation') throw securityError('Confirm provider rotation through the user-only campaign step.','user_action_required',409);
    const fix=current.step.fixId ? await fixes.get(current.step.fixId).catch(() => null) : null;
    if (!fix || fix.findingId!==current.step.findingId || fix.baselineId!==persisted.baselineId) throw securityError('This campaign step has no current approved fix.','fix_required',409);
    if (!['shipped','verification_failed','verification_needed'].includes(String(fix.status))) throw securityError('The approved fix is not ready for verification.','verification_unavailable',409);
    const runResult=await verify(current.step.findingId,{baselineId:persisted.baselineId});
    if (store.updatePlanStep) store.updatePlanStep(planId,stepNumber,{status:'verifying',verificationRunId:runResult.id},{expectedVersion:null});
    return scrubSecurity({...(await campaignStep(planId,stepNumber)),run:runResult});
  }

  async function confirmCampaignRotation(planId, stepNumber, {actor='operator', attest=null}={}) {
    const rotationActor=securityActor(actor);
    const persisted=campaignPlan(planId);
    if (persisted.status!=='campaign') throw securityError('Start the campaign before confirming a rotation step.','campaign_not_active',409);
    const current=await campaignStep(planId,stepNumber);
    if (current.step.kind!=='rotation' && current.step.userAction!=='confirm-rotation') throw securityError('This campaign step is an Orbit code change.','invalid_campaign_step',409);
    if (current.step.dependsOn) {
      const dependency=current.plan.steps.find(step=>Number(step.n)===Number(current.step.dependsOn));
      if (!dependency || dependency.status!=='confirmed') throw securityError('Finish and verify the code step before confirming rotation.','campaign_dependency_pending',409);
    }
    const target=findingAtBaseline(current.step.findingId,persisted.baselineId);
    if (!target.codeVerified) throw securityError('Verify the code change before confirming credential rotation.','rotation_before_verification',409);
    // #8057 — MCP callers pass the person's attestation; it runs only once every
    // precondition above holds, so nobody is asked to confirm a step that fails.
    if (attest) await attest({findingId:target.id,project:target.project||null});
    const updated=securityFindingDto(store.recordRotation(target.id,{actor:rotationActor}));
    let runResult=null;
    try {
      runResult=await verify(target.id,{baselineId:persisted.baselineId});
      if (store.updatePlanStep) store.updatePlanStep(planId,stepNumber,{status:'verifying',verificationRunId:runResult.id},{expectedVersion:null});
    } catch (error) {
      if (error?.code!=='scan_in_progress') throw error;
    }
    return scrubSecurity({...(await campaignStep(planId,stepNumber)),finding:updated,run:runResult});
  }
  function createPlan({runId}) {
    const result=runResults(runId);
    if(!TERMINAL.has(result.run.status)) throw securityError('Wait for the audit to finish before building a plan.','run_in_progress',409);
    const selected=result.findings.filter(f=>f.domain==='security'&&!f.triage&&OPEN.has(f.state));
    const isQuickCleanup = item => item?.type === 'code'
      && item.remediation?.supportedTransform === 'remove-sensitive-console'
      && item.remediation?.mechanical === true && item.remediation?.risk === 'low';
    let n=0;
    const specs=[
      {type:'secret',label:'First — remove saved credentials',why:'Credential exposure needs code changes and a separate rotation action.',select:f=>f.type==='secret'},
      {type:'cve',label:'Then — update affected dependencies',why:'Dependency updates can remove shared problems before careful code changes.',select:f=>f.type==='cve'},
      {type:'code',label:'Then — careful changes, one at a time',why:'Authentication, validation, and configuration changes need scoped tests.',select:f=>f.type==='code'&&!isQuickCleanup(f)},
      {type:'cleanup',label:'Last — quick cleanups',why:'These mechanical, low-risk diagnostics can be reviewed together by project and rule while each change remains separately approved.',select:isQuickCleanup},
    ];
    const phases=specs.map(({type,label,why,select})=>({label,why,steps:selected.filter(select).map(f=>({n:++n,title:f.title,who:type==='secret'?'Orbit + you':'Orbit',kind:type,findings:[f.id],note:`${f.project} · ${f.path}`,failure:'Stop if the approved scope changes or tests fail.',requiresRotation:type==='secret',status:'pending'}))})).filter(p=>p.steps.length);
    // Related dependency work stays together, while each project retains its own approval.
    for(const phase of phases) {
      const dependencySteps=phase.steps.filter(step=>step.kind==='cve');
      for(const step of dependencySteps) {
        const target=selected.find(f=>f.id===step.findings[0]);
        const related=selected.filter(f=>f.type==='cve'&&f.ruleId===target.ruleId);
        step.relatedProjects=[...new Set(related.map(f=>f.project))].sort();
        step.relatedFindingIds=related.map(f=>f.id);
        if(step.relatedProjects.length>1) {
          step.batch={id:`dependency:${target.ruleId}`,count:related.length,projects:step.relatedProjects,approval:'one scoped approval per project fix'};
          step.note+=` · Shared dependency issue in ${step.relatedProjects.length} projects; each project has a separate approved fix.`;
        }
      }
      if(dependencySteps.length) phase.steps.sort((left,right)=>{
        const a=selected.find(f=>f.id===left.findings[0]);
        const b=selected.find(f=>f.id===right.findings[0]);
        return String(a.ruleId).localeCompare(String(b.ruleId))||String(a.project).localeCompare(String(b.project));
      });
      const cleanupSteps=phase.steps.filter(step=>step.kind==='cleanup');
      if(cleanupSteps.length) {
        const groups=new Map();
        for(const step of cleanupSteps) {
          const target=selected.find(f=>f.id===step.findings[0]);
          const key=`${target?.project || ''}\0${target?.ruleId || ''}`;
          const group=groups.get(key) || {target,steps:[]};
          group.steps.push(step); groups.set(key,group);
        }
        for(const {target,steps} of groups.values()) if(target) {
          const groupedProjects=[target.project];
          const relatedFindingIds=steps.flatMap(step=>step.findings);
          for(const step of steps) {
            step.relatedProjects=groupedProjects;
            step.relatedFindingIds=relatedFindingIds;
            step.batch={id:`cleanup:${target.project}:${target.ruleId}`,count:steps.length,projects:groupedProjects,ruleId:target.ruleId,approval:'one scoped approval per fix'};
            step.note+=` · ${steps.length} matching low-risk cleanup${steps.length===1?'':'s'} in this project`;
          }
        }
        phase.steps.sort((left,right)=>{
          const a=selected.find(f=>f.id===left.findings[0]);
          const b=selected.find(f=>f.id===right.findings[0]);
          return String(a?.project).localeCompare(String(b?.project))||String(a?.ruleId).localeCompare(String(b?.ruleId))||String(a?.path).localeCompare(String(b?.path));
        });
      }
    }
    n=0; for(const phase of phases) for(const step of phase.steps) step.n=++n;
    return planDto(store.createPlan({runId,baselineId:result.run.baselineId,phases,summary:`${selected.length} individually reviewed steps. ${result.coverage.filter(c=>c.status==='gap'||c.status==='partial').length} coverage gaps remain; this plan only covers reported findings.`}));
  }
  async function exportPlan(id) {
    const plan=planDto(store.getPlan(id));
    const result=runResults(plan.runId);
    const lines=['# Orbit Security Fix Plan','',plan.summary,'','## Coverage',''];
    for(const c of result.coverage) lines.push(`- ${c.project || ''} / ${c.path}: ${c.scanner} — ${c.status}${c.reason?` (${c.reason})`:''}`);
    lines.push('', '## ASVS evidence', '', `Reference catalog: OWASP ASVS 5.0.0. These are unassessed references; this export does not score controls or claim certification.`);
    for (const project of result.run.projects || []) {
      let controls=[];
      try { controls=store.getChecklist?.({baselineId:result.run.baselineId,projectId:project,level:1})?.controls || []; }
      catch { controls=[]; }
      if (!controls.length) {
        try { controls=store.listChecklistAssessments?.({baselineId:result.run.baselineId,projectId:project}) || []; }
        catch { controls=[]; }
      }
      const counts=Object.fromEntries(['unassessed','needs-work','evidence-recorded','not-applicable'].map(status=>[status,controls.filter(item=>(item.assessment?.status || item.status || 'unassessed')===status).length]));
      lines.push(`- ${project}: ${counts['evidence-recorded']} evidence recorded, ${counts['needs-work']} needs work, ${counts['not-applicable']} not applicable, ${counts.unassessed} unassessed ASVS level-1 controls.`);
    }
    const proposalCache=new Map();
    let proposalCount=0;
    const proposalFor=async (f, step) => {
      if (proposalCache.has(f.id)) return proposalCache.get(f.id);
      if (proposalCount >= EXPORT_PREVIEW_LIMIT) {
        const bounded={error:`Preview generation stopped at the export bound of ${EXPORT_PREVIEW_LIMIT} findings.`};
        proposalCache.set(f.id,bounded); return bounded;
      }
      proposalCount++;
      try {
        // An existing step binding wins. Otherwise export may materialize a
        // review-only preview, but it never approves, queues, or updates the plan.
        const bound=step.fixId ? store.getFix(step.fixId) : null;
        const saved=bound && bound.findingId===f.id && bound.baselineId===plan.baselineId ? bound : store.listFixes({findingId:f.id,limit:50}).find(item=>item.baselineId===plan.baselineId);
        const proposal=saved?.preview ? await fixes.get(saved.id) : await fixes.preview(f.id,{baselineId:plan.baselineId});
        proposalCache.set(f.id,proposal); return proposal;
      } catch (error) {
        const failed={error:`Preview unavailable: ${String(error?.message || 'review could not be materialized').slice(0,240)}`};
        proposalCache.set(f.id,failed); return failed;
      }
    };
    for(const phase of plan.phases) {
      lines.push('',`## ${phase.label}`,'',phase.why,'');
      for(const step of phase.steps) {
        const f=findingAtBaseline(step.findingId,plan.baselineId);
        lines.push(`### ${step.n}. ${step.title}`,'',`Who: ${step.who}. State: ${step.status}.`,`${f.project} / ${f.path}`,f.impact,'',`If it goes wrong: ${step.failure}`,'');
        lines.push(`Finding rule: ${f.ruleId}.`);
        try {
          const advisory = new URL(f.remediation?.advisory || f.remediation?.advisoryUrl);
          if (advisory.protocol === 'https:' && !advisory.username && !advisory.password) lines.push(`Advisory: <${advisory.href}>`);
        } catch { /* A malformed advisory is not rendered as a link. */ }
        for (const remedy of (Array.isArray(f.remediation?.steps) ? f.remediation.steps : []).filter(value => typeof value === 'string').slice(0, 8)) lines.push(`- Suggested remedy: ${remedy}`);
        lines.push('');
        const checklistRefs=f.checklist?.references || [];
        lines.push(`ASVS ${f.checklist?.version || '5.0.0'} references: ${checklistRefs.length ? checklistRefs.map(ref=>ref.id).join(', ') : 'none registered'}. Status: unassessed; manual evidence is required.`,'');
        for(const o of f.occurrences) lines.push(`- ${o.path}:${o.line || '?'} — ${o.evidence || 'Evidence is masked.'}`);
        if (step.kind==='rotation' || step.userAction==='confirm-rotation') {
          lines.push('','#### Human rotation step','', 'Only you can revoke or rotate this credential with its provider after the code change is verified.');
        } else {
          const proposal=await proposalFor(f,step);
          if(proposal?.preview) {
            const hasAfter=proposal.preview.after !== null && proposal.preview.after !== undefined;
            lines.push('','#### Reviewed proposal','',proposal.description || '', '', '```text',String(proposal.preview.before||'').replaceAll('```','~~~'),'```', ...(hasAfter?['','Proposed change:','','```text',String(proposal.preview.after || '(standalone statement removed)').replaceAll('```','~~~'),'```']:[]));
            if(proposal.previewKind==='scoped-task') lines.push('','Patch status: No deterministic patch template is available; this remains a scoped task for the coding runner.');
            else lines.push('',`Patch status: ${proposal.previewKind} is bounded to the listed files and requires review before approval.`);
            const recurrence=recurrenceCount(f);
            if(proposal.qaStressTestRequired || recurrence>=3) lines.push('',`Recurrence QA: required across at least three representative occurrences (${Math.max(recurrence,Number(proposal.recurrenceCount)||0)} observed lifecycle events).`);
          } else {
            lines.push('',`Patch status: ${proposal?.error || 'No deterministic patch was materialized within the export bound.'}`);
            const recurrence=recurrenceCount(f);
            if(recurrence>=3) lines.push('',`Recurrence QA: required across at least three representative occurrences (${recurrence} observed lifecycle events).`);
          }
        }
        if(f.type==='secret') lines.push('','You must revoke or rotate the exposed credential with its provider. Code removal alone does not revoke it.');
      }
    }
    lines.push('','_No score or grade is implied. Absence of a finding is not a guarantee._');
    return scrubSecurity(lines.join('\n'));
  }
  function trends() {
    const baselines=store.listBaselines ? store.listBaselines({}) : [...new Map(store.listRuns().map(r=>[r.baseline_id,store.getBaseline(r.baseline_id)])).values()].filter(Boolean);
    return {series:baselines.filter(b=>b.scope.profile!=='ambient').map(b=>{
      const records=store.listFindings({baselineId:b.id,includeSetAside:true,limit:500}).filter(f=>(f.domain || 'security')==='security');
      const unresolved=records.filter(f=>!f.triage && !(f.state==='verified-resolved'&&(f.type!=='secret'||f.rotationConfirmed)));
      const dwell=unresolved.map(f=>{const series=f.series.find(item=>item.baseline_id===b.id);return Math.max(0,Number(series?.dwell_ms || 0)+(series?.open_since?Date.parse(now())-Date.parse(series.open_since):0));}).sort((left,right)=>left-right);
      const mid=Math.floor(dwell.length/2);
      const median=dwell.length ? dwell.length%2?dwell[mid]:(dwell[mid-1]+dwell[mid])/2 : null;
      return {...store.getTrends({baselineId:b.id}),scope:b.scope,metrics:{unresolved:unresolved.length,medianDwellMs:median,regressions:records.filter(f=>f.state==='regressed').length}};
    }),repeats:store.getFleetRepeats({})};
  }
  async function schedule(input) {
    if(input.profile && !['standard','history','deep','full'].includes(input.profile)) throw securityError('Unknown scan profile.');
    const selected=await validateProjects(input.projects);
    if(['deep','full'].includes(input.profile)) throw securityError('Recurring model reviews need a per-run spend approval. Use a deterministic schedule.','recurring_model_requires_approval',409);
    const scope={projectIds:selected,profile:input.profile==='history'?'history':'standard',depth:input.profile==='history'?'history':'working-tree',model:null};
    const baseline= input.baselineId ? store.getBaseline(input.baselineId) : store.ensureBaseline(scope,{policy:'fork',reason:'A weekly deterministic scan was enabled.'}).baseline;
    if(!baseline || baseline.scope.profile!==scope.profile || baseline.scope.depth!==scope.depth || JSON.stringify([...baseline.scope.projectIds].sort())!==JSON.stringify([...selected].sort())) throw securityError('Schedule scope does not match its comparison record.');
    return store.createSchedule({baselineId:baseline.id,cadence:'weekly',enabled:input.enabled!==false,nextRunAt:new Date(Date.parse(now())+WEEK).toISOString()});
  }
  async function tick() {
    if(disposed || tickRunning || active.size) return;
    tickRunning=true;
    try {
      for await(const binding of fullBindings())await reconcileFullAudit(binding.runId);
      if(store.listRuns({limit:100}).some(row=>row.scope?.profile==='full' && !TERMINAL.has(row.status)))return;
      if(await verifyShippedFix()) return;
      for(const scheduled of store.claimDueSchedules({at:now(),limit:1})) {
        const baseline=store.getBaseline(scheduled.baseline_id);
        try {
          if(!baseline || ['deep','full'].includes(baseline.scope.profile)) throw new Error('schedule_scope_unavailable');
          await start({projects:baseline.scope.projectIds,...baseline.scope,baselineId:baseline.id,baselinePolicy:'join',trigger:'recurring'});
          store.updateSchedule(scheduled.id,{nextRunAt:new Date(Date.parse(now())+WEEK).toISOString()});
        } catch {
          store.updateSchedule(scheduled.id,{enabled:false});
          const message='The weekly scan was paused because its project or scanner scope changed. Run a fresh scan and recreate the schedule; Orbit will not join an older comparison automatically.';
          store.recordSecurityNotification?.({key:`schedule:${scheduled.id}:scope-paused`,type:'warning',message,project:baseline?.scope?.projectIds?.[0] || null});
          emit({scheduleId:scheduled.id,status:'needs_attention',message});
        }
      }
      if(!active.size) await runCostWatchChecks({dueOnly:true});
      for(const item of store.listFindings({includeSetAside:true,limit:500})) if(item.triage?.kind==='deferred' && item.triage.returnAt && Date.parse(item.triage.returnAt)<=Date.parse(now())) store.restoreFinding(item.id,{actor:'system:defer-expired'});
    } finally { tickRunning=false; }
  }
  function startScheduler() {
    if(timer) return;
    // Minute-level scheduling is an explicit weekly-scan product cadence, unrelated to queue timeouts.
    timer=setInterval(()=>{ void tick().catch(()=>emit({status:'schedule_check_failed'})); },60_000);
    timer.unref?.();
  }
  async function dispose() { disposed=true; ambientController.abort(); if(timer) clearInterval(timer); timer=null; for(const job of active.values())job.controller.abort(); await Promise.allSettled([...active.values()].map(j=>j.promise)); await ambientTail; }
  // Commit notifications are observations of the existing queue authority.
  // Only introductions are reconciled here; removed lines never clear a finding.
  function handleQueueMutation(descriptor = {}) {
    if(disposed || !descriptor.project || !Array.isArray(descriptor.rowIds)) return Promise.resolve();
    if(Array.isArray(descriptor.changedFields) && !descriptor.changedFields.some(field=>['status','verdict','commit_verified_hash','metadata'].includes(field))) return Promise.resolve();
    const inspect = async () => {
      for(const id of descriptor.rowIds.slice(0,100)) {
        if(disposed) return;
        for await(const binding of fullBindings())if(Number(binding.queueId)===Number(id))await reconcileFullAudit(binding.runId);
        const row = await getQueueRow?.(id);
        let metadata=row?.metadata;
        if(typeof metadata==='string') {try{metadata=JSON.parse(metadata);}catch{metadata=null;}}
        if(metadata?.security?.fixId) { await fixes.get(metadata.security.fixId); emit({fixId:metadata.security.fixId,findingId:metadata.security.findingId}); }
        const commit = String(row?.commit_verified_hash || '');
        if(row?.project !== descriptor.project || row?.verdict !== 'shipped' || !/^[a-f0-9]{40,64}$/i.test(commit)) continue;
        const registered = new Set(projects().map(p=>p.slug));
        if(!registered.has(row.project)) continue;
        const claim=store.claimAmbientRevision(row.project,commit.toLowerCase());
        if(!claim.claimed) continue;
        const created=store.createRun({id:claim.runId,projects:[row.project],kind:'ambient',profile:'ambient',trigger:'commit'});
        store.updateRun(created.id,{status:'running'});
        let result;
        try {
          const resolved=await resolveProject(row.project); const project=resolved?.project ?? resolved;
          if(resolved?.error || !project?.path) throw new Error('project_unavailable');
          const knownSecretsResult = await loadSecurityKnownSecrets(getKnownSecrets, row.project);
          const costPolicy=store.getCostPolicy?.(row.project) || {automationPolicy:'automatic',thresholds:{}};
          result=await scanIntroductions({project:row.project,root:project.path,commit,signal:ambientController.signal,knownSecretsResult,costPolicy:costPolicy.automationPolicy,costThresholds:costPolicy.thresholds});
        } catch { result={status:'partial',findings:[],coverage:[{scanner:'secrets',path:'.',status:'gap',reason:'Commit introductions could not be checked.'}]}; }
        const reconciled=store.reconcileProjectResult(created.id,row.project,scrubSecurity({...result,introductionsOnly:true}));
        if(!reconciled.ignored && result.findings.some(f=>f.type==='secret') && store.getPreferences?.().haltOnSecretIntroduction===true && pauseProject) {
          await pauseProject(row.project,{type:'security-secret-introduction',runId:created.id,commit,message:'A new saved secret was found in a committed change. Review Security findings and resume this queue when ready.'});
        }
        const costChanges=result.findings.filter(f=>f.domain==='cost');
        const persistedCost=store.listFindings({runId:created.id,domain:'cost',includeSetAside:true,limit:500});
        for(const finding of costChanges) {
          const saved=persistedCost.find(item=>item.ruleId===finding.ruleId&&item.path===finding.path&&item.container===finding.container);
          store.recordSecurityNotification?.({key:`cost:${row.project}:${finding.fingerprint}:${commit.toLowerCase()}`,type:'warning',message:`Cost and automation: ${finding.title}. ${finding.impact}`,runId:created.id,findingId:saved?.id || null,project:row.project});
        }
        if(!reconciled.ignored && costChanges.length && store.getPreferences?.().haltOnCostAutomationIntroduction===true && pauseProject) {
          const reason=costChanges[0];
          await pauseProject(row.project,{type:'cost-automation-introduction',runId:created.id,commit,message:`Cost-bearing automation changed in commit ${commit.slice(0,7)}: ${reason.title}. Review Cost and automation findings and resume this queue when ready.`});
        }
        store.finishAmbientRevision(row.project,commit.toLowerCase(),created.id);
        emit({runId:created.id,kind:'ambient',status:store.getRun(created.id).status});
      }
      await tick();
    };
    ambientTail=ambientTail.then(inspect).catch(()=>emit({kind:'ambient',status:'check_failed'}));
    return ambientTail;
  }
  async function verifyShippedFix() {
    if(!getQueueRow) return false;
    for(const saved of store.listFixes({limit:500})) {
      if(!saved.queueId || saved.verificationRunId) continue;
      const row=await getQueueRow(saved.queueId);
      if(row?.verdict!=='shipped' || !/^[a-f0-9]{40,64}$/i.test(String(row.commit_verified_hash || ''))) continue;
      const target=finding(saved.findingId);
      if(target.triage || target.codeVerified) continue;
      const baseline=store.getBaseline(target.baselineId);
      // A paid model review requires a fresh explicit spend approval.
      if(['deep','full'].includes(baseline?.scope.profile)) continue;
      const verification=await verify(saved.findingId,{baselineId:saved.baselineId || null});
      store.updateFix(saved.id,{verificationRunId:verification.id,verificationCommit:row.commit_verified_hash});
      emit({fixId:saved.id,runId:verification.id,status:'verifying'});
      return true;
    }
    return false;
  }
  function recoverInterrupted() {
    for(const old of store.listRuns({limit:500})) if(!TERMINAL.has(old.status)) {
      if(old.scope?.profile==='full' && store.getFullAudit?.(old.id)?.queueId)continue;
      const record=store.getRun(old.id);
      for(const project of record.projects || []) if(!TERMINAL.has(project.status)) {
        store.reconcileProjectResult(old.id,project.project_id,{status:'partial',findings:[],introductionsOnly:old.kind==='ambient',coverage:[{scanner:'secrets',path:'.',status:'gap',reason:'Orbit stopped before this project finished. No absent finding was cleared.'}]});
      }
      store.updateRun(old.id,{status:'partial',error:'Orbit stopped during this audit. Completed results were kept; run again for remaining coverage.'});
      // Retry an interrupted automatic verification on the normal scheduler after restart.
      // Explicit cancellation and completed scans with gaps remain user-owned retry decisions.
      for(const fix of store.listFixes({limit:500})) if(fix.verificationRunId===old.id) {
        store.updateFix(fix.id,{verificationRunId:null,interruptedVerificationRunIds:[...(fix.interruptedVerificationRunIds||[]),old.id].slice(-20),status:'shipped'});
      }
    }
  }
  function updatePreferences(input) {
    const allowed=new Set(['haltOnSecretIntroduction','haltOnCostAutomationIntroduction']);
    if(!input || Array.isArray(input) || !Object.keys(input).length || Object.keys(input).some(key=>!allowed.has(key)) || Object.values(input).some(value=>typeof value!=='boolean')) throw securityError('Choose whether new saved secrets or cost-bearing automation should pause affected queues.');
    if((input.haltOnSecretIntroduction || input.haltOnCostAutomationIntroduction) && !pauseProject) throw securityError('Queue pause integration is unavailable.','queue_unavailable',503);
    const preferences=store.updatePreferences(input); emit({preferences}); return preferences;
  }
  async function updateCostPolicy(project,input) {
    await validateProjects([project]);
    const allowed=new Set(['automationPolicy','thresholds']);
    if(!input || Array.isArray(input) || Object.keys(input).some(key=>!allowed.has(key)) || !['automatic','manual-only'].includes(input.automationPolicy)) throw securityError('Choose automatic workflows allowed or manual-only.');
    const settings=store.updateCostPolicy(project,input); emit({project,costPolicy:settings}); return settings;
  }
  function startCampaign(id,{actor='operator'}={}) {
    const campaignActor=securityActor(actor);
    const plan=campaignPlan(id);
    if (plan.status==='draft' && store.updatePlan) {
      const phases=expandCampaignRotationSteps(plan);
      const hasChange=JSON.stringify(phases)!==JSON.stringify(plan.phases || []);
      if (hasChange) store.updatePlan(id,{phases},{expectedVersion:plan.version});
    }
    const started=store.setCampaignStatus ? store.setCampaignStatus(id,'campaign') : store.startCampaign(id,{actor:campaignActor});
    emit({planId:id,status:'campaign'});
    return planDto(started);
  }
  function pauseCampaign(id) {
    const paused=store.setCampaignStatus(id,'paused'); emit({planId:id,status:'paused'}); return planDto(paused);
  }
  return {dashboard,costWatch,checkCostWatchNow,updateCostWatchSettings,updatePreferences,updateCostPolicy,start,run,runResults,exportEvidence,fullArtifact,verify,cancel,finding,triage,fixes,createPlan,getPlan:id=>planDto(store.getPlan(id)),exportPlan,trends,schedule,tick,startScheduler,dispose,recoverInterrupted,handleQueueMutation,
    disablePatternSuppression:(id,{actor='operator'}={})=>{const result=securityFindingDto(store.disablePatternSuppression(id,{actor:securityActor(actor)}));emit({findingId:id});return result;},
    restore:(id,{actor='operator'}={})=>{const result=securityFindingDto(store.restoreFinding(id,{actor:securityActor(actor)}));emit({findingId:id});return result;},
    markFixed:(id,{actor='operator'}={})=>{const result=securityFindingDto(store.markFixed(id,{actor:securityActor(actor)}));emit({findingId:id});return result;},
    rotation:(id,{actor='operator'}={})=>{const result=securityFindingDto(store.recordRotation(id,{actor:securityActor(actor)}));emit({findingId:id});return result;},
    startCampaign, pauseCampaign, campaignStep, previewCampaignStep, approveCampaignStep, verifyCampaignStep, confirmCampaignRotation, updateSchedule:(id,patch)=>store.updateSchedule(id,patch),
    waitForRun:async id=>{await active.get(id)?.promise;return runResults(id);}};
}
