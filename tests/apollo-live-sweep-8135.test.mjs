import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const panel = join(dirname(fileURLToPath(import.meta.url)), '../defaults/plugins/orbit-apollo-live');
const html = readFileSync(join(panel, 'panel.html'), 'utf8');
const script = readFileSync(join(panel, 'panel.js'), 'utf8');
const settle = () => new Promise(resolve => setTimeout(resolve, 15));
const draft = (id, status = 'pending') => ({ id, status, summary: `Review ${id}`, target: `Team ${id}`, body: `Body ${id}`, revision: 1, digest: `digest-${id}` });
const fixture = drafts => ({ mode: 'shadow', configured: { provider: 'vexa', baseUrl: 'https://vexa.example', hasApiKey: true }, capabilities: { liveActions: false, voice: false, chat: false }, session: { id: 's1', status: 'transcribing', drafts, segments: [], decisions: [] } });
async function setup(initial, handler) {
  let status = initial, poll;
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  const nativeTimeout = dom.window.setTimeout.bind(dom.window);
  dom.window.setTimeout = (fn, ms, ...args) => ms >= 5000 && ms < 10000 ? (poll = fn, 987654) : nativeTimeout(fn, ms, ...args);
  const calls = [];
  dom.window.fetch = async (url, init) => {
    const request = JSON.parse(init.body); calls.push(request);
    const result = handler ? await handler(request, status) : status;
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
  dom.window.eval(script); await settle();
  return { dom, doc: dom.window.document, calls, update: async next => { status = next; assert.ok(poll, 'status polling scheduled'); await poll(); await settle(); }, close: () => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); } };
}
const button = (scope, text) => { const found = [...scope.querySelectorAll('button')].find(el => el.textContent.trim() === text); assert.ok(found, `button ${text} exists`); return found; };
const card = (view, id) => view.doc.querySelector(`[data-draft-id="${id}"]`);
function name(field) { return field.getAttribute('aria-label') || (field.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => field.ownerDocument.getElementById(id)?.textContent || '').join(' ').trim() || [...(field.labels || [])].map(label => label.textContent).join(' ').trim(); }
function input(view, field, value) { field.value = value; field.dispatchEvent(new view.dom.window.Event('input', { bubbles: true })); }

test('#8135 all dynamic draft and execution fields have independent accessible labels', async () => {
  const view = await setup(fixture([draft('one'), draft('two')]));
  try {
    const ids = [];
    for (const article of view.doc.querySelectorAll('[data-draft-id]')) {
      button(article, 'Edit').click();
      for (const field of article.querySelectorAll('input, textarea, select')) {
        assert.ok(name(field), `${field.tagName} in ${article.dataset.draftId} has an accessible name`);
        if (field.id) ids.push(field.id);
        for (const label of field.labels || []) assert.ok(article.contains(label), 'label belongs to this draft');
      }
    }
    assert.equal(new Set(ids).size, ids.length, 'field IDs do not collide across cards');
  } finally { view.close(); }
});

test('#8135 draft previews require explicit Edit; Cancel and filtering never call tools', async () => {
  const view = await setup(fixture([draft('one'), draft('approved', 'approved_for_rehearsal'), draft('rejected', 'rejected')]));
  try {
    const article = card(view, 'one'), editor = article.querySelector('.draft-editor');
    assert.equal(editor.hidden, true);
    assert.match(article.querySelector('.draft-preview').textContent, /Body one/);
    const count = view.calls.length;
    button(article, 'Edit').click(); assert.equal(editor.hidden, false);
    input(view, article.querySelector('textarea'), 'Unsaved text');
    button(article, 'Cancel').click(); assert.equal(editor.hidden, true);
    button(article, 'Edit').click(); assert.equal(article.querySelector('textarea').value, 'Body one');
    button(article, 'Cancel').click();
    for (const [status, id] of [['pending','one'], ['approved_for_rehearsal','approved'], ['rejected','rejected']]) {
      const filter = view.doc.querySelector(`[data-draft-filter="${status}"]`);
      assert.ok(filter); assert.match(filter.textContent, /1/); filter.click();
      assert.equal(filter.getAttribute('aria-pressed'), 'true');
      assert.deepEqual([...view.doc.querySelectorAll('[data-draft-id]')].filter(el => !el.hidden).map(el => el.dataset.draftId), [id]);
    }
    assert.equal(view.calls.length, count);
  } finally { view.close(); }
});

