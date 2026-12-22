// #7207 — dashboard fixture test: the top #claude-auth-banner must hide itself on a
// `claude-auth-restored` SSE event instead of relying solely on manual Dismiss, and the
// `claude-auth-failed` handler must show a server-supplied honest message when present.
//
// This extracts the exact SSE-handler source from dashboard.html (by string boundary,
// the same technique tests/quota-claude-warning-cause.test.mjs already uses) and
// evaluates it against a minimal DOM/SSE-router stub — no live browser required, per
// this project's static-fallback verification policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractAuthBannerHandlers(source) {
  const start = source.indexOf(`_sseRouter.on('claude-auth-failed', function(evt) {`);
  assert.notEqual(start, -1, 'claude-auth-failed handler should exist');
  const end = source.indexOf(`_sseRouter.on('builder_status_changed'`, start);
  assert.notEqual(end, -1, 'claude-auth-failed handler block should have a stable next-handler boundary');
  return source.slice(start, end);
}

function makeFakeElement() {
  return { style: { display: '' }, textContent: '' };
}

function buildHarness() {
  const elements = {
    'claude-auth-banner': makeFakeElement(),
    'claude-auth-banner-message': makeFakeElement(),
  };
  const handlers = {};
  const refreshCalls = [];
  const fakeDocument = {
    getElementById: (id) => elements[id] || null,
  };
  const fakeSseRouter = {
    on: (event, cb) => { handlers[event] = cb; },
  };
  const refreshQuotaSnapshot = (reason) => { refreshCalls.push(reason); };

  const fn = new Function(
    'document', '_sseRouter', 'refreshQuotaSnapshot', 'console',
    extractAuthBannerHandlers(dashboard),
  );
  fn(fakeDocument, fakeSseRouter, refreshQuotaSnapshot, console);

  return { elements, handlers, refreshCalls };
}

test('claude-auth-failed shows the banner with the default text when no message is supplied', () => {
  const { elements, handlers } = buildHarness();
  elements['claude-auth-banner-message'].textContent = 'Claude authentication expired. Run claude login in your terminal to restore.';
  handlers['claude-auth-failed']({});
  assert.equal(elements['claude-auth-banner'].style.display, 'flex');
  assert.match(elements['claude-auth-banner-message'].textContent, /authentication expired/);
});

test('claude-auth-failed shows the server-supplied honest message when present', () => {
  const { elements, handlers } = buildHarness();
  handlers['claude-auth-failed']({ message: 'Claude token expires in 3 min and could not be refreshed (refresh-failed:exit-1).' });
  assert.equal(elements['claude-auth-banner'].style.display, 'flex');
  assert.equal(
    elements['claude-auth-banner-message'].textContent,
    'Claude token expires in 3 min and could not be refreshed (refresh-failed:exit-1).',
  );
});

test('claude-auth-restored hides the banner and forces a fresh quota snapshot', () => {
  const { elements, handlers, refreshCalls } = buildHarness();
  elements['claude-auth-banner'].style.display = 'flex';
  assert.equal(typeof handlers['claude-auth-restored'], 'function', 'claude-auth-restored must be registered');
  handlers['claude-auth-restored']();
  assert.equal(elements['claude-auth-banner'].style.display, 'none');
  assert.deepEqual(refreshCalls, ['claude-auth-restored']);
});
