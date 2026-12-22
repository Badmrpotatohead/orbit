import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {buildDesignFixture} from './helpers/ledger-design-fixture-8302.mjs';
import * as UI from '../src/modules/ledger-mode.js';

test('aggregate controller opens a real line page and can still confirm an individual allocation',async t=>{
  const f=buildDesignFixture();t.after(()=>f.close());
  const dom=new JSDOM('<body><div class="canvas-zone"></div><main id="ledger-mode-panel"></main></body>',{url:'http://localhost'});
  const names=['window','document','localStorage','fetch','Event','FormData'],saved=Object.fromEntries(names.map(n=>[n,globalThis[n]]));
  t.after(()=>{UI.exitLedgerMode();Object.assign(globalThis,saved);dom.window.close();});
  const calls=[];
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,Event:dom.window.Event,FormData:dom.window.FormData,fetch:async(url,options)=>{
    calls.push(String(url));const u=new URL(url,'http://localhost'),args=Object.fromEntries(u.searchParams);
    if(u.pathname.endsWith('/manage')){const body=JSON.parse(options.body);return new Response(JSON.stringify(await f.service.manage(body.action,body.input)));}
    return new Response(JSON.stringify(u.pathname.endsWith('/lines')?f.service.lines(args):u.pathname.endsWith('/renewals')?[]:f.service.summary(args)));
  }});
  const settle=async()=>{for(let n=0;n<5;n++)await new Promise(r=>setImmediate(r));};
  UI.enterLedgerMode('Fleet statement');await settle();
  const host=document.getElementById('ledger-mode-panel'),month=host.querySelector('[data-ledger-month]');month.value='2026-09';month.dispatchEvent(new dom.window.Event('change',{bubbles:true}));await settle();
  assert.ok(calls.every(u=>!u.startsWith('/api/ledger/lines')));
  host.querySelector('[data-ledger-view="Unallocated & rules"]').click();await settle();
  assert.equal(host.querySelectorAll('[data-ledger-entry]').length,0);
  host.querySelector('[data-ledger-lines]').click();await settle();
  const item=[...host.querySelectorAll('[data-ledger-entry]')].find(n=>n.textContent.includes('svc-worker-7f2a'));
  assert.ok(item);const id=item.dataset.ledgerEntry,select=item.querySelector('select');select.value='app-c';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));await settle();
  const confirm=host.querySelector(`[data-ledger-entry="${id}"] [data-ledger-allocate]`);assert.ok(confirm && !confirm.disabled);confirm.click();await settle();
  assert.equal(f.store.db.prepare('SELECT orbit_project FROM ledger_allocations WHERE entry_id=?').get(Number(id)).orbit_project,'app-c');
});
