import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
const base = new URL('../defaults/plugins/orbit-itsaplan/', import.meta.url);
const html = await readFile(new URL('panel.html', base), 'utf8');
const source = await readFile(new URL('panel.js', base), 'utf8');
const css = await readFile(new URL('panel.css', base), 'utf8');
const theme = await readFile(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');
const LIFECYCLES = ['awaiting_approval', 'running', 'completed', 'partial', 'failed', 'cancelled', 'sent_back'];
const empty = { connection: 'unpaired', instance: null, defaultBaseUrl: 'http://localhost:3000', agents: [], mappings: [], linked: [],
  writeBack: { pending: 0, last: null, failing: [] }, runs: { awaitingResult: 0, recent: [] }, sendBacks: [],
  autoFire: { available: false, reason: 'Orbit gives plugins no way to skip human approval.' },
  itsaplanProjects: [], orbitProjects: [{ slug: 'book', name: 'Book' }], lifecycles: LIFECYCLES };
const paired = { ...empty, connection: 'connected', instance: 'http://localhost:3000',
  agents: [{ slot: 'a1', label: 'Builder', connection: 'connected', lastPoll: Date.now() - 5000, lastError: null, message: null }],
  itsaplanProjects: [{ id: 7, ref: 'team.MKT', name: 'Marketing', mapping: null,
    columns: [{ id: 11, name: 'Queued for Orbit' }, { id: 12, name: 'Building' }, { id: 13, name: 'Needs changes' }] }] };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function panel(t, state) {
  const dom = new JSDOM(html, { url: 'http://localhost/plugins/orbit-itsaplan/panel.html', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const calls = [], timers = [];
  let current = structuredClone(state);
  dom.window.setTimeout = fn => { timers.push(fn); return timers.length; };
  dom.window.clearTimeout = () => {};
  dom.window.fetch = async (url, init) => {
    assert.equal(url, '/api/plugins/orbit-itsaplan/call-tool');
    const call = JSON.parse(init.body); calls.push(call);
    if (call.tool === 'itsaplan_pair') {
      if (call.args.apiKey === 'bad') return { ok: true, json: async () => ({ ok: true, result: { error: 'itsaplan rejected this key.' } }) };
      current = structuredClone(paired);
    }
    return { ok: true, json: async () => ({ ok: true, result: current }) };
  };
  dom.window.eval(source); await flush();
  return { window: dom.window, document: dom.window.document, calls,
    setState: async value => { current = value; await timers.at(-1)(); await flush(); } };
}

test('panel renders unpaired, paired, failing write-back, endpoint and linked states in both themes', async t => {
  const p = await panel(t, empty);
  for (const mode of ['light', 'dark']) {
    p.window.dispatchEvent(new p.window.MessageEvent('message', { source: p.window.parent, data: { type: 'orbit:theme', mode, tokens: {} } }));
    assert.equal(p.document.documentElement.classList.contains(mode), true);
    for (const [state, expected] of [
      [empty, 'Connect itsaplan'],
      [paired, 'Marketing'],
      [{ ...paired, writeBack: { pending: 1, last: { ok: false, identifier: 'MKT-1', lifecycle: 'running', at: Date.now() }, failing: [{ identifier: 'MKT-1', promptNumber: '9', lifecycle: 'running', attempts: 2, lastError: 'itsaplan answered HTTP 403.' }] } }, 'HTTP 403'],
      [{ ...paired, agents: [{ ...paired.agents[0], connection: 'endpoint_configured', message: 'This itsaplan agent has an endpoint URL configured' }] }, 'endpoint URL configured'],
      [{ ...paired, linked: [{ identifier: 'MKT-1', kind: 'requeue', promptNumber: '9101', lifecycle: 'awaiting_approval' }] }, '#9101'],
    ]) {
      await p.setState(state);
      assert.ok(p.document.body.textContent.includes(expected), `${mode}: ${expected}`);
      for (const control of p.document.querySelectorAll('input, select')) assert.ok(control.closest('label') || control.closest('.r-map'), 'controls are labelled');
      assert.equal(p.document.querySelectorAll('script:not([src])').length, 0);
      assert.ok(p.document.body.textContent.includes('Auto-fire is not available') || state === empty);
    }
  }
});

test('pair clears the key field; mapping offers only the project\'s own states and sends the panel tool', async t => {
  const p = await panel(t, empty);
  const key = p.document.querySelector('[name=apiKey]');
  assert.equal(key.type, 'password');
  key.value = 'bad';
  p.document.querySelector('form').dispatchEvent(new p.window.Event('submit', { cancelable: true })); await flush();
  assert.ok(p.document.body.textContent.includes('itsaplan rejected this key.'));
  p.document.querySelector('[name=apiKey]').value = 'ak_fixture_12345';
  p.document.querySelector('form').dispatchEvent(new p.window.Event('submit', { cancelable: true })); await flush();
  assert.deepEqual(p.calls.at(-1), { tool: 'itsaplan_pair', args: { baseUrl: 'http://localhost:3000', apiKey: 'ak_fixture_12345', label: 'itsaplan agent' } });
  for (const input of p.document.querySelectorAll('[name=apiKey]')) assert.equal(input.value, '');
  assert.ok(!p.document.body.innerHTML.includes('ak_fixture_12345'));
  const card = [...p.document.querySelectorAll('section')].find(s => s.textContent.includes('Marketing'));
  const running = card.querySelector('select[name=running]');
  assert.deepEqual([...running.options].map(o => o.textContent), ['Comment only', 'Queued for Orbit', 'Building', 'Needs changes']);
  assert.deepEqual([...card.querySelector('select[name=sent_back]').options].map(o => o.textContent)[0], 'Off');
  card.querySelector('select[name=orbitProject]').value = 'book';
  running.value = '12';
  card.querySelector('select[name=sent_back]').value = '13';
  [...card.querySelectorAll('button')].find(b => b.textContent === 'Save mapping').click(); await flush();
  assert.deepEqual(p.calls.at(-1), { tool: 'itsaplan_set_mapping', args: { itsaplanProjectId: 7, orbitProject: 'book',
    states: { awaiting_approval: null, running: 12, completed: null, partial: null, failed: null, cancelled: null, sent_back: 13 } } });
  const click = async text => { [...p.document.querySelectorAll('button')].find(x => x.textContent === text).click(); await flush(); };
  await click('Sync now'); assert.equal(p.calls.at(-1).tool, 'itsaplan_sync_now');
  await click('Refresh projects'); assert.equal(p.calls.at(-1).tool, 'itsaplan_refresh');
  await click('Unpair'); assert.deepEqual(p.calls.at(-1), { tool: 'itsaplan_unpair', args: { slot: 'a1' } });
  assert.deepEqual([...new Set(p.calls.map(x => x.tool))].sort(),
    ['itsaplan_pair', 'itsaplan_refresh', 'itsaplan_set_mapping', 'itsaplan_status', 'itsaplan_sync_now', 'itsaplan_unpair']);
});

test('remote names are plain text; foreign theme messages are ignored; styles use existing tokens', async t => {
  const p = await panel(t, { ...paired, itsaplanProjects: [{ ...paired.itsaplanProjects[0], name: '<img src=x onerror=alert(1)>',
    columns: [{ id: 1, name: '<script>leak()</script>' }] }] });
  assert.ok(p.document.body.textContent.includes('<img src=x'));
  assert.equal(p.document.querySelector('img'), null);
  assert.equal(p.document.querySelector('script:not([src])'), null);
  p.window.dispatchEvent(new p.window.MessageEvent('message', { source: {}, data: { type: 'orbit:theme', mode: 'dark' } }));
  assert.equal(p.document.documentElement.classList.contains('dark'), false);
  assert.doesNotMatch(css, /#[a-f\d]{3,8}\b|rgba?\(/i);
  for (const match of css.matchAll(/var\((--[a-z-]+)/g)) assert.ok(theme.includes(match[1] + ':'), match[1]);
  assert.match(css, /:focus-visible/); assert.match(css, /@container/);
  assert.match(html, /connect-src 'self'/);
  assert.doesNotMatch(source, /getSecret|setSecret|AGENT_KEY|innerHTML|console\.|localStorage/);
});
