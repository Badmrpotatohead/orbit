import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

// The banner is a <section> whose class sets display:flex. An author display rule
// beats the UA sheet's [hidden]{display:none}, so the element ignored its own
// hidden attribute and rendered on EVERY first launch -- showing the static text
// in the markup ("Protection was not set up", empty detail) regardless of what the
// installer did, including a clean success with every agent configured.
test('the protection banner obeys its hidden attribute', () => {
  assert.match(dashboard, /\.flo-dcg-outcome\[hidden\]\s*\{\s*display:\s*none\s*!important/);
});

// Two other elements in this file already needed the same workaround. If a third
// appears, it should be found here rather than by a user seeing a phantom panel.
test('no other hidden element is defeated by its own display rule', () => {
  const cssEnd = dashboard.indexOf('</style>', dashboard.indexOf('<style'));
  const css = dashboard.slice(0, cssEnd > 0 ? cssEnd : 200000);
  const display = new Map();
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const value = /(?<![-\w])display\s*:\s*([a-z-]+)/.exec(m[2]);
    if (!value || value[1] === 'none') continue;
    for (const sel of m[1].split(',')) {
      const name = sel.trim();
      if (name && !name.startsWith('@')) display.set(name, value[1]);
    }
  }
  const offenders = [];
  for (const m of dashboard.matchAll(/<\w+([^>]*\bhidden\b[^>]*)>/g)) {
    const id = /id="([^"]+)"/.exec(m[1]);
    const classes = [...m[1].matchAll(/class="([^"]+)"/g)].flatMap((c) => c[1].split(/\s+/));
    for (const name of [...(id ? [`#${id[1]}`] : []), ...classes.map((c) => `.${c}`)]) {
      if (!display.has(name)) continue;
      if (dashboard.includes(`${name}[hidden]`)) continue;
      offenders.push(`${name} (display:${display.get(name)})`);
    }
  }
  assert.deepEqual([...new Set(offenders)], [],
    'these elements set the hidden attribute but their own CSS keeps them visible');
});
