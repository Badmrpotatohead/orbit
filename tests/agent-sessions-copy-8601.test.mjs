// Prompt #8601 — every message in a Session's conversation view has a visible Copy button,
// and each inline code span copies its own text.
//
// Run: node scripts/run-electron-node-test.mjs --test-force-exit \
//        tests/agent-sessions-copy-8601.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const g = globalThis;
g.window = g;
new Function(readFileSync(join(root, 'src/modules/agent-session-conversation.js'), 'utf8'))();
const C = g.OrbitAgentSessionConversation;

const dashboard = readFileSync(join(root, 'src/dashboard.html'), 'utf8');
const css = readFileSync(join(root, 'src/dashboard.css'), 'utf8');

// ── Plain-text conversion ──────────────────────────────────────────────────────────

test('proseCopyText keeps the original line breaks', () => {
  assert.equal(C.proseCopyText('first line\nsecond line\n\nthird after a blank'), 'first line\nsecond line\n\nthird after a blank');
  assert.equal(C.proseCopyText('a\r\nb\rc'), 'a\nb\nc');
});

test('proseCopyText takes off the markup the surface renders and nothing else', () => {
  assert.equal(C.proseCopyText('The thread ID is `c8e90a70-1f2e` (short code **9760**).'),
    'The thread ID is c8e90a70-1f2e (short code 9760).');
  assert.equal(C.proseCopyText('- item *one*\n- item_two'), '- item *one*\n- item_two');
  assert.equal(C.proseCopyText(''), '');
  assert.equal(C.proseCopyText(null), '');
});

test('proseCopyText leaves the text inside a code span exactly as written', () => {
  assert.equal(C.proseCopyText('run `npm run **build** --flag` now'), 'run npm run **build** --flag now');
  assert.equal(C.proseCopyText('a `x  y` b'), 'a x  y b');
});

test('proseCopyText copies a fenced block verbatim and drops only the fence lines', () => {
  const reply = 'Try this:\n```js\nconst a = `**keep**`;\n  if (a) {\n    go();\n  }\n```\nDone **now**.';
  assert.equal(C.proseCopyText(reply),
    'Try this:\nconst a = `**keep**`;\n  if (a) {\n    go();\n  }\nDone now.');
});

test('copyTextForItem: agent reply is converted, own message is verbatim, other kinds have none', () => {
  const K = C.ITEM_KINDS;
  assert.equal(C.copyTextForItem({ kind: K.PROSE, text: 'hi `x` **y**' }), 'hi x y');
  assert.equal(C.copyTextForItem({ kind: K.USER, text: 'keep `this` **as typed**\nline 2' }), 'keep `this` **as typed**\nline 2');
  assert.equal(C.copyTextForItem({ kind: K.TOOL, name: 'Bash' }), null);
  assert.equal(C.copyTextForItem({ kind: K.NOTICE, text: 'n' }), null);
  assert.equal(C.copyTextForItem(null), null);
});

// ── The painted surface and its handlers ───────────────────────────────────────────

