import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('#5827 curated-model fields explicitly remain editable inside Electron drawers', () => {
  for (const id of ['dt-curated-provider', 'dt-curated-model']) {
    assert.match(dashboard, new RegExp(`id="${id}"[^>]*-webkit-app-region:no-drag`));
  }
  assert.match(dashboard, /input\.disabled = false/);
  assert.match(dashboard, /input\.readOnly = false/);
  assert.match(dashboard, /input\.focus\(\{ preventScroll: true \}\)/);
});

test('#5827 curated-model fields contain global keyboard shortcuts without cancelling input', () => {
  assert.match(dashboard, /input\.addEventListener\('keydown', \(event\) => event\.stopPropagation\(\)\)/);
  const tags = [...dashboard.matchAll(/<input id="dt-curated-(?:provider|model)"[^>]*>/g)].map((match) => match[0]);
  assert.equal(tags.length, 2);
  tags.forEach((tag) => assert.doesNotMatch(tag, /\b(?:disabled|readonly)\b/i));
});

test('#5827 shows the current Anthropic Opus 5 API model id', () => {
  assert.match(dashboard, /id="dt-curated-model"[^>]*placeholder="claude-opus-5"/);
});

test('#5827 clicking either field focuses it and ordinary typing remains uncancelled', () => {
  const start = dashboard.indexOf('function dtCuratedModelsEnableInputs()');
  const end = dashboard.indexOf('\n\nfunction dtCuratedModelsSetMessage', start);
  assert.ok(start >= 0 && end > start);

  const dom = new JSDOM(
    '<input id="dt-curated-provider"><input id="dt-curated-model">',
    { runScripts: 'outside-only' },
  );
  dom.window.eval(dashboard.slice(start, end));
  dom.window.dtCuratedModelsEnableInputs();

  for (const id of ['dt-curated-provider', 'dt-curated-model']) {
    const input = dom.window.document.getElementById(id);
    input.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true }));
    assert.equal(dom.window.document.activeElement, input);
    const keydown = new dom.window.KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true });
    input.dispatchEvent(keydown);
    assert.equal(keydown.defaultPrevented, false);
  }
});
