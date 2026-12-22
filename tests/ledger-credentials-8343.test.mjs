import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {JSDOM} from 'jsdom';
import {credentialMetadataFixture} from './helpers/ledger-credentials-fixture-8343.mjs';

const root=mkdtempSync(join(tmpdir(),'ledger-credentials-8343-'));
process.env.ORBIT_CONFIG_DIR=root;
const vault=await import('../src/vault.js');
const {vaultKeyPath}=await import('../src/paths.js');
const {ledgerCredentialCandidates,validateLedgerSelection}=await import('../src/ledger/credentials.js');
const {resolveLedgerCredential}=await import('../src/auth/remote-mcp-oauth.js');
const {openLedger}=await import('../src/ledger/store.js');
const {createLedgerService}=await import('../src/ledger/service.js');
const {createLedgerRuntime}=await import('../src/ledger/runtime.js');
const {getLedgerVendors,getLedgerPlannedVendors}=await import('../src/mcp-registry.js');
const {mountLedgerRoutes}=await import('../src/routes/ledger.js');
const L=await import('../src/modules/ledger-mode.js');
const vendors=getLedgerVendors().map(v=>({...v,pollerInstalled:['github','neon','railway','stripe'].includes(v.id)}));
const candidates=()=>ledgerCredentialCandidates(credentialMetadataFixture(),['app-a','app-b'],vendors);
const ref=(id='github_token::project::app-a')=>({vault_key:id.split('::')[0],vault_entry_id:id,
  ...(id.includes('::')?{vault_project:id.split('::').at(-1)}:{}),scope:'billing:read',account_id:'synthetic-owner',account_kind:'personal'});
test.after(()=>{vault.clearVaultRuntimeCache();rmSync(root,{recursive:true,force:true});});

test('metadata discovery never reads secret values or previews; names are hints and scope is explicit',()=>{
  const metadata=credentialMetadataFixture();
  for(const row of metadata)for(const key of ['key','value','secret','preview','masked'])Object.defineProperty(row,key,{get(){assert.fail('Secret material was accessed');}});
  metadata.push({id:'outside::project::elsewhere',service:'github',label:'Other project',project_id:'elsewhere'},
    {id:'system',service:'github',label:'System',system:true},
    ...['neon-url','sentry_dsn','cloudflare_r2','cloudflare_tunnel','meta','google_ads'].map(service=>({id:service,service,label:service})));
  const rows=ledgerCredentialCandidates(metadata,['app-a','app-b'],vendors);
  assert.equal(rows.length,7);
  for(const row of rows)assert.deepEqual(Object.keys(row),['id','service','label','project_id','disabled','suggested_vendors']);
  assert.equal(rows.filter(r=>r.service==='github_token').length,3);
  assert.ok(rows.filter(r=>r.service==='github_token').every(r=>r.suggested_vendors.includes('github')));
  assert.deepEqual(rows.find(r=>r.id==='operations').suggested_vendors,[]);
  assert.deepEqual(ledgerCredentialCandidates([],[],vendors),[]);
});

test('unreadable Vault metadata is distinct from an empty inventory',()=>{
  assert.deepEqual(vault.listSecrets(),[]);
  assert.throws(()=>vault.listSecrets({strict:true}));
});

test('exact scoped resolution never aliases to global or another project; legacy names remain valid',async()=>{
  writeFileSync(vaultKeyPath,'synthetic-vault-password');
  await vault.setSecret('github_token','synthetic-global','Global');
  await vault.setSecret('github_token','synthetic-project-a','Project A','app-a');
  await vault.setSecret('github_token','synthetic-project-b','Project B','app-b');
  assert.equal(await resolveLedgerCredential(ref()),'synthetic-project-a');
  assert.equal(await resolveLedgerCredential(ref('github_token')),'synthetic-global');
  assert.equal(await resolveLedgerCredential({vault_key:'github_token',scope:'billing:read'}),'synthetic-global');
  await vault.disableSecret('github_token',true,'app-a');
  assert.equal(await resolveLedgerCredential(ref()),null);
  await vault.deleteSecret('github_token','app-a');
  assert.equal(await resolveLedgerCredential(ref()),null);
  assert.equal(await vault.getSecretByIdAsync('github_token::project::app-b','app-a'),null);
  assert.equal(await vault.getSecretByIdAsync('github_token','app-a'),null);
  assert.equal(await resolveLedgerCredential(ref('github_token')),'synthetic-global');
});

