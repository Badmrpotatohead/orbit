import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
const base = new URL('../defaults/plugins/orbit-triage/', import.meta.url);
const html = await readFile(new URL('panel.html', base), 'utf8');
const source = await readFile(new URL('panel.js', base), 'utf8');
const css = await readFile(new URL('panel.css', base), 'utf8');
const theme = await readFile(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');
const initial = {
  connection: 'unpaired', baseUrl: 'http://localhost:9876/api/bridge/v1', workspace: null, paused: false,
  message: null, lastSync: null, nextCheckIn: null, pendingCount: 0,
  projects: [{ slug: 'book', name: 'Book', allowed: false }], linked: [],
};
const flush = () => new Promise(resolve => setImmediate(resolve));
async function panel(t, state = initial) {
  const dom = new JSDOM(html, { url: 'http://localhost/plugins/orbit-triage/panel.html', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const calls = [], timers = [];
  let current = structuredClone(state);
  dom.window.setTimeout = fn => { timers.push(fn); return timers.length; };
  dom.window.clearTimeout = () => {};
  dom.window.fetch = async (url, init) => {
    assert.equal(url, '/api/plugins/orbit-triage/call-tool');
    const call = JSON.parse(init.body); calls.push(call);
    if (call.tool === 'triage_pair') current = { ...current, connection: 'connected', workspace: { name: 'StudioAnchor', handle: 'studioanchor' } };
    if (call.tool === 'triage_set_allowed') current.projects = current.projects.map(p => ({ ...p, allowed: call.args.projects.includes(p.slug) }));
    if (call.tool === 'triage_pause') current.paused = call.args.paused;
    if (call.tool === 'triage_unpair') current = structuredClone(initial);
    return { ok: true, json: async () => ({ ok: true, result: current }) };
  };
  dom.window.eval(source); await flush();
  return { window: dom.window, document: dom.window.document, calls, timers,
    setState: async value => { current = value; await timers.at(-1)(); await flush(); } };
}

test('static panel renders unpaired, paired, paused, capped, disconnected, upgrade and linked states in both themes', async t => {
  const p = await panel(t);
  for (const mode of ['light', 'dark']) {
    p.window.dispatchEvent(new p.window.MessageEvent('message', { source: p.window.parent,
      data: { type: 'orbit:theme', mode, tokens: { '--parchment-surface': mode === 'dark' ? '#212121' : '#ffffff' } } }));
    assert.equal(p.document.documentElement.classList.contains(mode), true);
    for (const [state, expected] of [
      [initial, 'Pair with Triage'],
      [{ ...initial, connection: 'connected', workspace: { name: 'StudioAnchor', handle: 'studioanchor' } }, 'No linked requests yet'],
      [{ ...initial, connection: 'connected', paused: true }, 'will not claim new requests'],
      [{ ...initial, connection: 'connected', pendingCount: 5 }, 'Five requests are awaiting review'],
      [{ ...initial, connection: 'disconnected', message: 'Disconnected. Pair again in Triage settings.' }, 'Disconnected'],
      [{ ...initial, connection: 'upgrade', message: 'Update Orbit' }, 'Update Orbit'],
      [{ ...initial, connection: 'connected', linked: [{ promptNumber: '8240', status: 'pending_approval', phase: 'approval' }] }, '#8240'],
    ]) {
      await p.setState(state);
      assert.ok(p.document.body.textContent.includes(expected), `${mode}: ${expected}`);
      for (const control of p.document.querySelectorAll('input')) assert.ok(control.closest('label'), 'inputs have visible labels');
      assert.equal(p.document.querySelectorAll('script:not([src])').length, 0);
      assert.equal(p.document.querySelector('input[name=INSTALL_TOKEN]'), null);
    }
  }
});
test('pair, allowlist, pause, sync and unpair controls use exactly the six panel tools', async t => {
  const p = await panel(t);
  const code = p.document.querySelector('[name=code]'); code.value = 'TRG-7KQ4-M2XD';
  p.document.querySelector('form').dispatchEvent(new p.window.Event('submit', { cancelable: true })); await flush();
  assert.equal(code.value, '');
  assert.deepEqual(p.calls.at(-1), { tool: 'triage_pair', args: { code: 'TRG-7KQ4-M2XD', installLabel: 'Orbit', baseUrl: initial.baseUrl } });
  const checkbox = p.document.querySelector('input[type=checkbox]');
  assert.equal(checkbox.checked, false); checkbox.checked = true;
  checkbox.dispatchEvent(new p.window.Event('change')); await flush();
  assert.deepEqual(p.calls.at(-1), { tool: 'triage_set_allowed', args: { projects: ['book'] } });
  const click = async text => { [...p.document.querySelectorAll('button')].find(x => x.textContent === text).click(); await flush(); };
  await click('Pause'); assert.deepEqual(p.calls.at(-1), { tool: 'triage_pause', args: { paused: true } });
  await click('Sync now'); assert.equal(p.calls.at(-1).tool, 'triage_sync_now');
  await click('Unpair'); assert.equal(p.calls.at(-1).tool, 'triage_unpair');
  assert.equal(p.document.querySelectorAll('form').length, 1);
  assert.deepEqual([...new Set(p.calls.map(x => x.tool))].sort(),
    ['triage_pair', 'triage_pause', 'triage_set_allowed', 'triage_status', 'triage_sync_now', 'triage_unpair']);
});
test('workspace and row status are plain text; foreign theme messages are ignored; styles use existing tokens', async t => {
  const p = await panel(t, { ...initial, connection: 'connected', workspace: { name: '<img src=x onerror=alert(1)>', handle: 'test' },
    linked: [{ promptNumber: '42', status: '<script>leak()</script>', phase: 'running' }] });
  assert.ok(p.document.body.textContent.includes('<img src=x'));
  assert.equal(p.document.querySelector('img'), null);
  assert.equal(p.document.querySelector('script:not([src])'), null);
  p.window.dispatchEvent(new p.window.MessageEvent('message', { source: {}, data: { type: 'orbit:theme', mode: 'dark' } }));
  assert.equal(p.document.documentElement.classList.contains('dark'), false);
  assert.doesNotMatch(css, /#[a-f\d]{3,8}\b|rgba?\(/i);
  for (const match of css.matchAll(/var\((--[a-z-]+)/g)) assert.ok(theme.includes(match[1] + ':'), match[1]);
  assert.match(css, /:focus-visible/); assert.match(css, /@container/);
  assert.match(html, /connect-src 'self'/); assert.doesNotMatch(source, /getSecret|setSecret|INSTALL_TOKEN|innerHTML|console\./);
});
