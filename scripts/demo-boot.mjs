// Demo-only HTML transforms. The desktop renderer remains untouched.
export const lazyGroups = {
  terminal: ['/vendor/xterm.css', '/vendor/xterm.js', '/vendor/xterm-addon-fit.js', '/vendor/xterm-addon-webgl.js'],
  diff: ['/vendor/diff2html.min.css', '/vendor/diff2html.min.js'],
  highlight: ['/vendor/highlight-github.min.css', '/vendor/highlight.min.js'],
  diagram: ['/vendor/mermaid.min.js'],
  sessions: ['/demo-runtime/features/sessions.js', '/modules/sessions-workspace.css', '/modules/sessions-workspace.js'],
  // memtrace-panel.js stays in the boot: renderSidebar() and Mission Control read its globals during init().
  memtrace: ['/demo-runtime/features/memtrace.js'],
  studio: ['/demo-runtime/features/image-studio.js'],
  sweep: ['/demo-runtime/features/sweep.js'],
};

export function demoBootHtml(html) {
  const lazy = new Set(Object.values(lazyGroups).flat());
  html = html.replace(/<(script|link)\b([^>]*?)(?:src|href)=["']([^"']+)["']([^>]*)>(?:<\/script>)?/gi, (tag, kind, before, url) => {
    return lazy.has(url.startsWith('modules/') ? '/' + url : url) ? '' : tag;
  });
  // Hidden onboarding illustrations still trigger parser downloads. Remove their
  // src until the element becomes visible; keep the URL for first-use loading.
  html = html.replace(/(<img\b[^>]*?)\bsrc=(["'])([^"']+)\2/gi, (tag, prefix, quote, url) =>
    /onboarding\/|Qubic\.png|sidebar-icon\.png|orbit-pass16-v2-deepgreen\.png/.test(url) ? `${prefix}data-demo-src=${quote}${url}${quote}` : tag);
  html = html.replace('/vendor/fonts/fonts.css', '/demo-runtime/fonts/fonts.css');
  html = html.replace("document.body.classList.toggle('compact-titlebar', width < requiredWidth)", "document.body.classList.remove('compact-titlebar')");
  // The manifest loads the asset manager immediately after the shim.
  html = html.replace('</head>', '<link rel="stylesheet" href="/demo-runtime/layout.css"></head>');
  // The Memtrace drawer bootstrap is dormant until the drawer is opened.
  html = html.replace('initMemtracePanel(); // memtrace sidebar bootstrap', '/* Demo: Memtrace initializes on first use. */ // memtrace sidebar bootstrap');
  const gates = {
    createCliTab: 'terminal', createCodeSessionTab: 'terminal', loadPdCliContent: 'terminal',
    _showGitDiffOverlay: 'diff', apolloRunShellBlock: 'terminal',
    _apolloAgentSessionOpenReturn: 'terminal', _apolloAgentSessionMountTerminalSurface: 'terminal', _openPtyReplayModal: 'terminal',
    enterMemtraceMode: 'memtrace', enterImageStudioMode: 'studio', enterSweepMode: 'sweep',
  };
  for (const [name, group] of Object.entries(gates)) {
    const re = new RegExp(`((?:async )?function ${name}\\([^\\n]*?\\)\\s*\\{)`);
    html = html.replace(re, `$1\nif (!window.__demoAssets.loaded('${group}')) return window.__demoAssets.load('${group}').then(() => ${name}.apply(this, arguments));`);
  }
  // The launch caller is async: mount the byte surface before attaching its socket.
  html = html.replace('_apolloAgentSessionMountTerminal();', "await window.__demoAssets.load('terminal'); _apolloAgentSessionMountTerminal();");
  // Mermaid preview is a synchronous renderer; replay it once the library arrives.
  html = html.replace("} else if (type === 'mermaid') {", "} else if (type === 'mermaid') {\nif (!window.__demoAssets.loaded('diagram')) { window.__demoAssets.load('diagram').then(renderPreviewContent); return; }");
  // Highlighter callers expect a synchronous void method, so defer that method.
  html = html.replace('<script src="modules/state.js"></script>', '<script src="modules/state.js"></script><script>window.hljs={highlightElement(el){window.__demoAssets.load("highlight").then(()=>window.hljs.highlightElement(el));}};window.enterSessionsMode=function(...args){return window.__demoAssets.load("sessions").then(()=>window.enterSessionsMode(...args));};window.renderMemtraceView=function(...args){return window.__demoAssets.load("memtrace").then(()=>{window.initMemtracePanel();return window.renderMemtraceView(...args);});};</script>');
  return html;
}