test('selection validates identity, enabled metadata and project; durable rebind fences same-entry in-flight checks',async t=>{
  let entries=candidates();
  validateLedgerSelection(ref(),entries);
  for(const bad of [ref('missing'),ref('github-old'),{...ref(),vault_project:'app-b'},{...ref(),vault_key:'other'}])
    assert.throws(()=>validateLedgerSelection(bad,entries),/unavailable/);
  const path=join(root,'binding.db'),store=openLedger(path);t.after(()=>store.close());
  let finish,started;
  const pending=new Promise(resolve=>{started=resolve;});
  const poller={test:async()=>{started();return new Promise(resolve=>{finish=resolve;});},discover(){},poll(){},fixture(){}};
  const runtime=createLedgerRuntime({open:()=>openLedger(path),isPrimary:()=>true,pollers:{github:poller},resolveCredential:()=> 'synthetic-server-only'});
  const service=createLedgerService({open:()=>openLedger(path),projects:()=>['app-a','app-b'],runtime,credentialMetadata:()=>entries});
  const input={vendor:'github',vendor_account:'synthetic-owner',credential_ref:ref()};
  const {id}=await service.manage('source',input);
  assert.equal(store.db.prepare('SELECT enabled FROM ledger_sources WHERE id=?').get(id).enabled,0);
  const first=store.db.prepare('SELECT credential_ref FROM ledger_sources WHERE id=?').get(id).credential_ref;
  const task=runtime.test(id);await pending;
  await service.manage('source',{...input,id});
  const next=store.db.prepare('SELECT credential_ref FROM ledger_sources WHERE id=?').get(id).credential_ref;
  assert.notEqual(first,next,'same-entry rebinding creates a fresh capability fence');
  finish({connection:{valid:true},resources:{discovered:[]},billing:{available:true,amount_field:'netAmount',finality_marker:'unknown'}});await task;
  const row=store.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(id);
  assert.equal(row.test_result,null);assert.equal(row.billing_ok,0);assert.equal(row.enabled,0);
  const reopened=openLedger(path);assert.deepEqual(JSON.parse(reopened.db.prepare('SELECT credential_ref FROM ledger_sources WHERE id=?').get(id).credential_ref),JSON.parse(next));reopened.close();
  const stripeRef={vault_key:'stripe-finance',vault_entry_id:'stripe-finance',scope:'billing:read',account_id:'acct_synthetic'};
  const stripe=await service.manage('source',{vendor:'stripe',vendor_account:'acct_synthetic',credential_ref:stripeRef,source_mode:'test'});
  await service.manage('source',{id:stripe.id,vendor:'stripe',vendor_account:'acct_synthetic',credential_ref:stripeRef,source_mode:'test'});
  assert.equal(store.db.prepare('SELECT source_mode FROM ledger_sources WHERE id=?').get(stripe.id).source_mode,'test');
  await assert.rejects(service.manage('enable',{id,enabled:true}),/capability/);
  const safeResult=JSON.stringify({connection:{valid:true},resources:{discovered:[]},billing:{available:true}});
  store.db.prepare('UPDATE ledger_sources SET connection_ok=1,billing_ok=1,test_result=? WHERE id=?').run(safeResult,id);
  assert.equal((await service.manage('enable',{id,enabled:true})).enabled,true);
  entries=entries.filter(e=>e.id!==ref().vault_entry_id);
  await assert.rejects(service.manage('enable',{id,enabled:true}),/unavailable/);
  assert.throws(()=>store.putSource({...input,id:'bad',credential_ref:{...ref(),vault_entry_id:'github_token'}}),/exact service/);
  const summary=service.summary({month:'2026-09'});
  assert.equal(summary.sources.find(s=>s.id===id).vault_entry_id,ref().vault_entry_id);
  assert.ok(!JSON.stringify(summary).includes('synthetic-server-only'));
  assert.ok(!readFileSync(path).includes(Buffer.from('synthetic-server-only')));
  // Legacy bindings can be loaded and explicitly rebound without losing account history.
  store.putSource({id:'legacy',vendor:'neon',vendor_account:'legacy-org',credential_ref:{vault_key:'neon',scope:'billing:read',account_id:'legacy-org'}});
  assert.equal(JSON.parse(store.db.prepare("SELECT credential_ref FROM ledger_sources WHERE id='legacy'").get().credential_ref).vault_key,'neon');
});

