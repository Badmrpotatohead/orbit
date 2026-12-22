// scripts/cdp-scroll-tracer.mjs
// Scroll-jump tracer for the Orbit renderer.
//   node scripts/cdp-scroll-tracer.mjs          → installs the tracer (reload-proof)
//   node scripts/cdp-scroll-tracer.mjs read     → dumps recorded scroll actions
//   node scripts/cdp-scroll-tracer.mjs clear    → wipes the recorded trail
//
// Patches scrollIntoView, scrollTo/scroll, the scrollTop setter, and focus() to
// record what scrolled and the JS stack that caused it. Also records every page
// load/reload as an event, because a full reload resets scroll to the top and
// looks identical to a "jump".
//
// Survives reloads: the trail is persisted to sessionStorage, and the tracer is
// registered via Page.addScriptToEvaluateOnNewDocument so it auto-reinstalls on
// every navigation. Installed on ALL renderer windows.
import CDP from 'chrome-remote-interface';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let port = 9222;
try {
  const cfg = JSON.parse(readFileSync(join(homedir(), '.orbit', 'config.json'), 'utf8'));
  port = cfg.devtools?.remoteDebuggingPortActive ?? cfg.devtools?.remoteDebuggingPort ?? 9222;
} catch { /* default */ }

const mode = ['read', 'clear'].includes(process.argv[2]) ? process.argv[2] : 'install';

let targets;
try { targets = await CDP.List({ host: 'localhost', port }); }
catch (e) { console.log(`CDP unreachable on ${port}: ${e.message}`); process.exit(2); }
const pages = targets.filter(t => t.type === 'page' && !t.url.startsWith('devtools://'));
if (!pages.length) { console.log('no page target'); process.exit(3); }

// The tracer body. Runs both immediately and at document-start on every reload.
const INSTALL = String.raw`(() => {
  try {
    const saved = sessionStorage.getItem('__scrollTrace');
    window.__scrollTrace = saved ? JSON.parse(saved) : (window.__scrollTrace || []);
  } catch (e) { window.__scrollTrace = window.__scrollTrace || []; }

  const persist = () => { try { sessionStorage.setItem('__scrollTrace', JSON.stringify(window.__scrollTrace)); } catch (e) {} };
  const desc = (el) => {
    try {
      if (el && el.nodeType === 1) {
        return (el.id ? '#' + el.id
          : (el.className ? '.' + String(el.className).split(' ').filter(Boolean)[0]
          : el.tagName));
      }
      return String(el);
    } catch (e) { return '?'; }
  };
  const push = (kind, target, stack) => {
    const tdesc = desc(target);
    // Drop high-volume noise (sidebar re-render, memtrace daemon log, the
    // prompt-detail completions list) so the buffer keeps pipeline + page
    // scroll events instead of rolling them off. Jumps and loads always kept.
    if (!/UNATTRIBUTED|PAGE_LOAD|UNLOAD/.test(kind) &&
        (tdesc === '.flex-1' || tdesc === '#memtrace-daemon-output-log' || tdesc.indexOf('#pd-comp-list') === 0)) {
      return;
    }
    window.__scrollTrace.push({ kind: kind, target: tdesc, stack: stack || '', t: new Date().toISOString() });
    if (window.__scrollTrace.length > 1200) window.__scrollTrace.shift();
    persist();
  };
  const rec = (kind, target) => {
    window.__lastHookedScroll = Date.now();
    const stack = (new Error().stack || '').split('\n').slice(2, 14).map(s => s.trim()).filter(Boolean).join('  <<  ');
    push(kind, target, stack);
  };

  // Record this document load. navType tells reload vs navigate.
  let navType = 'navigate';
  try {
    const nav = performance.getEntriesByType('navigation')[0];
    if (nav && nav.type) navType = nav.type;
  } catch (e) {}
  push('PAGE_LOAD[' + navType + '] ' + location.search, 'document', '');

  // Guard on a v2-specific flag so this installs cleanly even on a renderer that
  // still carries the v1 tracer (v1's hooks remain underneath; v2's outer hooks
  // set __lastHookedScroll, which is what the unattributed-jump monitor needs).
  if (window.__scrollTracerV2) return 'rehydrated (' + window.__scrollTrace.length + ' entries)';
  window.__scrollTracerV2 = true;
  window.__scrollTracerInstalled = true;
  window.__lastHookedScroll = 0;
  window.__lastUserInput = 0;

  // Track genuine user scroll input so we don't flag the user's own scrolling.
  ['wheel', 'keydown', 'touchmove', 'pointerdown', 'mousedown'].forEach(function (t) {
    window.addEventListener(t, function () { window.__lastUserInput = Date.now(); }, true);
  });

  const sIV = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function () { rec('scrollIntoView', this); return sIV.apply(this, arguments); };

  const sTo = Element.prototype.scrollTo;
  if (sTo) Element.prototype.scrollTo = function () { rec('scrollTo(' + JSON.stringify([].slice.call(arguments)) + ')', this); return sTo.apply(this, arguments); };
  const sScroll = Element.prototype.scroll;
  if (sScroll) Element.prototype.scroll = function () { rec('scroll(' + JSON.stringify([].slice.call(arguments)) + ')', this); return sScroll.apply(this, arguments); };
  const sBy = Element.prototype.scrollBy;
  if (sBy) Element.prototype.scrollBy = function () { rec('scrollBy(' + JSON.stringify([].slice.call(arguments)) + ')', this); return sBy.apply(this, arguments); };

  const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  if (d && d.set) Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true, get: d.get,
    set: function (v) {
      let before; try { before = d.get.call(this); } catch (e) { before = '?'; }
      window.__lastHookedScroll = Date.now();
      const stack = (new Error().stack || '').split('\n').slice(2, 14).map(s => s.trim()).filter(Boolean).join('  <<  ');
      const r = d.set.call(this, v);
      let applied; try { applied = d.get.call(this); } catch (e) { applied = '?'; }
      push('scrollTop ' + before + '->' + v + (String(applied) !== String(v) ? ' (browser clamped to ' + applied + ')' : ''), this, stack);
      return r;
    },
  });

  const foc = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function () { rec('focus', this); return foc.apply(this, arguments); };

  // A reload/navigation about to happen is itself a jump — record it with its cause.
  window.addEventListener('beforeunload', function () { push('UNLOAD (reload/navigate imminent)', 'document', ''); }, true);

  // Catch scroll changes that NO hooked JS call caused and the user did NOT
  // initiate — browser reflow / scroll-anchoring / scrollHeight-clamp jumps.
  // Watches the pipeline list AND the page scroller, so a jump on either is
  // caught even if the pipeline list itself stayed put.
  const _rpMonTargets = [
    { name: '#rp-pipeline-list', get: () => document.getElementById('rp-pipeline-list') },
    { name: 'page', get: () => document.scrollingElement || document.documentElement },
  ];
  const _rpMonState = new Map();
  setInterval(function () {
    const now = Date.now();
    for (const t of _rpMonTargets) {
      const el = t.get();
      if (!el) { _rpMonState.delete(t.name); continue; }
      const prev = _rpMonState.get(t.name);
      const cur = el.scrollTop;
      if (prev && prev.el === el && prev.top !== cur) {
        const sinceHook = now - (window.__lastHookedScroll || 0);
        const sinceUser = now - (window.__lastUserInput || 0);
        if (sinceHook > 700 && sinceUser > 350) {
          push('UNATTRIBUTED-JUMP ' + prev.top + '->' + cur + ' on ' + t.name + ' (no JS scroll call, no user input)', el,
            'browser-driven: DOM rebuild / scroll-anchoring / scrollHeight clamp');
        }
      }
      _rpMonState.set(t.name, { el: el, top: cur });
    }
  }, 80);

  return 'scroll tracer installed (v3: before-values + unattributed-jump monitor on pipeline list AND page)';
})()`;

