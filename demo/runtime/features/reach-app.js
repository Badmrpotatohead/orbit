// Orbit demo mode — the runtime of the Reach plugin's own pages (panel.html, editor.html), loaded INSIDE their iframes.
// Owner: reach workstream. Not in manifest.json: serve-demo.mjs / build-demo.mjs put it into the two plugin pages they serve at
// /plugins/orbit-reach/ (publicReachText), before the page's own script.
//
// The pages talk to Orbit the way the real ones do: fetch('/api/plugins/orbit-reach/call-tool') for every plugin tool and
// /vault/orbit-reach.<KEY> for credentials. In the product the Orbit server answers both. Here the dashboard's runtime does
// (features/reach.js, the same origin, one window up): this file hands exactly those two kinds of request to the parent page's fetch,
// which the dashboard's shim answers. Nothing else of the plugin is touched, and every other request (its own CSS, icon, fonts) goes
// to the network as usual.
//
// The pop-out editor is an iframe "window" the dashboard runtime draws over the dashboard; window.close() (its own Close button)
// asks the dashboard to take it down.
(() => {
  'use strict';
  let host = null;
  try { host = window.parent !== window && window.parent.__demo ? window.parent : null; } catch { host = null; }
  if (!host) return; // opened on its own: no demo runtime to answer it
  const OURS = /^\/(api\/plugins\/orbit-reach\/call-tool|vault\/orbit-reach\.)/;
  const own = window.fetch.bind(window);
  window.fetch = (input, init) => {
    let path = '';
    try { path = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, location.href).pathname; } catch { /* keep '' */ }
    if (!OURS.test(path)) return own(input, init);
    const opts = { ...(init || {}) };
    delete opts.signal; // an AbortSignal of this window means nothing to the parent's fetch
    return host.fetch(path + (typeof input === 'string' && input.includes('?') ? input.slice(input.indexOf('?')) : ''), opts);
  };
  if (/\/editor\.html$/.test(location.pathname)) {
    window.close = () => { try { host.__demo.reach.closeEditor(window); } catch { /* the overlay stays */ } };
  }
})();