test('existing service worker validates selected metadata and preserves the exact scoped reference',async t=>{
  const path=join(root,'worker-binding.db');
  const service=createLedgerService({ledgerPath:path,queuePath:join(root,'queue.db'),projects:()=>['app-a','app-b'],
    runtime:{installedVendors:()=>['github']},credentialMetadata:()=>credentialMetadataFixture()});
  const input={vendor:'github',vendor_account:'synthetic-owner',credential_ref:ref()};
  const {id}=await service.manage('source',input);
  const store=openLedger(path);t.after(()=>store.close());
  const row=store.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(id),savedRef=JSON.parse(row.credential_ref);
  assert.equal(savedRef.vault_entry_id,ref().vault_entry_id);assert.equal(savedRef.vault_project,'app-a');assert.equal(row.enabled,0);
  assert.equal(row.test_result,null);
  await assert.rejects(service.manage('enable',{id,enabled:true}),/capability/);
});

test('candidate HTTP endpoint requires operator authority and primary ownership',async()=>{
  const routes=new Map(),app={get:(path,...handlers)=>routes.set(path,handlers.at(-1)),post(){}};
  let reads=0,primary=true;
  mountLedgerRoutes(app,{service:{credentials:()=>{reads++;return candidates();}},requireAuthority(){},projects:()=>['app-a'],isPrimary:()=>primary});
  const request=async(req={})=>{
    const res={statusCode:200,status(n){this.statusCode=n;return this;},set(){return this;},json(payload){this.payload=payload;return this;}};
    await routes.get('/api/ledger/credentials')(req,res);return res;
  };
  assert.equal((await request({tokenEntry:{scope:'project:app-a'}})).statusCode,403);assert.equal(reads,0);
  assert.ok((await request()).payload.candidates.length);assert.equal(reads,1);
  primary=false;assert.equal((await request()).statusCode,409);assert.equal(reads,1);
});

