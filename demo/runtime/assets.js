// Ordered, single-flight first-use assets. Failed loads remain retryable.
(() => {
  const groups = {
    terminal: ['/vendor/xterm.css', '/vendor/xterm.js', '/vendor/xterm-addon-fit.js', '/vendor/xterm-addon-webgl.js'],
    diff: ['/vendor/diff2html.min.css', '/vendor/diff2html.min.js'],
    highlight: ['/vendor/highlight-github.min.css', '/vendor/highlight.min.js'],
    diagram: ['https://cdnjs.cloudflare.com/ajax/libs/mermaid/10.9.0/mermaid.min.js'],
    sessions: ['/demo-runtime/features/sessions.js', '/modules/sessions-workspace.css', '/modules/sessions-workspace.js'],
    // memtrace-panel.js is a boot script (dashboard init reads its globals); only the demo feature is first-use.
    memtrace: ['/demo-runtime/features/memtrace.js'],
    studio: ['/demo-runtime/features/image-studio.js'], sweep: ['/demo-runtime/features/sweep.js'],
  };
  const done = new Set(), pending = new Map(), resources = new Map();
  const asset = (url) => {
    if (resources.has(url)) return resources.get(url);
    const promise = new Promise((resolve, reject) => {
      const css = url.endsWith('.css');
      const el = document.createElement(css ? 'link' : 'script');
      if (css) { el.rel = 'stylesheet'; el.href = url; } else { el.src = url; el.async = false; }
      el.onload = resolve;
      el.onerror = () => { el.remove(); resources.delete(url); reject(new Error(`Demo asset failed: ${url}`)); };
      document.head.appendChild(el);
    });
    resources.set(url, promise);
    return promise;
  };
  window.__demoAssets = {
    loaded: (group) => done.has(group),
    load(group) {
      if (done.has(group)) return Promise.resolve();
      if (pending.has(group)) return pending.get(group);
      if (!groups[group]) return Promise.reject(new Error(`Unknown demo asset group: ${group}`));
      const promise = (async () => {
        // Sessions may attach a PTY immediately after mounting its workspace.
        if (group === 'sessions') await window.__demoAssets.load('terminal');
        for (const url of groups[group]) await asset(url);
        done.add(group);
      })().finally(() => pending.delete(group));
      pending.set(group, promise);
      return promise;
    },
  };
  // Modules registered after demo-chrome must precede the catch-all route.
  const route = window.__demo.route.bind(window.__demo);
  window.__demo.route = (method, pattern, handler) => {
    route(method, pattern, handler);
    const routes = window.__demo._routes;
    const fallback = routes.findIndex((r) => r.method === '*' && String(r.pattern) === '/.*/');
    if (fallback >= 0 && fallback < routes.length - 1) routes.splice(fallback, 0, routes.pop());
  };
  // Image media stays absent from boot; CSS visibility, not viewport proximity,
  // decides whether an illustration should be fetched.
  function images() {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target;
        if (!entry.isIntersecting) continue;
        el.src = el.dataset.demoSrc;
        delete el.dataset.demoSrc;
        observer.unobserve(el);
      }
    });
    const watching = new WeakSet();
    const watch = () => document.querySelectorAll('img[data-demo-src]').forEach((el) => {
      if (watching.has(el)) return;
      watching.add(el);
      observer.observe(el);
    });
    watch();
    new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
  }
  document.addEventListener('DOMContentLoaded', images, { once: true });
  // Progress counts completed resources in the boot manifest, including entries
  // loaded before this observer was installed. Network completion precedes ready.
  const nativeFetch = window.fetch.bind(window);
  const mobile = location.pathname.startsWith('/mobile/');
  let paths = null;
  const report = () => {
    if (!paths) return;
    const loaded = new Set(performance.getEntriesByType('resource').map((r) => new URL(r.name).pathname));
    loaded.add(mobile ? '/mobile/' : '/');
    const count = paths.filter((p) => loaded.has(p)).length;
    window.parent.postMessage({ type: 'orbit-demo:progress', loaded: count, total: paths.length }, '*');
  };
  nativeFetch('/preload-manifest.json').then((r) => r.json()).then((manifest) => {
    paths = manifest[mobile ? 'mobile' : 'desktop'];
    report();
  }).catch(() => { /* dev server has no built manifest */ });
  if (typeof PerformanceObserver !== 'undefined') {
    new PerformanceObserver(report).observe({ type: 'resource', buffered: true });
  }
})();