test('#8135 polling preserves edits and a changed revision blocks review until refreshed', async () => {
  const view = await setup(fixture([draft('one')]));
  try {
    const article = card(view, 'one'); button(article, 'Edit').click();
    const field = article.querySelector('textarea'); input(view, field, 'Keep my edits');
    await view.update(fixture([draft('one')])); assert.equal(field.value, 'Keep my edits');
    await view.update(fixture([{ ...draft('one'), body: 'External revision', revision: 2, digest: 'new' }]));
    assert.equal(field.value, 'Keep my edits'); assert.equal(button(article, 'Approve for rehearsal').disabled, true);
    button(article, 'Approve for rehearsal').click();
    assert.equal(view.calls.some(call => call.tool === 'apollo_live_review_draft'), false);
    button(article, 'Refresh draft').click();
    assert.equal(field.value, 'External revision');
    button(article, 'Approve for rehearsal').click(); await settle();
    const review = view.calls.find(call => call.tool === 'apollo_live_review_draft');
    assert.ok(review); assert.equal(review.args.expectedRevision, 2); assert.equal(review.args.expectedDigest, 'new');
    const index = view.calls.indexOf(review); assert.equal(view.calls[index - 1].tool, 'apollo_live_status');
  } finally { view.close(); }
});

test('#8135 review callout names pending draft and opens it without mutation; tabs use roving keyboard focus', async () => {
  const view = await setup(fixture([draft('one'), draft('done', 'rejected')]));
  try {
    const callout = view.doc.getElementById('pending-review-callout'); assert.equal(callout.hidden, false); assert.ok(callout.textContent.trim());
    const preview = [...view.doc.querySelectorAll('.review-preview-row')].find(el => el.textContent.includes('Review one')); assert.ok(preview);
    const count = view.calls.length; preview.click(); assert.equal(view.doc.getElementById('view-review').hidden, false);
    assert.ok(card(view, 'one').contains(view.doc.activeElement), 'review link focuses the correct draft'); assert.equal(view.calls.length, count);
    const tabs = ['meeting','review','settings'];
    for (const [from, key, to] of [['review','ArrowRight','settings'], ['settings','ArrowRight','meeting'], ['meeting','ArrowLeft','settings'], ['settings','Home','meeting'], ['meeting','End','settings']]) {
      view.doc.getElementById(`tab-${from}`).dispatchEvent(new view.dom.window.KeyboardEvent('keydown', { key, bubbles: true }));
      for (const tab of tabs) assert.equal(view.doc.getElementById(`tab-${tab}`).tabIndex, tab === to ? 0 : -1);
      assert.equal(view.doc.activeElement.id, `tab-${to}`);
    }
  } finally { view.close(); }
});

test('#8135 pending review navigation restores pending filter after viewing rejected drafts', async () => {
  const view = await setup(fixture([draft('one'), draft('done', 'rejected')]));
  try {
    for (const link of [view.doc.querySelector('.review-preview-row'), view.doc.querySelector('#pending-review-callout button')]) {
      view.doc.querySelector('[data-draft-filter="rejected"]').click();
      assert.equal(card(view, 'one').hidden, true);
      view.doc.getElementById('tab-meeting').click();
      const count = view.calls.length; link.click();
      assert.equal(view.doc.getElementById('view-review').hidden, false);
      assert.equal(view.doc.querySelector('[data-draft-filter="pending"]').getAttribute('aria-pressed'), 'true');
      assert.equal(card(view, 'one').hidden, false);
      assert.equal(view.calls.length, count);
    }
  } finally { view.close(); }
});

test('#8135 included time meter remains bounded and unknown usage is unavailable', async () => {
  const managed = (includedMinutes, usedMinutes) => ({ ...fixture([]), service: 'managed', serviceAvailable: true,
    capabilities: { managedMeeting: true }, account: { signedIn: true },
    entitlement: { includedMinutes, usedMinutes, creditBalance: 50, spend: { authorized: false, limit: 20 }, ai: { pricing: 'included' } } });
  for (const [included, used] of [[120, 30], [120, 150], [120, -30], [0, 0]]) {
    const view = await setup(managed(included, used));
    try {
      if (used < 0) {
        assert.match(view.doc.getElementById('managed-entitlement').textContent, /unavailable/i);
        assert.equal(view.doc.querySelector('.included-meter'), null);
        assert.doesNotMatch(view.doc.getElementById('managed-entitlement').textContent, /150 of 120/);
        continue;
      }
      const meter = view.doc.querySelector('.included-meter'); assert.ok(meter);
      assert.ok(meter.value >= 0 && meter.value <= meter.max, 'meter is bounded');
      if (included > 0) assert.equal(meter.value / meter.max, Math.max(0, Math.min(1, (included - used) / included)));
      assert.ok(name(meter), 'usage meter has an accessible name');
    } finally { view.close(); }
  }
  const view = await setup(managed(120, undefined));
  try { assert.match(view.doc.getElementById('managed-entitlement').textContent, /unavailable/i); assert.equal(view.doc.querySelector('.included-meter'), null); }
  finally { view.close(); }
});