test('Connections keeps names, scopes, account kind, explicit enablement and all planned vendors accessible in both themes',()=>{
  for(const theme of ['light','dark']) {
    const dom=new JSDOM(`<html class="${theme}"><body>${L.renderConnections({vendors,sources:[],plannedVendors:getLedgerPlannedVendors()},{credentials:candidates()})}</body></html>`);
    const doc=dom.window.document,form=doc.querySelector('[data-ledger-connection="github"] form');
    assert.equal(form.elements.vault_entry_id.value,'');assert.equal(form.elements.vault_entry_id.required,true);
    assert.equal(form.querySelectorAll('option[value^="github_token"]').length,3);
    assert.match(form.textContent,/Project: app-a/);assert.match(form.textContent,/Global/);
    assert.equal(form.querySelector('[name="vault_key"]'),null);
    assert.equal(doc.querySelectorAll('.lg-later').length,6);assert.equal(doc.querySelector('.lg-later button'),null);
    assert.ok([...doc.querySelectorAll('select')].every(select=>select.closest('label') || select.hasAttribute('aria-label')));
    assert.doesNotMatch(doc.body.textContent,/can't change or pay|add their costs as subscriptions/);
    dom.window.close();
  }
});

test('controller refresh preserves keyboard focus and drafts; selection never tests or enables imports',async t=>{
  const dom=new JSDOM('<body><div class="canvas-zone"></div><main id="ledger-mode-panel"></main><button id="outside">Vault</button></body>',{url:'http://localhost'});
  const names=['window','document','localStorage','fetch','Event','FormData'],saved=Object.fromEntries(names.map(n=>[n,globalThis[n]]));
  const calls=[],data={month:'2026-09',vendors,sources:[],projects:['app-a','app-b'],plannedVendors:getLedgerPlannedVendors()};let entries=candidates();
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,Event:dom.window.Event,FormData:dom.window.FormData,fetch:async(url,options={})=>{
    calls.push({url:String(url),options});const u=new URL(url,'http://localhost');
    if(u.pathname.endsWith('/manage')) {
      const {action,input}=JSON.parse(options.body);
      if(action==='source')data.sources=[{id:'new',vendor:input.vendor,vendor_account:input.vendor_account,source_mode:input.source_mode,account_kind:input.credential_ref.account_kind,
        vault_entry_id:input.credential_ref.vault_entry_id,vault_key:input.credential_ref.vault_key,enabled:0,connection_ok:0,billing_ok:0}];
    }
    return new Response(JSON.stringify(u.pathname.endsWith('/credentials')?{candidates:entries}:u.pathname.endsWith('/renewals')?[]:u.pathname.endsWith('/manage')?{id:'new'}:data));
  }});
  t.after(()=>{L.exitLedgerMode();Object.assign(globalThis,saved);dom.window.close();});
  const settle=async()=>{for(let i=0;i<8;i++)await new Promise(r=>setImmediate(r));};
  L.enterLedgerMode('Connections');await settle();
  const form=()=>document.querySelector('[data-ledger-connection="github"] form');
  form().elements.vendor_account.value='synthetic-owner';form().elements.account_kind.value='personal';
  form().elements.vault_entry_id.value=ref().vault_entry_id;form().elements.vault_entry_id.dispatchEvent(new Event('change',{bubbles:true}));
  document.querySelector('[data-ledger-choice="source_mode"][data-value="test"]').click();
  assert.equal(calls.filter(c=>c.options.method==='POST').length,0);
  form().elements.vendor_account.focus();await L.refreshLedgerCredentials();
  assert.equal(document.activeElement,form().elements.vendor_account);assert.equal(form().elements.vendor_account.value,'synthetic-owner');
  assert.equal(form().elements.account_kind.value,'personal');assert.equal(form().elements.vault_entry_id.value,ref().vault_entry_id);
  assert.equal(document.querySelector('[data-ledger-connection="stripe"] [name="source_mode"]').value,'test');
  assert.equal(document.querySelector('[data-ledger-choice="source_mode"][data-value="test"]').getAttribute('aria-checked'),'true');
  entries=entries.filter(c=>c.id!==ref().vault_entry_id);await L.refreshLedgerCredentials();
  assert.equal(form().elements.vault_entry_id.value,'','deleted selection cannot silently switch scope');
  form().elements.vault_entry_id.value='github_token';form().dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await settle();
  const post=calls.find(c=>c.options.method==='POST'),body=JSON.parse(post.options.body);
  assert.equal(body.action,'source');assert.equal(body.input.credential_ref.vault_entry_id,'github_token');
  assert.equal(body.input.credential_ref.account_kind,'personal');assert.equal(body.input.vendor_account,'synthetic-owner');
  assert.ok(!calls.some(c=>c.options.body && /"action":"(?:test|enable|refresh)"/.test(c.options.body)));
  assert.equal(document.activeElement.dataset.ledgerConnection,'new','source replacement recovers focus to the bound account');
  document.querySelector('[data-ledger-rebind="new"]').click();
  assert.equal(document.activeElement.name,'vault_entry_id');
  await L.refreshLedgerCredentials();
  assert.equal(document.activeElement.name,'vault_entry_id');assert.equal(document.activeElement.value,'github_token');
});