if (mode === 'install') {
  let installed = 0;
  for (const target of pages) {
    try {
      const client = await CDP({ target, host: 'localhost', port });
      await client.Page.enable();
      await client.Runtime.enable();
      // Auto-reinstall on every future document (survives reloads).
      await client.Page.addScriptToEvaluateOnNewDocument({ source: INSTALL });
      // Install into the current document right now.
      const r = await client.Runtime.evaluate({ expression: INSTALL, returnByValue: true });
      console.log(`  ${target.url.slice(0, 64)}  =>  ${r.result?.value ?? JSON.stringify(r.result)}`);
      await client.close();
      installed++;
    } catch (e) {
      console.log(`  ${target.url.slice(0, 64)}  =>  ERR ${e.message}`);
    }
  }
  console.log(`\nTracer armed on ${installed}/${pages.length} window(s). Reload-proof. Use Orbit normally, then run: node scripts/cdp-scroll-tracer.mjs read`);
} else if (mode === 'clear') {
  for (const target of pages) {
    try {
      const client = await CDP({ target, host: 'localhost', port });
      await client.Runtime.enable();
      await client.Runtime.evaluate({ expression: `(()=>{window.__scrollTrace=[];try{sessionStorage.removeItem('__scrollTrace')}catch(e){}return 'cleared'})()` });
      await client.close();
    } catch (e) { /* ignore */ }
  }
  console.log('trail cleared on all windows');
} else {
  // read — merge the trail from every window, dedup, sort by time.
  const all = [];
  for (const target of pages) {
    try {
      const client = await CDP({ target, host: 'localhost', port });
      await client.Runtime.enable();
      const r = await client.Runtime.evaluate({
        expression: `JSON.stringify(window.__scrollTrace || JSON.parse(sessionStorage.getItem('__scrollTrace')||'[]'))`,
        returnByValue: true,
      });
      let trace = [];
      try { trace = JSON.parse(r.result?.value || '[]'); } catch { /* empty */ }
      for (const e of trace) all.push(e);
      await client.close();
    } catch (e) { /* ignore */ }
  }
  const seen = new Set();
  const merged = all
    .filter(e => { const k = e.t + '|' + e.kind + '|' + e.stack; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => String(a.t).localeCompare(String(b.t)));
  console.log(`=== ${merged.length} scroll actions recorded ===\n`);
  for (const e of merged) {
    console.log(`[${String(e.t).slice(11, 23)}]  ${e.kind}  ->  ${e.target}`);
    console.log(`    ${e.stack}\n`);
  }
}