test('#8135 provider segments and Recall region synchronize local configuration without tool calls', async () => {
  const view = await setup({ ...fixture([]), session: null });
  try {
    const count = view.calls.length;
    view.doc.querySelector('[data-provider="recall"]').click();
    assert.equal(view.doc.getElementById('provider-choice').value, 'recall');
    const region = view.doc.getElementById('recall-region');
    region.value = 'https://eu-central-1.recall.ai'; region.dispatchEvent(new view.dom.window.Event('change'));
    assert.equal(view.doc.getElementById('recall-url').value, region.value);
    input(view, view.doc.getElementById('recall-url'), 'https://private.recall.example');
    assert.equal(region.value, 'custom');
    await view.update({ ...fixture([]), session: null, configured: { provider: 'vexa', recallBaseUrl: 'https://us-east-1.recall.ai' } });
    assert.equal(view.doc.getElementById('provider-choice').value, 'recall');
    assert.equal(view.doc.getElementById('recall-url').value, 'https://private.recall.example');
    assert.equal(view.calls.slice(count).every(call => call.tool === 'apollo_live_status'), true);
  } finally { view.close(); }
});

test('#8135 saved Recall region initializes correctly and private URLs remain custom', async () => {
  for (const [url, region, rawHidden] of [['https://us-west-2.recall.ai', 'https://us-west-2.recall.ai', true], ['https://private.recall.example', 'custom', false]]) {
    const status = { ...fixture([]), session: null, configured: { provider: 'recall', recallBaseUrl: url, hasRecallApiKey: true, hasRecallWebhookSecret: true, publicBaseUrl: 'https://orbit.example' } };
    const view = await setup(status);
    try {
      assert.equal(view.doc.getElementById('recall-region').value, region);
      assert.equal(view.doc.getElementById('recall-url').hidden, rawHidden);
      assert.equal(view.doc.getElementById('recall-url').value, url);
      await view.update({ ...status, session: fixture([]).session });
      for (const segment of view.doc.querySelectorAll('[data-provider]')) assert.equal(segment.disabled, true, 'provider changes are locked during active meetings');
      assert.equal(view.doc.getElementById('provider-choice').disabled, true);
      view.doc.querySelector('[data-provider="vexa"]').click();
      assert.equal(view.doc.getElementById('provider-choice').value, 'recall');
      assert.equal(view.doc.getElementById('recall-url').value, url);
      assert.equal(view.calls.every(call => call.tool === 'apollo_live_status'), true);
    } finally { view.close(); }
  }
});

test('#8135 fresh approval rejects external changes and offline execution remains gated', async () => {
  let changed = false;
  const original = fixture([draft('one')]);
  const view = await setup(original, async request => request.tool === 'apollo_live_status' && changed
    ? fixture([{ ...draft('one'), revision: 2, digest: 'external' }]) : original);
  try {
    const article = card(view, 'one'); changed = true;
    button(article, 'Approve for rehearsal').click(); await settle();
    assert.equal(view.calls.some(call => call.tool === 'apollo_live_review_draft'), false);
    assert.match(view.doc.getElementById('notice').textContent, /changed|failed/i);
    Object.defineProperty(view.dom.window.navigator, 'onLine', { configurable: true, value: false });
    view.dom.window.dispatchEvent(new view.dom.window.Event('offline'));
    assert.equal(button(article, 'Request execution').disabled, true);
    button(article, 'Request execution').click();
    assert.equal(view.calls.some(call => call.tool === 'apollo_live_execute_draft'), false);
  } finally { view.close(); }
});

test('#8135 pending approval disables competing actions until its request returns', async () => {
  let release;
  const original = fixture([draft('one')]);
  const view = await setup(original, async request => request.tool === 'apollo_live_review_draft'
    ? new Promise(resolve => { release = () => resolve(original); }) : original);
  try {
    const article = card(view, 'one'); button(article, 'Approve for rehearsal').click(); await settle();
    assert.ok(release); assert.equal(button(article, 'Approve for rehearsal').disabled, true);
    assert.equal(button(article, 'Reject').disabled, true);
    button(article, 'Approve for rehearsal').click(); button(article, 'Reject').click();
    assert.equal(view.calls.filter(call => call.tool === 'apollo_live_review_draft').length, 1);
    release(); await settle();
  } finally { release?.(); view.close(); }
});