function functionSource(name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(dashboard);
  assert.ok(match, `${name} must exist`);
  const bodyStart = dashboard.indexOf('{', match.index);
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) return dashboard.slice(match.index, index + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function surface({ writeText } = {}) {
  const written = [];
  const toasts = [];
  const buttons = [];
  const context = vm.createContext({
    _apolloAgentSessionState: { conv: null },
    _apolloAgentSessionConvModel: () => C,
    _apolloAgentSessionEscape: value => String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    navigator: { clipboard: { writeText: writeText || (async (text) => { written.push(text); }) } },
    document: { querySelectorAll: () => buttons, createElement: () => ({}), body: {} },
    window: { getSelection: () => ({ toString: () => '', anchorNode: null }) },
    showToast: (message, type) => toasts.push({ message, type }),
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  vm.runInContext([
    'const APOLLO_AS_COPIED_MS = 1600;',
    functionSource('_apolloAgentSessionInline'),
    functionSource('_apolloAgentSessionWriteClipboard'),
    functionSource('_apolloAgentSessionCopyLabel'),
    functionSource('_apolloAgentSessionCopyButtonHtml'),
    functionSource('_apolloAgentSessionSetCopyLabels'),
    functionSource('_apolloAgentSessionCopyItem'),
    functionSource('_apolloAgentSessionCopyCode'),
    functionSource('_apolloAgentSessionCodeKey'),
    functionSource('_apolloAgentSessionConvItemHtml'),
  ].join('\n'), context);
  return { context, written, toasts, buttons };
}

test('every agent reply and every own message paints a Copy button with no hover gate', () => {
  const { context } = surface();
  const prose = vm.runInContext(
    `_apolloAgentSessionConvItemHtml(_apolloAgentSessionConvModel(), { id: 'p1', kind: 'prose', text: 'hello' })`, context);
  const own = vm.runInContext(
    `_apolloAgentSessionConvItemHtml(_apolloAgentSessionConvModel(), { id: 'u1', kind: 'user', text: 'hi' })`, context);
  for (const html of [prose, own]) {
    assert.match(html, /<button type="button" class="apollo-as-copy"/);
    assert.match(html, />Copy<\/button>/);
  }
  assert.match(prose, /_apolloAgentSessionCopyItem\('p1'\)/);
  assert.match(prose, /aria-label="Copy this reply"/);
  assert.match(own, /aria-label="Copy your message"/);
  // Visible without hovering: the button's own rule has no opacity/visibility/display gate.
  const rule = /\.apollo-as-copy\s*\{[^}]*\}/.exec(css)?.[0] || '';
  assert.ok(rule, 'the Copy button rule must exist');
  assert.doesNotMatch(rule, /opacity|visibility|display:\s*none/);
  assert.doesNotMatch(css, /\.apollo-msg-wrap:hover\s+\.apollo-as-copy/);
});

test('an inline code span is a keyboard-reachable copy target for its own text', () => {
  const { context } = surface();
  const html = vm.runInContext(`_apolloAgentSessionInline('id is \`c8e90a70-1f2e\` ok')`, context);
  assert.match(html, /<code class="apollo-as-code-copy" role="button" tabindex="0"/);
  assert.match(html, /onclick="_apolloAgentSessionCopyCode\(this\)"/);
  assert.match(html, /onkeydown="_apolloAgentSessionCodeKey\(event,this\)"/);
  assert.match(html, />c8e90a70-1f2e<\/code>/);
});

test('Copy writes the converted reply, and shows Copied through state', async () => {
  const { context, written, buttons } = surface();
  context._apolloAgentSessionState.conv = { items: [{ id: 'p1', kind: 'prose', text: 'ID `abc-123`\nsecond **line**' }] };
  const button = { dataset: { copyId: 'p1' }, textContent: 'Copy' };
  buttons.push(button);
  await vm.runInContext(`_apolloAgentSessionCopyItem('p1')`, context);
  assert.deepEqual(written, ['ID abc-123\nsecond line']);
  assert.equal(button.textContent, 'Copied');
  assert.equal(vm.runInContext(`_apolloAgentSessionCopyLabel('p1')`, context), 'Copied');
  assert.equal(vm.runInContext(`_apolloAgentSessionCopyLabel('other')`, context), 'Copy');
});

test('a failed clipboard write says so instead of showing Copied', async () => {
  const { context, toasts, buttons } = surface({ writeText: async () => { throw new Error('denied'); } });
  context._apolloAgentSessionState.conv = { items: [{ id: 'p1', kind: 'prose', text: 'x' }] };
  const button = { dataset: { copyId: 'p1' }, textContent: 'Copy' };
  buttons.push(button);
  await vm.runInContext(`_apolloAgentSessionCopyItem('p1')`, context);
  assert.equal(button.textContent, 'Copy failed');
  assert.equal(toasts.length, 1);
  assert.equal(vm.runInContext(`_apolloAgentSessionCopyLabel('p1')`, context), 'Copy');
});

test('a code span copies exactly its text, and Enter or Space activates it', async () => {
  const { context, written } = surface();
  const attrs = {};
  const span = {
    textContent: 'npm run **build**',
    contains: () => false,
    setAttribute: (name) => { attrs[name] = true; },
    removeAttribute: (name) => { delete attrs[name]; },
  };
  context.span = span;
  await vm.runInContext('_apolloAgentSessionCopyCode(span)', context);
  assert.deepEqual(written, ['npm run **build**']);
  assert.ok(attrs['data-copied']);

  let prevented = 0;
  context.ev = (key) => ({ key, preventDefault: () => { prevented += 1; } });
  vm.runInContext(`_apolloAgentSessionCodeKey(ev('Tab'), span)`, context);
  assert.equal(prevented, 0);
  vm.runInContext(`_apolloAgentSessionCodeKey(ev('Enter'), span)`, context);
  vm.runInContext(`_apolloAgentSessionCodeKey(ev(' '), span)`, context);
  assert.equal(prevented, 2);
});

// ── Click-through in a real DOM ────────────────────────────────────────────────────
// The live dashboard cannot be driven from a queued run (no second Orbit, no UI
// automation), so this paints the real renderer's HTML into a jsdom document, wires the
// real handlers, clicks the real elements, and reads the clipboard stub back.

test('clicking Copy and a code span in a painted stream puts the right text on the clipboard', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><body><div id="stream"></div></body>', { runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  let clipboard = null;
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async (text) => { clipboard = text; } } });
  window.showToast = () => {};
  window.OrbitAgentSessionConversation = C;
  const reply = 'The thread ID is `c8e90a70-1f2e` (short code **9760**).\nSecond line.\n```\nnpm run **x**\n```';
  window._apolloAgentSessionState = { conv: { items: [
    { id: 'u1', kind: 'user', text: 'what is the id?' },
    { id: 'p1', kind: 'prose', text: reply },
  ] } };
  window.eval([
    'const _apolloAgentSessionConvModel = () => window.OrbitAgentSessionConversation;',
    'const APOLLO_AS_COPIED_MS = 1600;',
    "function _apolloAgentSessionEscape(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\"/g,'&quot;').replace(/\x27/g,'&#39;');}",
    functionSource('_apolloAgentSessionInline'),
    functionSource('_apolloAgentSessionWriteClipboard'),
    functionSource('_apolloAgentSessionCopyLabel'),
    functionSource('_apolloAgentSessionCopyButtonHtml'),
    functionSource('_apolloAgentSessionSetCopyLabels'),
    functionSource('_apolloAgentSessionCopyItem'),
    functionSource('_apolloAgentSessionCopyCode'),
    functionSource('_apolloAgentSessionCodeKey'),
    functionSource('_apolloAgentSessionConvItemHtml'),
    "document.getElementById('stream').innerHTML = _apolloAgentSessionState.conv.items.map((i) => _apolloAgentSessionConvItemHtml(_apolloAgentSessionConvModel(), i)).join('');",
  ].join('\n'));

  const buttons = [...window.document.querySelectorAll('.apollo-as-copy')];
  assert.equal(buttons.length, 2, 'one Copy button per message');

  // The agent reply's button, by click.
  buttons[1].click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(clipboard, 'The thread ID is c8e90a70-1f2e (short code 9760).\nSecond line.\nnpm run **x**');
  assert.equal(buttons[1].textContent, 'Copied');

  // The user's own message, as typed.
  buttons[0].click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(clipboard, 'what is the id?');

  // The thread ID's own span, by click and by keyboard.
  const span = window.document.querySelector('code.apollo-as-code-copy');
  assert.equal(span.textContent, 'c8e90a70-1f2e');
  span.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(clipboard, 'c8e90a70-1f2e');
  assert.ok(span.hasAttribute('data-copied'));
  clipboard = null;
  span.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(clipboard, 'c8e90a70-1f2e');
  window.close();
});
