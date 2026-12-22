// Orbit demo mode — Image Studio / Sivants Studio: dashboard side. Owner: features workstream.
//
// What the real dashboard does (src/dashboard.html renderImageStudioView, ~line 81793):
//   * enterImageStudioMode() shows #image-studio-mode-panel and calls renderImageStudioView().
//   * renderImageStudioView() polls GET /image-studio/status until { configured, running }, reads
//     status.health.origin and sets #image-studio-mode-frame.src = <origin>/?orbit_embedded=1&orbit_port=...&orbit_project=...
//   * after the frame loads it calls GET /image-studio/skew; the toolbar "Restart backend" button POSTs /image-studio/restart.
// Image Studio is a separate local app (port 4854) that the shim cannot reach. Two implementations sit behind that iframe:
//
//   REAL (preferred): scripts/serve-demo.mjs / build-demo.mjs serve Image Studio's own front-end, renderer/index.html, read-only
//   from a checkout of its repository at /image-studio-app/ with a runtime of its own injected (features/image-studio-app.js:
//   fixtures for Studio's backend routes, a timed generation). The server sets window.__demoImageStudioApp when that checkout
//   exists. This file then (a) answers the three dashboard routes below, (b) rewrites the iframe's src to the mount, and
//   (c) drives the app through iframe.contentWindow.__studioApp for the scenes `studio` and `studio-generate`.
//
//   STAND-IN (fallback, no checkout found): a srcdoc document written from the dashboard's own description of Studio (modes,
//   passes, providers, credits; see landing/src/components/panels/ImageStudio.astro and the is_* tool schemas in src/mcp-server.js)
//   and registered with demo.page() so the iframe that points at localhost:4854 receives it.
//
// All artwork is original procedural art (demo/runtime/media/studio/). NOTHING here calls an image or video generator:
// "generating" only reveals pre-drawn files with a timed, simulated progress.
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;
  const U = S.util || { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), iso: (m = 0) => new Date(Date.now() - m * 60000).toISOString() };
  const fx = demo.fixtures;
  const MEDIA = '/demo-runtime/media/studio/';

  // ── dashboard routes ────────────────────────────────────────────────────
  fx['GET /image-studio/status'] = {
    configured: true, running: true, port: 4854, pid: 20412, configSource: 'config',
    health: { healthy: true, port: 4854, origin: 'http://localhost:4854', path: '/api/health', status: 200 },
  };
  fx['GET /image-studio/skew'] = { reachable: true, supported: true, stale: false, message: null };
  demo.route('POST', /^\/image-studio\/restart$/, () => ({ ok: true, pid: 20877, previousPid: 20412, port: 4854 }));
  fx['GET http://localhost:4854/api/health'] = { ok: true, service: 'image-studio' };

  // ── catalog ─────────────────────────────────────────────────────────────
  // kind: image | icon | video | skybox | world | pixel.  mins = minutes ago.  cost is in credits.
  const A = (o) => o;
  const ASSETS = [
    A({ id: 'img-sunrise', kind: 'image', src: 'img-sunrise.webp', w: 768, h: 432, title: 'Paper-cut mountain valley at sunrise', prompt: 'Paper-cut mountain valley at sunrise, layered ridges, soft mist, warm peach sky, small pine trees in the foreground', model: 'FLUX1.1 [pro]', project: 'Acme Web', mins: 14, cost: 4, winner: true, seed: 482211, pass: 14 }),
    A({ id: 'icon-note', kind: 'icon', src: 'icon-note.webp', w: 1024, h: 1024, title: 'Notes app icon, folded page, mint gradient', prompt: 'App icon, white folded page with three text lines on a mint-to-emerald gradient, soft shadow, rounded square', model: 'Recraft V3', project: 'Pocket Notes', mins: 22, cost: 2, winner: true, seed: 91833 }),
    A({ id: 'vid-canyon', kind: 'video', src: 'vid-canyon.webp', w: 1280, h: 720, dur: '0:05', title: 'Drone flight over a desert canyon at golden hour', prompt: 'Slow drone flight over a layered desert canyon at golden hour, long shadows, drifting dust', model: 'Kling 2.1', project: 'Scratchpad', mins: 31, cost: 46, seed: 70419 }),
    A({ id: 'sky-sunset', kind: 'skybox', src: 'sky-sunset.webp', w: 8192, h: 4096, title: 'Dusk sky over a quiet harbor', prompt: 'Dusk sky with long stratus clouds lit from below, warm horizon glow, calm and empty', model: 'Skybox · Fantasy Landscape', project: 'Scratchpad', mins: 48, cost: 15, seed: 33120 }),
    A({ id: 'img-pedestal', kind: 'image', src: 'img-pedestal.webp', w: 512, h: 512, title: 'Product pedestal with a terracotta sphere', prompt: 'Product photography stage, stacked cream podiums, terracotta sphere, two small pastel cubes, soft studio light', model: 'GPT Image 1.5', project: 'Acme Web', mins: 63, cost: 4, seed: 66302 }),
    A({ id: 'world-archipelago', kind: 'world', src: 'world-archipelago.webp', w: 640, h: 400, title: 'Low-poly archipelago, snow peaks, calm sea', prompt: 'A small low-poly archipelago with a snow-capped central peak, sandy shores and a calm sea', model: 'World gen', project: 'Scratchpad', mins: 71, cost: 80, seed: 12908 }),
    A({ id: 'icon-leaf', kind: 'icon', src: 'icon-leaf.webp', w: 1024, h: 1024, title: 'Leaf glyph, green gradient app icon', prompt: 'App icon, white leaf glyph with a centre vein on a lime-to-green gradient', model: 'Recraft V3', project: 'Pocket Notes', mins: 118, cost: 2, seed: 91834 }),
    A({ id: 'icon-check', kind: 'icon', src: 'icon-check.webp', w: 1024, h: 1024, title: 'Checkmark in a circle, blue gradient', prompt: 'App icon, white circle with a grey checkmark on a sky-to-royal-blue gradient', model: 'Recraft V3', project: 'Pocket Notes', mins: 118, cost: 2, seed: 91835 }),
    A({ id: 'img-waves', kind: 'image', src: 'img-waves.webp', w: 768, h: 432, title: 'Abstract indigo waves, hero background', prompt: 'Abstract layered waves in indigo and cyan, soft gradients, thin highlight lines, calm and modern', model: 'FLUX Dev', project: 'Acme Web', mins: 176, cost: 3, winner: true, seed: 55120 }),
    A({ id: 'pix-tiles', kind: 'pixel', src: 'pix-tiles.webp', w: 64, h: 64, title: 'Forest tileset, grass to dirt, 16px', prompt: 'Top-down forest tileset, grass to dirt and water transitions, 16 px tiles, basic shading', model: 'Pixel Art · tileset', project: 'Scratchpad', mins: 190, cost: 10, seed: 8841 }),
    A({ id: 'icon-pencil', kind: 'icon', src: 'icon-pencil.webp', w: 1024, h: 1024, title: 'Pencil glyph, amber gradient app icon', prompt: 'App icon, white pencil at 45 degrees on an amber gradient', model: 'Recraft V3', project: 'Pocket Notes', mins: 118, cost: 2, seed: 91836 }),
    A({ id: 'vid-neon', kind: 'video', src: 'vid-neon.webp', w: 1280, h: 720, dur: '0:08', title: 'Rainy neon street, slow dolly', prompt: 'Slow dolly down a rainy neon-lit street at night, reflections on wet asphalt, distant traffic', model: 'Veo 3 Fast', project: 'Scratchpad', mins: 244, cost: 58, seed: 70420 }),
    A({ id: 'img-botanical', kind: 'image', src: 'img-botanical.webp', w: 432, h: 640, title: 'Botanical line pattern on cream', prompt: 'Botanical pattern, leafy branches with small terracotta berries, flat vector style on a cream background, for packaging', model: 'Recraft V3', project: 'Acme Web', mins: 300, cost: 4, seed: 44021 }),
    A({ id: 'sky-night', kind: 'skybox', src: 'sky-night.webp', w: 8192, h: 4096, title: 'Aurora over a frozen plain', prompt: 'Clear polar night with a green aurora band over a frozen plain, faint stars', model: 'Skybox · Sci-Fi', project: 'Scratchpad', mins: 355, cost: 15, seed: 33121 }),
    A({ id: 'icon-bookmark', kind: 'icon', src: 'icon-bookmark.webp', w: 1024, h: 1024, title: 'Bookmark glyph, rose gradient app icon', prompt: 'App icon, white bookmark ribbon on a rose-to-crimson gradient', model: 'Recraft V3', project: 'Pocket Notes', mins: 118, cost: 2, seed: 91837 }),
    A({ id: 'img-islands', kind: 'image', src: 'img-islands.webp', w: 768, h: 432, title: 'Floating islands above the clouds', prompt: 'Floating grassy islands with small trees above soft clouds, a thin waterfall, bright morning light', model: 'FLUX Dev', project: 'Scratchpad', mins: 420, cost: 3, seed: 55121 }),
    A({ id: 'pix-sprites', kind: 'pixel', src: 'pix-sprites.webp', w: 64, h: 32, title: 'Treasure chest, slime and heart sprites', prompt: 'Pixel art sprite sheet: wooden treasure chest closed and open, green slime idle frames, red heart pickup', model: 'Pixel Art · sprites', project: 'Scratchpad', mins: 470, cost: 10, seed: 8842 }),
    A({ id: 'world-dunes', kind: 'world', src: 'world-dunes.webp', w: 640, h: 400, title: 'Terracotta mesa world at sunset', prompt: 'A terracotta mesa world with green valleys and a pale rock summit at sunset', model: 'World gen', project: 'Scratchpad', mins: 540, cost: 80, seed: 12909 }),
    A({ id: 'icon-star', kind: 'icon', src: 'icon-star.webp', w: 1024, h: 1024, title: 'Star glyph, violet gradient app icon', prompt: 'App icon, white five-point star on a lilac-to-violet gradient', model: 'Recraft V3', project: 'Pocket Notes', mins: 118, cost: 2, seed: 91838 }),
    A({ id: 'img-city', kind: 'image', src: 'img-city.webp', w: 768, h: 432, title: 'Night city skyline with teal and magenta neon', prompt: 'Night city skyline, lit windows, teal and magenta neon signs, wet street reflections, big pale moon', model: 'FLUX1.1 [pro]', project: 'Scratchpad', mins: 1440, cost: 4, seed: 482215 }),
    A({ id: 'vid-lake', kind: 'video', src: 'vid-lake.webp', w: 1280, h: 720, dur: '0:05', title: 'Time-lapse clouds over an alpine lake', prompt: 'Time-lapse of low clouds rolling over an alpine lake, pine forest in the foreground', model: 'Kling 2.1', project: 'Scratchpad', mins: 1500, cost: 46, seed: 70421 }),
    A({ id: 'img-synth', kind: 'image', src: 'img-synth.webp', w: 512, h: 512, title: 'Retro sunset grid, synthwave', prompt: 'Synthwave sunset with a striped sun, mountain silhouette and a glowing perspective grid', model: 'FLUX Schnell', project: 'Scratchpad', mins: 1580, cost: 1, seed: 20871 }),
    A({ id: 'sky-alien', kind: 'skybox', src: 'sky-alien.webp', w: 8192, h: 4096, title: 'Twin suns and a ringed planet', prompt: 'Teal alien sky with two suns and a large ringed purple planet, rust-red ground', model: 'Skybox · Dreamlike', project: 'Scratchpad', mins: 1700, cost: 15, seed: 33122 }),
    A({ id: 'world-lagoon', kind: 'world', src: 'world-lagoon.webp', w: 640, h: 400, title: 'Lagoon village under a purple dusk', prompt: 'A lagoon with teal highlands, sandy beaches and a purple dusk sky', model: 'World gen', project: 'Scratchpad', mins: 2900, cost: 80, seed: 12910 }),
    A({ id: 'img-aurora', kind: 'image', src: 'img-aurora.webp', w: 432, h: 640, title: 'Aurora over a mirror lake, portrait', prompt: 'Portrait aurora over a still mirror lake, dark ridge line, reflected colours', model: 'FLUX Dev', project: 'Scratchpad', mins: 2950, cost: 3, seed: 55122 }),
    A({ id: 'img-autumn', kind: 'image', src: 'img-autumn.webp', w: 512, h: 512, title: 'Autumn ridge lines in warm haze', prompt: 'Autumn mountain ridges in warm haze, rose and plum layers, pale sun, dark pines', model: 'FLUX Dev', project: 'Acme Web', mins: 3000, cost: 3, seed: 55123 }),
    A({ id: 'vid-islands', kind: 'video', src: 'vid-islands.webp', w: 1280, h: 720, dur: '0:05', title: 'Camera push-in through floating islands', prompt: 'Camera pushes in between floating islands, clouds parting, bright morning light', model: 'Kling 2.1', project: 'Scratchpad', mins: 4300, cost: 46, seed: 70422 }),
  ];
  // The four variations the live generation reveals (scene `studio-generate`).
  const GEN_PROMPT = 'Paper-cut mountain valley at sunrise, soft mist, warm peach to teal gradient';
  // what the real front-end's guided flow is asked for (features/image-studio-app.js answers it with two painterly workshop views)
  const APP_GEN_PROMPT = 'A cosy timber-framed workshop at dusk, brass instruments on the workbench, warm lantern glow, violet sky';
  const GENERATED = ['gen-a', 'gen-b', 'gen-c', 'gen-d'].map((id, i) => ({
    id, kind: 'image', src: id + '.webp', w: 768, h: 432, title: GEN_PROMPT, prompt: GEN_PROMPT, model: 'FLUX Dev', project: 'Acme Web', mins: 0, cost: 3, seed: 482910 + i, pass: 15, isNew: true,
  }));
  const MODELS = [
    { id: 'flux-schnell', label: 'Fast · FLUX Schnell', price: 0.003 },
    { id: 'flux-dev', label: 'Balanced · FLUX Dev', price: 0.03, rec: true },
    { id: 'flux-pro', label: 'Quality · FLUX1.1 [pro]', price: 0.04 },
    { id: 'recraft-v3', label: 'Design · Recraft V3', price: 0.04 },
    { id: 'gpt-image-1-5', label: 'Detail · GPT Image 1.5', price: 0.04 },
  ];
  const DATA = { assets: ASSETS, generated: GENERATED, models: MODELS, media: MEDIA, prompt: GEN_PROMPT, credits: 18450, lastPass: 14 };

  // ── the iframe document ─────────────────────────────────────────────────
  const REAL = typeof window.__demoImageStudioApp === 'string' ? window.__demoImageStudioApp : null;
  const isStudioFrame = (u) => (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.port === '4854' || /^\/is(\/|$)/.test(u.pathname);
  if (REAL) {
    // The iframe keeps its real URL (a same-origin page), only the address changes: <origin>/?orbit_embedded=1&... -> /image-studio-app/?...
    // demo-chrome.js wraps setAttribute/src on top of these (it loads later) and falls through to them for a URL it has no page for.
    const toMount = (v) => {
      try {
        const u = new URL(v, location.href);
        if (u.port === '4854' || (u.origin === location.origin && u.pathname === '/' && u.searchParams.get('orbit_embedded') === '1')) return REAL + u.search;
      } catch { /* not a URL */ }
      return v;
    };
    const setAttr = HTMLIFrameElement.prototype.setAttribute;
    HTMLIFrameElement.prototype.setAttribute = function (name, value) {
      if (this.id === 'image-studio-mode-frame' && String(name).toLowerCase() === 'src') value = toMount(value);
      return setAttr.call(this, name, value);
    };
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
    if (srcDesc && srcDesc.set) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        configurable: true, enumerable: srcDesc.enumerable, get: srcDesc.get,
        set(v) { srcDesc.set.call(this, this.id === 'image-studio-mode-frame' ? toMount(v) : v); },
      });
    }
  } else {
    demo.page(isStudioFrame, (u) => studioDocument(u));
  }

  function studioDocument(u) {
    const slug = u.searchParams.get('orbit_project') || 'acme-web';
    const names = { 'acme-web': 'Acme Web', 'acme-api': 'Acme API', 'pocket-notes': 'Pocket Notes' };
    const data = { ...DATA, project: names[slug] || 'Acme Web', embedded: u.searchParams.get('orbit_embedded') === '1' };
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sivants Studio</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/vendor/fonts/fonts.css"><style>${STUDIO_CSS}</style></head>
<body><div id="app"></div>
<script>(${studioViewer.toString()})(${JSON.stringify(data).replace(/</g, '\\u003c')});</script></body></html>`;
  }

  // ── scenes ──────────────────────────────────────────────────────────────
  const sleep = U.sleep;
  async function waitFor(fn, ms = 20000, step = 80) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* not ready */ } await sleep(step); }
    return null;
  }
  // Opens the Studio workspace and waits for whichever implementation is mounted. Resolves to
  // { app } (the real front-end: window.__studioApp of the iframe) or { standin } (the srcdoc stand-in: window.__studio).
  async function openStudio() {
    if (typeof enterImageStudioMode !== 'function') return null;
    if (!window._imageStudioModeActive) {
      const btn = document.getElementById('coord-mode-btn-image-studio');
      if (btn) btn.click(); else enterImageStudioMode();
    }
    const frame = await waitFor(() => {
      const f = document.getElementById('image-studio-mode-frame');
      const w = f && f.contentWindow;
      try { if (w && ((w.__studioApp && w.__studioApp.ready) || (w.__studio && w.__studio.ready))) return f; } catch { /* cross-origin while loading */ }
      return null;
    }, 30000);
    if (!frame) return null;
    const w = frame.contentWindow;
    return w.__studioApp && w.__studioApp.ready ? { app: w.__studioApp } : { standin: w.__studio };
  }
  demo.studio = { open: openStudio };

  demo.scenes['studio'] = {
    title: 'Sivants Studio: Image Mode with the latest passes restored, the favourites panel and the credits balance',
    run: async () => {
      const st = await openStudio();
      if (!st) return;
      if (st.app) { await st.app.show('image-results'); return; }
      st.standin.reset();
      st.standin.setMode('library');
    },
  };
  demo.scenes['studio-generate'] = {
    title: 'Sivants Studio: say what you want, read the plan, then the variations arrive (two in the real app, four in the stand-in)',
    run: async () => {
      const st = await openStudio();
      if (!st) return;
      if (st.app) {
        // The product's front door: say what you want, read Apollo's plan, say go.
        await st.app.show('image-entry');
        await sleep(600);
        await st.app.typePrompt(APP_GEN_PROMPT, 1700, 'img-ask-input');
        await sleep(450);
        st.app.make();
        await sleep(3600); // Apollo "puts a plan together", the plan card is shown
        st.app.confirmPlan();
        return;
      }
      st.standin.reset();
      st.standin.setMode('image');
      await sleep(500);
      await st.standin.typePrompt(GEN_PROMPT, 1500);
      await sleep(350);
      st.standin.clickGenerate();
    },
  };

  // More views of the real front-end (only when it is mounted): the other tabs, each on a project that has something in them.
  if (REAL) {
    const view = (name, title, run) => {
      demo.scenes[name] = { title, run: async () => { const st = await openStudio(); if (st && st.app) await run(st.app); } };
    };
    view('studio-workshop', 'Sivants Studio: Image Mode, the prompt workshop with model, variations, aspect ratio and the recent images', async (app) => {
      await app.show('image-manual');
      await sleep(500);
      await app.typePrompt('Cosy timber-framed workshop at dusk, brass instruments on a workbench, a map on the wall, warm lantern glow', 1500);
    });
    view('studio-icons', 'Sivants Studio: Icon Gen on Acme Web, the icon list, then three takes per icon and a winner picked for each', async (app) => {
      await app.show('icons-list');
      await sleep(1600);
      await app.show('icons');
      await sleep(1100);
      await app.pickWinners(520);
    });
    view('studio-workshop-models', 'Sivants Studio: the prompt workshop stepping through its Provider list (FLUX Dev, Ideogram 4.0, GPT Image 1.5)', async (app) => {
      await app.show('image-manual');
      await sleep(500);
      await app.typePrompt('Cosy timber-framed workshop at dusk, brass instruments on a workbench, a map on the wall, warm lantern glow', 1200);
      await sleep(500);
      await app.cycleProviders();
    });
    view('studio-animate', 'Sivants Studio: Animate a project picture, Image to Video with it as the start frame', async (app) => {
      await app.show('animate');
      await sleep(600);
    });
    view('studio-editor-fill', 'Sivants Studio: the Editor with a project picture, AI tools open on Fill & extend', async (app) => {
      await app.show('editor');
      await sleep(900);
      await app.editorFill();
    });
    view('studio-video', 'Sivants Studio: Video Mode, a finished clip next to the project history', async (app) => { await app.show('video'); });
    view('studio-editor', 'Sivants Studio: the Editor with a picture from the project loaded', async (app) => { await app.show('editor'); });
  }

  // ────────────────────────────────────────────────────────────────────
  // Everything below runs INSIDE the srcdoc iframe (serialised with toString()): no closure access.
  // ────────────────────────────────────────────────────────────────────
  const STUDIO_CSS = `
:root{--surface:#fbf9f4;--card:#fff;--cont:#f0eee9;--cont-hi:#e8e5de;--ink:#1b1c19;--ink2:#554336;--mut:#85766a;--line:rgba(136,115,100,.26);
--primary:#8d4b00;--primary-soft:rgba(141,75,0,.1);--ok:#2f7d4f;--ok-bg:rgba(47,125,79,.12);--amber:#c77700;}
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;overflow:hidden;background:var(--surface);color:var(--ink);font-family:'Plus Jakarta Sans',system-ui,sans-serif;font-size:13px;-webkit-font-smoothing:antialiased}
button,input,textarea,select{font:inherit;color:inherit}
button{background:none;border:0;cursor:pointer}
.ms{font-family:'Material Symbols Outlined';font-weight:400;font-style:normal;font-size:18px;line-height:1;letter-spacing:normal;text-transform:none;display:inline-block;white-space:nowrap;-webkit-font-feature-settings:'liga';font-feature-settings:'liga';vertical-align:middle;user-select:none}
.mono{font-family:'Geist Mono',ui-monospace,Consolas,monospace}
#app{height:100%;display:flex;flex-direction:column}
.top{height:52px;flex:none;display:flex;align-items:center;gap:12px;padding:0 18px;background:var(--cont);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px}.brand .logo{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,#c77700,#8d4b00);color:#fff;display:grid;place-items:center}
.brand b{font-size:16px;letter-spacing:-.01em}.brand small{display:block;font-size:10px;color:var(--mut);letter-spacing:.14em;text-transform:uppercase;margin-top:1px}
.chip{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 11px;border-radius:999px;background:var(--card);border:1px solid var(--line);font-size:11.5px;font-weight:600;color:var(--ink2);white-space:nowrap}
.chip .ms{font-size:15px;color:var(--mut)}.chip.ok{background:var(--ok-bg);border-color:transparent;color:var(--ok)}.chip.ok .ms{color:var(--ok)}
.chip.pri{background:var(--primary-soft);border-color:transparent;color:var(--primary)}.chip.pri .ms{color:var(--primary)}
.sp{flex:1}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:36px;padding:0 16px;border-radius:999px;font-weight:700;font-size:12.5px;border:1px solid var(--line);background:var(--card);color:var(--ink);white-space:nowrap}
.btn:hover{background:var(--cont)}.btn.primary{background:var(--primary);border-color:var(--primary);color:#fff}.btn.primary:hover{filter:brightness(1.08)}.btn.wide{flex:1}.btn[disabled]{opacity:.6;cursor:default}.btn .ms{font-size:17px}
.tabs{height:42px;flex:none;display:flex;align-items:flex-end;gap:4px;padding:0 18px;border-bottom:1px solid var(--line);background:var(--surface)}
.tab{height:36px;padding:0 14px;display:flex;align-items:center;gap:7px;font-weight:700;font-size:12.5px;color:var(--mut);border-bottom:2px solid transparent;margin-bottom:-1px}
.tab:hover{color:var(--ink)}.tab.on{color:var(--primary);border-bottom-color:var(--primary)}.tab .ms{font-size:17px}.tab .n{font-size:10px;font-weight:800;background:var(--cont-hi);color:var(--ink2);border-radius:999px;padding:1px 6px}
.tab.sep{margin-left:auto}
.body{flex:1;min-height:0;display:flex}
.ctl{width:292px;flex:none;border-right:1px solid var(--line);background:var(--cont);overflow:auto;padding:14px 16px 16px;display:flex;flex-direction:column;gap:13px}
.lbl{font-size:10px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:var(--mut);margin-bottom:6px;display:flex;justify-content:space-between;align-items:center}
.box{background:var(--card);border:1px solid var(--line);border-radius:14px}
.prompt{padding:11px 12px 9px}.prompt textarea{width:100%;height:78px;border:0;outline:0;resize:none;background:transparent;font-size:13.5px;line-height:1.45}
.prompt textarea::placeholder{color:#a3968a}
.ptools{display:flex;gap:14px;border-top:1px solid var(--line);padding-top:8px;margin-top:4px;font-size:11px;color:var(--mut);font-weight:600}.ptools span{display:flex;align-items:center;gap:5px}.ptools .ms{font-size:15px}
.sel{display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:12px;background:var(--card);border:1px solid var(--line);font-size:12.5px;font-weight:700;position:relative;cursor:pointer}
.sel .ms{color:var(--mut);font-size:17px}.sel .star{color:var(--amber)}.sel .rec{margin-left:auto;font-size:9.5px;font-weight:800;background:#fdecc8;color:#8a5a00;border-radius:5px;padding:2px 6px}
.menu{position:absolute;left:0;right:0;top:calc(100% + 4px);background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:0 10px 30px rgba(60,35,10,.18);z-index:20;padding:5px}
.menu div{padding:8px 10px;border-radius:8px;font-weight:600;display:flex;align-items:center;gap:8px}.menu div:hover{background:var(--cont)}.menu div.on{background:var(--primary-soft);color:var(--primary)}.menu small{margin-left:auto;color:var(--mut)}
.row2{display:flex;gap:12px}.row2>div{flex:1}
.pills{display:flex;gap:6px}.pill{flex:1;height:30px;border-radius:999px;border:1px solid var(--line);background:var(--card);font-weight:800;font-size:12px;color:var(--mut)}.pill.on{background:var(--primary);border-color:var(--primary);color:#fff}
.seg{display:flex;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:2px}.seg button{flex:1;height:28px;border-radius:999px;font-size:11px;font-weight:700;color:var(--mut)}.seg button.on{background:var(--primary);color:#fff}
.est{display:flex;justify-content:space-between;font-size:11.5px;color:var(--ink2);padding:0 2px}.est b{color:var(--ink)}
.fld{width:100%;border:1px solid var(--line);background:var(--card);border-radius:10px;padding:8px 10px;font-size:12.5px;outline:0}
.list{display:flex;flex-direction:column;gap:2px}.li{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:10px;font-weight:600;font-size:12.5px;cursor:pointer}.li:hover{background:rgba(255,255,255,.6)}.li.on{background:var(--card);box-shadow:0 1px 3px rgba(60,35,10,.1)}
.li .n{margin-left:auto;font-size:11px;color:var(--mut);font-weight:700}.li .ms{font-size:17px;color:var(--mut)}.li.on .ms{color:var(--primary)}
.dot{width:9px;height:9px;border-radius:50%;flex:none}
.gal{flex:1;min-width:0;overflow:auto;padding:14px 18px 24px}
.gh{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px}.gh h2{font-size:17px;letter-spacing:-.015em;margin-right:6px}
.srch{display:flex;align-items:center;gap:7px;height:30px;padding:0 12px;border-radius:999px;background:var(--card);border:1px solid var(--line);color:var(--mut);font-size:12px;width:210px}.srch .ms{font-size:16px}
.fc{height:28px;padding:0 12px;border-radius:999px;border:1px solid var(--line);background:var(--card);font-weight:700;font-size:11.5px;color:var(--ink2);display:inline-flex;align-items:center;gap:6px}
.fc.on{background:var(--ink);border-color:var(--ink);color:#fff}.fc .n{opacity:.6;font-weight:800}
.mason{column-width:176px;column-gap:12px}
.tile{position:relative;break-inside:avoid;margin-bottom:12px;border-radius:12px;overflow:hidden;background:var(--cont-hi);cursor:pointer;box-shadow:0 1px 3px rgba(60,35,10,.12);display:block;width:100%;border:2px solid transparent;transition:transform .15s,box-shadow .15s}
.tile:hover{transform:translateY(-2px);box-shadow:0 8px 22px rgba(60,35,10,.2)}.tile.sel{border-color:var(--primary);box-shadow:0 0 0 3px rgba(141,75,0,.18)}
.tile img{display:block;width:100%;height:auto}.tile.pix img{image-rendering:pixelated}
.tile.k-icon{background:repeating-conic-gradient(#ece8e0 0 25%,#f7f4ee 0 50%) 0 0/16px 16px;padding:16px}.tile.k-icon img{border-radius:0;filter:drop-shadow(0 4px 8px rgba(0,0,0,.18))}
.badge{position:absolute;left:8px;bottom:8px;display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:6px;background:rgba(27,28,25,.74);color:#fff;font-size:10px;font-weight:800;letter-spacing:.04em;backdrop-filter:blur(4px)}.badge .ms{font-size:13px}
.win{position:absolute;right:8px;top:8px;width:24px;height:24px;border-radius:50%;background:rgba(255,255,255,.92);color:#d98a00;display:grid;place-items:center;box-shadow:0 1px 4px rgba(0,0,0,.25)}.win .ms{font-size:16px;font-variation-settings:'FILL' 1}
.newb{position:absolute;left:8px;top:8px;height:20px;padding:0 8px;border-radius:6px;background:var(--primary);color:#fff;font-size:10px;font-weight:800;letter-spacing:.06em;display:flex;align-items:center}
.play{position:absolute;left:50%;top:50%;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;background:rgba(255,255,255,.88);color:var(--ink);display:grid;place-items:center;box-shadow:0 2px 12px rgba(0,0,0,.3)}.play .ms{font-size:26px;font-variation-settings:'FILL' 1}
.cap{position:absolute;left:0;right:0;bottom:0;padding:26px 10px 8px 10px;background:linear-gradient(transparent,rgba(20,12,6,.72));color:#fff;font-size:11px;font-weight:600;line-height:1.3;opacity:0;transition:opacity .15s}.tile:hover .cap{opacity:1}.tile:hover .badge{opacity:0}
.cap small{display:block;font-weight:500;opacity:.8;margin-top:2px}
.pass{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:12px 14px 14px;margin-bottom:18px;box-shadow:0 2px 10px rgba(60,35,10,.06)}
.ph{display:flex;align-items:center;gap:8px;margin-bottom:11px;flex-wrap:wrap}.ph b{font-size:13.5px}.ph .pt{color:var(--ink2);font-size:12px;max-width:360px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ph .st{display:flex;align-items:center;gap:7px;font-size:12px;font-weight:700;color:var(--primary)}.ph .st.done{color:var(--ok)}
.spin{width:14px;height:14px;border-radius:50%;border:2px solid rgba(141,75,0,.25);border-top-color:var(--primary);animation:sp .8s linear infinite;display:inline-block}@keyframes sp{to{transform:rotate(360deg)}}
.prow{display:grid;gap:12px}
.prow.single{grid-template-columns:minmax(0,560px) 1fr;gap:18px;align-items:start}.prow .tile{margin-bottom:0}.pmain .gt,.pmain .tile{max-width:560px}.pinfo p{font-size:12px;line-height:1.5;color:var(--ink2);margin-bottom:12px}.pinfo .acts{max-width:330px}
.gt{position:relative;border-radius:10px;overflow:hidden;background:#d9d3c8;aspect-ratio:16/9}.gt img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transition:filter .12s linear,opacity .3s}
.gt.q{background:linear-gradient(110deg,#e4ded3 30%,#f2eee6 50%,#e4ded3 70%);background-size:220% 100%;animation:shim 1.4s linear infinite}@keyframes shim{to{background-position-x:-220%}}
.gt .pc{position:absolute;left:0;right:0;bottom:0;padding:8px 10px;display:flex;align-items:center;gap:8px;font-size:11px;font-weight:800;color:#fff;background:linear-gradient(transparent,rgba(20,12,6,.65))}
.gt .pc i{flex:1;height:4px;border-radius:9px;background:rgba(255,255,255,.3);overflow:hidden}.gt .pc i b{display:block;height:100%;background:#fff;border-radius:9px}
.gt .qt{position:absolute;inset:0;display:grid;place-items:center;color:var(--mut);font-size:11px;font-weight:700}
.gt.done{cursor:pointer;box-shadow:0 1px 4px rgba(60,35,10,.2)}.gt.done:hover{outline:2px solid var(--primary)}.gt.done.sel{outline:3px solid var(--primary)}
.pmeta{display:flex;gap:10px;margin-top:10px;font-size:11px;color:var(--mut);align-items:center;flex-wrap:wrap}.pmeta .mono{font-size:11px}
.det{width:304px;flex:none;border-left:1px solid var(--line);background:var(--surface);overflow:auto;padding:14px 16px 20px}
.dp{border-radius:12px;overflow:hidden;background:var(--cont-hi);margin-bottom:12px;position:relative;border:1px solid var(--line)}.dp img{width:100%;display:block}.dp.k-icon{background:repeating-conic-gradient(#ece8e0 0 25%,#f7f4ee 0 50%) 0 0/16px 16px;padding:34px}.dp.pix img{image-rendering:pixelated}
.det h3{font-size:14px;line-height:1.35;letter-spacing:-.01em;margin-bottom:6px}.det p{font-size:11.5px;line-height:1.5;color:var(--ink2);margin-bottom:12px}
.dl{display:grid;grid-template-columns:78px 1fr;gap:6px 8px;font-size:11.5px;margin-bottom:14px}.dl dt{color:var(--mut);font-weight:700}.dl dd{font-weight:600;color:var(--ink)}
.acts{display:grid;grid-template-columns:1fr 1fr;gap:6px}.acts .btn{height:32px;font-size:11.5px;padding:0 10px}
.x{position:absolute;right:8px;top:8px;width:26px;height:26px;border-radius:50%;background:rgba(255,255,255,.92);display:grid;place-items:center;z-index:2;box-shadow:0 1px 4px rgba(0,0,0,.25)}.x .ms{font-size:16px}
.toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:#2b2118;color:#fff7ea;padding:9px 16px;border-radius:999px;font-weight:700;font-size:12px;box-shadow:0 8px 28px rgba(0,0,0,.28);z-index:50;display:flex;gap:8px;align-items:center;white-space:nowrap}
.hint{font-size:11px;color:var(--mut);line-height:1.5}
.chk{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;padding:4px 2px}.chk i{width:15px;height:15px;border-radius:5px;border:1.5px solid var(--mut);display:grid;place-items:center;font-style:normal}.chk i.on{background:var(--primary);border-color:var(--primary);color:#fff}.chk i .ms{font-size:12px}
`;

  function studioViewer(D) {
  try { const L = parent.__demo && parent.__demo.log && parent.__demo.log.errors; if (L) { window.addEventListener('error', (e) => L.push({ kind: 'iframe-error', msg: String(e.message), at: 'studio-viewer:' + e.lineno })); window.addEventListener('unhandledrejection', (e) => L.push({ kind: 'iframe-rejection', msg: String((e.reason && (e.reason.stack || e.reason.message)) || e.reason).split('\n')[0] })); } } catch (e) { /* standalone */ }
    const $ = (s, r) => (r || document).querySelector(s);
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const KIND = {
      image: { label: 'Images', one: 'IMG', icon: 'image' }, icon: { label: 'Icons', one: 'ICON', icon: 'apps' }, video: { label: 'Video', one: 'VIDEO', icon: 'movie' },
      skybox: { label: 'Skyboxes', one: '360°', icon: 'panorama_photosphere' }, world: { label: 'Worlds', one: '3D', icon: 'deployed_code' }, pixel: { label: 'Pixel Art', one: 'PIXEL', icon: 'videogame_asset' },
    };
    const MODES = [['image', 'Image', 'image', 'image'], ['video', 'Video', 'movie', 'video'], ['icon', 'Icon Gen', 'apps', 'icon'], ['pixel', 'Pixel Art', 'videogame_asset', 'pixel'], ['skybox', 'Skybox', 'panorama_photosphere', 'skybox'], ['world', 'World', 'deployed_code', 'world']];
    const PROJ_COLOR = { 'Acme Web': '#0EA5E9', 'Pocket Notes': '#10B981', Scratchpad: '#a3968a', 'Acme API': '#F59E0B' };
    const ago = (m) => (m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago');
    const fmtN = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

    const st = {
      mode: 'library', filter: 'all', project: 'all', winners: false, sel: null, assets: D.assets.map((a) => Object.assign({}, a)),
      pass: { no: D.lastPass, prompt: 'Paper-cut mountain valley at sunrise', model: 'FLUX1.1 [pro]', aspect: 'landscape', ids: ['img-sunrise'], mins: 14, cost: 4, secs: 2.1, tiles: null },
      prompt: '', modelId: 'flux-dev', variations: 4, aspect: 'landscape', style: 'Default', menu: null, credits: D.credits, gen: null,
      icon: { session: 'Pocket Notes · app icon v2' }, pix: 'tileset-topdown', sky: 'Fantasy Landscape', vid: 'Kling 2.1', dur: '5 s',
    };
    const byId = (id) => st.assets.find((a) => a.id === id) || D.generated.find((a) => a.id === id);
    const model = () => D.models.find((m) => m.id === st.modelId);
    const PASSNO = { video: 11, pixel: 9, skybox: 8, world: 7, icon: 12 };
    function latestPass() {
      if (st.mode === 'library') return null;
      if (st.mode === 'image') return { no: st.pass.no, model: st.pass.model, title: '“' + st.pass.prompt + '”', ids: st.pass.ids, secs: st.pass.secs };
      const of = st.assets.filter((a) => a.kind === st.mode).sort((x, y) => x.mins - y.mins); if (!of.length) return null;
      if (st.mode === 'icon') return { no: PASSNO.icon, model: of[0].model, title: 'Pocket Notes · app icon v2', ids: of.map((a) => a.id), secs: 9.4 };
      return { no: PASSNO[st.mode], model: of[0].model, title: '“' + of[0].title + '”', ids: [of[0].id], secs: st.mode === 'world' ? 96.2 : st.mode === 'video' ? 41.3 : 6.8 };
    }
    const passIds = () => { if (st.gen && st.mode === 'image') return st.gen.tiles.map((x) => x.id); const L = latestPass(); return L ? L.ids : []; };
    const kindFor = (mode) => (mode === 'library' ? null : mode);
    const visible = () => st.assets.filter((a) => (!kindFor(st.mode) || a.kind === kindFor(st.mode)) && (st.mode !== 'library' || st.filter === 'all' || a.kind === st.filter) && (st.project === 'all' || a.project === st.project) && (!st.winners || a.winner))
      .filter((a) => !(st.mode === 'image' && passIds().indexOf(a.id) >= 0)).sort((x, y) => x.mins - y.mins);

    // ── pieces ────────────────────────────────────────────────────────────
    function renderTop() {
      $('.top').innerHTML = '<div class="brand"><div class="logo"><span class="ms">palette</span></div><div><b>Sivants Studio</b><small>Images &middot; video &middot; worlds</small></div></div>'
        + '<span class="chip"><span class="dot" style="background:' + (PROJ_COLOR[D.project] || '#0EA5E9') + '"></span>' + esc(D.project) + '<span class="ms">unfold_more</span></span>'
        + (D.embedded ? '<span class="chip ok"><span class="ms">sync</span>Synced from Orbit</span>' : '')
        + '<span class="sp"></span><span class="chip pri"><span class="ms">toll</span><span id="credits">' + fmtN(st.credits) + '</span> credits</span>'
        + '<span class="chip"><span class="ms">bolt</span>3 providers online</span>';
    }
    function renderTabs() {
      const cnt = (k) => st.assets.filter((a) => a.kind === k).length;
      $('.tabs').innerHTML = MODES.map((m) => '<button class="tab' + (st.mode === m[0] ? ' on' : '') + '" data-m="' + m[0] + '"><span class="ms">' + m[2] + '</span>' + m[1] + '</button>').join('')
        + '<button class="tab sep' + (st.mode === 'library' ? ' on' : '') + '" data-m="library"><span class="ms">photo_library</span>Library<span class="n">' + st.assets.length + '</span></button>';
      $('.tabs').querySelectorAll('.tab').forEach((b) => { b.onclick = () => api.setMode(b.dataset.m); });
    }
    const sel = (key, label, items, extra) => '<div class="sel" data-sel="' + key + '"><span class="star ms">auto_awesome</span><span style="white-space:nowrap">' + esc(label) + '</span>' + (extra || '') + '<span class="ms" style="margin-left:' + (extra ? '6px' : 'auto') + '">expand_more</span>'
      + (st.menu === key ? '<div class="menu">' + items.map((i) => '<div class="' + (i.on ? 'on' : '') + '" data-v="' + esc(i.v) + '">' + esc(i.t) + (i.s ? '<small>' + esc(i.s) + '</small>' : '') + '</div>').join('') + '</div>' : '') + '</div>';
    function controlsHtml() {
      const gen = st.gen && st.gen.active;
      const m = model(), total = (m.price * st.variations).toFixed(2);
      if (st.mode === 'library') {
        const counts = {}; st.assets.forEach((a) => { counts[a.project] = (counts[a.project] || 0) + 1; });
        const projs = [['all', 'All projects', st.assets.length]].concat(Object.keys(counts).map((p) => [p, p, counts[p]]));
        const kinds = Object.keys(KIND);
        return '<div><div class="lbl">Projects</div><div class="list">' + projs.map((p) => '<div class="li' + (st.project === p[0] ? ' on' : '') + '" data-proj="' + esc(p[0]) + '">' + (p[0] === 'all' ? '<span class="ms">folder_open</span>' : '<span class="dot" style="background:' + (PROJ_COLOR[p[0]] || '#999') + '"></span>') + esc(p[1]) + '<span class="n">' + p[2] + '</span></div>').join('') + '</div></div>'
          + '<div><div class="lbl">Asset type</div><div class="list">' + kinds.map((k) => '<div class="li' + (st.filter === k ? ' on' : '') + '" data-kind="' + k + '"><span class="ms">' + KIND[k].icon + '</span>' + KIND[k].label + '<span class="n">' + st.assets.filter((a) => a.kind === k).length + '</span></div>').join('') + '</div></div>'
          + '<div><div class="lbl">Show</div><div class="chk" data-win="1"><i class="' + (st.winners ? 'on' : '') + '">' + (st.winners ? '<span class="ms">check</span>' : '') + '</i>Winners only</div><div class="chk"><i></i>Include archived</div></div>'
          + '<div class="box" style="padding:12px"><div class="lbl" style="margin-bottom:4px">This month</div><div style="display:flex;justify-content:space-between;font-size:12px;margin-top:6px"><span>Generations</span><b>' + (146 + (st.gen && st.gen.finished ? 4 : 0)) + '</b></div><div style="display:flex;justify-content:space-between;font-size:12px;margin-top:6px"><span>Credits used</span><b>1,812</b></div><div style="display:flex;justify-content:space-between;font-size:12px;margin-top:6px"><span>Winners kept</span><b>' + (20 + st.assets.filter((a) => a.winner).length) + '</b></div></div>';
      }
      const btns = (mode) => '<div class="est"><span>' + mode[0] + '</span><b>' + mode[1] + '</b></div><div style="display:flex;gap:8px"><button class="btn wide" data-act="preview"><span class="ms">visibility</span>Preview</button><button class="btn primary wide" id="gen-btn"' + (gen ? ' disabled' : '') + '><span class="ms">' + (gen ? 'hourglass_top' : 'auto_awesome') + '</span>' + (gen ? 'Generating…' : 'Generate') + '</button></div>';
      if (st.mode === 'image') {
        return '<div><div class="lbl">Prompt</div><div class="box prompt"><textarea id="prompt" placeholder="Describe your creative vision…">' + esc(st.prompt) + '</textarea><div class="ptools"><span><span class="ms">person_add</span>+ character</span><span><span class="ms">image</span>Use reference image</span></div></div></div>'
          + '<div><div class="lbl">Provider' + (m.rec ? '<span style="color:#8a5a00;letter-spacing:.04em">&#9733; Recommended</span>' : '') + '</div>' + sel('model', m.label, D.models.map((x) => ({ v: x.id, t: x.label, s: '~$' + x.price, on: x.id === st.modelId })), '<small style="margin-left:auto;color:var(--mut);font-weight:600">$' + m.price + '</small>') + '</div>'
          + '<div class="row2"><div><div class="lbl">Variations</div><div class="pills">' + [1, 2, 3, 4].map((n) => '<button class="pill' + (st.variations === n ? ' on' : '') + '" data-var="' + n + '">' + n + '</button>').join('') + '</div></div><div><div class="lbl">Style</div>' + sel('style', st.style, ['Default', 'Paper-cut', 'Cinematic', 'Isometric', 'Line art'].map((x) => ({ v: x, t: x, on: x === st.style }))) + '</div></div>'
          + '<div><div class="lbl">Aspect ratio</div><div class="seg">' + [['square', 'Square'], ['landscape', 'Landscape'], ['portrait', 'Portrait']].map((x) => '<button data-asp="' + x[0] + '" class="' + (st.aspect === x[0] ? 'on' : '') + '">' + x[1] + '</button>').join('') + '</div></div>'
          + btns([st.variations + ' image' + (st.variations === 1 ? '' : 's'), '~$' + total + ' · ' + Math.round(total * 100) + ' credits'])
          + '<div><div class="lbl">Recent prompts</div><div class="list">' + [['Paper-cut mountain valley at sunrise', 'FLUX1.1 [pro] · 14 min ago'], ['Product pedestal with a terracotta sphere', 'GPT Image 1.5 · 1 h ago'], ['Abstract indigo waves, hero background', 'FLUX Dev · 3 h ago']].map((r) => '<div class="li" style="cursor:default;align-items:flex-start"><span class="ms" style="margin-top:1px">history</span><span style="min-width:0"><span style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px">' + r[0] + '</span><small style="color:var(--mut);font-weight:500;font-size:10.5px">' + r[1] + '</small></span></div>').join('') + '</div></div>';
      }
      if (st.mode === 'video') {
        return '<div><div class="lbl">Prompt</div><div class="box prompt"><textarea placeholder="Describe the shot…"></textarea><div class="ptools"><span><span class="ms">image</span>Image to video</span><span><span class="ms">person_add</span>+ character</span></div></div></div>'
          + '<div><div class="lbl">Provider</div>' + sel('vid', st.vid, ['Kling 2.1', 'Veo 3 Fast'].map((x) => ({ v: x, t: x, on: x === st.vid }))) + '</div>'
          + '<div class="row2"><div><div class="lbl">Duration</div><div class="seg">' + ['5 s', '8 s', '10 s'].map((x) => '<button class="' + (st.dur === x ? 'on' : '') + '" data-dur="' + x + '">' + x + '</button>').join('') + '</div></div></div>' + btns(['1 clip · ' + st.dur, '~$0.46 · 46 credits']);
      }
      if (st.mode === 'icon') {
        return '<div><div class="lbl">Icon session</div><div class="sel"><span class="ms" style="color:var(--primary)">folder_special</span>' + esc(st.icon.session) + '<span class="ms" style="margin-left:auto">expand_more</span></div></div>'
          + '<div><div class="lbl">Icons in this batch<span style="letter-spacing:0">6</span></div><div class="box" style="padding:4px 8px">' + [['note', 'Folded page, three lines'], ['pencil', 'Pencil at 45 degrees'], ['leaf', 'Leaf with centre vein'], ['check', 'Checkmark in a circle'], ['bookmark', 'Bookmark ribbon'], ['star', 'Five-point star']].map((r) => '<div class="li" style="cursor:default"><b class="mono" style="width:62px;font-size:11px">' + r[0] + '</b><span style="font-weight:500;color:var(--ink2);font-size:11.5px">' + r[1] + '</span></div>').join('') + '</div></div>'
          + '<div class="row2"><div><div class="lbl">Style</div>' + sel('istyle', 'Glossy gradient', [{ v: 'g', t: 'Glossy gradient', on: true }, { v: 'f', t: 'Flat' }]) + '</div></div>' + btns(['6 icons', '~$0.12 · 12 credits']);
      }
      if (st.mode === 'pixel') {
        const tools = ['tileset-topdown', 'tileset-sidescroller', 'tileset-isometric', 'map-objects', 'object-1dir', 'object-8dir', 'object-states', 'object-animation', 'sprites'];
        return '<div><div class="lbl">Generator</div><div class="list">' + tools.map((t) => '<div class="li' + (st.pix === t ? ' on' : '') + '" data-pix="' + t + '"><span class="ms">' + (t.indexOf('tileset') === 0 ? 'grid_view' : 'sprint') + '</span><span class="mono" style="font-size:11.5px">' + t + '</span></div>').join('') + '</div></div>'
          + '<div class="row2"><div><div class="lbl">Tile size</div><div class="seg"><button class="on">16</button><button>32</button></div></div></div>' + btns(['1 tileset', '~$0.10 · 10 credits']);
      }
      if (st.mode === 'skybox') {
        return '<div><div class="lbl">Prompt</div><div class="box prompt"><textarea placeholder="Describe the sky…"></textarea></div></div>'
          + '<div><div class="lbl">Style</div>' + sel('sky', st.sky, ['Fantasy Landscape', 'Sci-Fi', 'Dreamlike', 'Anime Art Style'].map((x) => ({ v: x, t: x, on: x === st.sky }))) + '</div>'
          + '<div class="hint">Skyboxes are equirectangular 8192 × 4096 panoramas. Drop one into a 3D scene as an environment map.</div>' + btns(['1 skybox', '~$0.15 · 15 credits']);
      }
      return '<div><div class="lbl">Prompt</div><div class="box prompt"><textarea placeholder="Describe the world…"></textarea></div></div>'
        + '<div class="hint">World generation builds a small explorable 3D scene. It runs for a couple of minutes in the background; you can keep working.</div>' + btns(['1 world', '~$0.80 · 80 credits']);
    }
    function renderControls() {
      const c = $('.ctl'); c.innerHTML = controlsHtml();
      const ta = $('#prompt'); if (ta) ta.oninput = () => { st.prompt = ta.value; };
      const gb = $('#gen-btn'); if (gb) gb.onclick = () => startGeneration();
      c.querySelectorAll('[data-sel]').forEach((e) => { e.onclick = (ev) => { const it = ev.target.closest('[data-v]'); const k = e.dataset.sel; if (it) { const v = it.dataset.v; if (k === 'model') st.modelId = v; if (k === 'style') st.style = v; if (k === 'vid') st.vid = v; if (k === 'sky') st.sky = v; st.menu = null; renderControls(); return; } st.menu = st.menu === k ? null : k; renderControls(); }; });
      c.querySelectorAll('[data-var]').forEach((e) => { e.onclick = () => { st.variations = +e.dataset.var; renderControls(); }; });
      c.querySelectorAll('[data-asp]').forEach((e) => { e.onclick = () => { st.aspect = e.dataset.asp; renderControls(); }; });
      c.querySelectorAll('[data-dur]').forEach((e) => { e.onclick = () => { st.dur = e.dataset.dur; renderControls(); }; });
      c.querySelectorAll('[data-pix]').forEach((e) => { e.onclick = () => { st.pix = e.dataset.pix; renderControls(); }; });
      c.querySelectorAll('[data-proj]').forEach((e) => { e.onclick = () => { st.project = e.dataset.proj; renderControls(); renderGallery(); }; });
      c.querySelectorAll('[data-kind]').forEach((e) => { e.onclick = () => { st.filter = st.filter === e.dataset.kind ? 'all' : e.dataset.kind; renderControls(); renderGallery(); }; });
      c.querySelectorAll('[data-win]').forEach((e) => { e.onclick = () => { st.winners = !st.winners; renderControls(); renderGallery(); }; });
      c.querySelectorAll('[data-act="preview"]').forEach((e) => { e.onclick = () => api.toast('Preview renders one low-res frame · simulated in the demo'); });
    }

    function tileHtml(a) {
      const k = KIND[a.kind];
      const badge = a.kind === 'video' ? '<span class="badge"><span class="ms">movie</span>' + a.dur + '</span>' : '<span class="badge"><span class="ms">' + k.icon + '</span>' + k.one + '</span>';
      return '<div class="tile k-' + a.kind + (a.kind === 'pixel' ? ' pix' : '') + (st.sel === a.id ? ' sel' : '') + '" data-id="' + a.id + '"><img src="' + D.media + a.src + '" alt="" loading="lazy">'
        + (a.kind === 'video' ? '<span class="play"><span class="ms">play_arrow</span></span>' : '') + badge + (a.winner ? '<span class="win"><span class="ms">star</span></span>' : '') + (a.isNew ? '<span class="newb">NEW</span>' : '')
        + '<div class="cap">' + esc(a.title) + '<small>' + esc(a.model) + ' &middot; ' + ago(a.mins) + '</small></div></div>';
    }
    function passHtml() {
      const g = st.mode === 'image' ? st.gen : null;
      if (g && (g.active || g.finished)) {
        const n = g.tiles.length;
        const done = g.tiles.filter((t) => t.p >= 1).length;
        const arow = g.aspect === 'portrait' ? '9/16' : g.aspect === 'square' ? '1/1' : '16/9';
        const tiles = g.tiles.map((t, i) => {
          if (t.p >= 1) return '<div class="gt done' + (st.sel === t.id ? ' sel' : '') + '" data-id="' + t.id + '" style="aspect-ratio:' + arow + '"><img src="' + D.media + t.src + '" alt=""></div>';
          if (!t.started) return '<div class="gt q" style="aspect-ratio:' + arow + '"><div class="qt">In queue</div></div>';
          return '<div class="gt" data-i="' + i + '" style="aspect-ratio:' + arow + '"><img src="' + D.media + t.src + '" alt="" style="filter:blur(' + Math.round((1 - t.p) * 30) + 'px) saturate(' + (0.5 + t.p * 0.5) + ');opacity:' + Math.min(1, 0.35 + t.p) + '"><div class="pc"><span>' + Math.round(t.p * 100) + '%</span><i><b style="width:' + t.p * 100 + '%"></b></i><span>' + (t.p < 0.45 ? 'Denoising' : t.p < 0.9 ? 'Refining' : 'Finishing') + '</span></div></div>';
        }).join('');
        return '<section class="pass" id="live-pass"><div class="ph"><b>Pass #' + g.no + '</b><span class="chip">' + esc(g.modelLabel) + '</span><span class="chip">' + (g.aspect === 'landscape' ? '16:9' : g.aspect === 'portrait' ? '9:16' : '1:1') + '</span><span class="pt">&ldquo;' + esc(g.prompt) + '&rdquo;</span><span class="sp"></span>'
          + (g.finished ? '<span class="st done"><span class="ms">check_circle</span>Completed in ' + g.secs.toFixed(1) + ' s</span>' : '<span class="st"><span class="spin"></span>' + (done === 0 ? 'Generating ' + n + ' variations' : done + ' of ' + n + ' ready') + '</span><button class="btn" style="height:28px;padding:0 12px" id="cancel-btn">Cancel</button>') + '</div>'
          + '<div class="prow" style="grid-template-columns:repeat(' + n + ',1fr)">' + tiles + '</div><div class="pmeta"><span>' + (g.finished ? '$' + (g.cost / 100).toFixed(2) + ' &middot; ' + g.cost + ' credits' : 'Estimated $' + (g.cost / 100).toFixed(2)) + '</span><span>&middot;</span><span class="mono">seed ' + g.seed + '+</span><span>&middot;</span><span>' + esc(D.project) + '</span>'
          + (g.finished ? '<span class="sp"></span><span class="chip ok"><span class="ms">star</span>Pick a winner to keep it</span>' : '') + '</div></section>';
      }
      const L = latestPass(); if (!L) return '';
      const tiles = L.ids.map((id) => { const a = byId(id); return a.kind === 'icon' || a.kind === 'video' || a.kind === 'skybox' || a.kind === 'pixel' || a.kind === 'world' ? tileHtml(a) : '<div class="gt done' + (st.sel === a.id ? ' sel' : '') + '" data-id="' + a.id + '"><img src="' + D.media + a.src + '" alt=""></div>'; }).join('');
      const a0 = byId(L.ids[0]); const single = L.ids.length === 1;
      const info = single ? '<div class="pinfo"><div class="lbl">Prompt</div><p>' + esc(a0.prompt) + '</p><dl class="dl"><dt>Model</dt><dd>' + esc(a0.model) + '</dd><dt>Size</dt><dd class="mono">' + a0.w + ' × ' + a0.h + '</dd><dt>Seed</dt><dd class="mono">' + a0.seed + '</dd><dt>Cost</dt><dd>' + a0.cost + ' credits ($' + (a0.cost / 100).toFixed(2) + ')</dd><dt>Project</dt><dd>' + esc(a0.project) + '</dd></dl>'
        + '<div class="acts">' + (a0.kind === 'image' || a0.kind === 'icon' ? '<button class="btn" data-a="Upscale"><span class="ms">zoom_out_map</span>Upscale</button><button class="btn" data-a="Variations"><span class="ms">auto_awesome_motion</span>Variations</button>' : '<button class="btn" data-a="Download"><span class="ms">download</span>Download</button><button class="btn" data-a="Send to Apollo"><span class="ms">send</span>Send to Apollo</button>') + '</div></div>' : '';
      return '<section class="pass"><div class="ph"><b>Pass #' + L.no + '</b><span class="chip">' + esc(L.model) + '</span><span class="pt">' + esc(L.title) + '</span><span class="sp"></span><span class="st done"><span class="ms">check_circle</span>' + (L.secs ? 'Completed in ' + L.secs.toFixed(1) + ' s' : 'Completed') + '</span></div>'
        + '<div class="prow ' + (single ? 'single' : 'multi') + '" style="' + (single ? '' : 'grid-template-columns:repeat(' + L.ids.length + ',1fr)') + '">' + (single ? '<div class="pmain">' + tiles + '</div>' + info : tiles) + '</div>'
        + '<div class="pmeta"><span>' + L.ids.length + ' ' + (L.ids.length === 1 ? 'asset' : 'assets') + '</span><span>&middot;</span><span>' + esc(a0.project) + '</span><span class="sp"></span>' + (a0.winner ? '<span class="chip ok"><span class="ms">star</span>Winner</span>' : '') + '</div></section>';
    }
    function renderGallery() {
      const g = $('.gal'); const list = visible();
      let h = '';
      if (st.mode === 'library') {
        const cnt = (k) => st.assets.filter((a) => a.kind === k).length;
        h += '<div class="gh"><h2>Library</h2><span class="srch"><span class="ms">search</span>Search prompts, models, seeds…</span><span class="sp"></span><button class="fc' + (st.filter === 'all' ? ' on' : '') + '" data-f="all">All <span class="n">' + st.assets.length + '</span></button>'
          + Object.keys(KIND).map((k) => '<button class="fc' + (st.filter === k ? ' on' : '') + '" data-f="' + k + '">' + KIND[k].label + ' <span class="n">' + cnt(k) + '</span></button>').join('') + '</div>';
      } else {
        const m = MODES.find((x) => x[0] === st.mode);
        h += passHtml();
        h += '<div class="gh"><h2>' + (m[1]) + ' library</h2><span class="chip">' + list.length + ' ' + (list.length === 1 ? 'asset' : 'assets') + '</span><span class="sp"></span><span class="chip"><span class="ms">sort</span>Newest first</span></div>';
      }
      h += '<div class="mason">' + list.map(tileHtml).join('') + '</div>';
      const top = g.scrollTop; g.innerHTML = h; g.scrollTop = top;
      g.querySelectorAll('.tile,.gt.done').forEach((t) => { t.onclick = () => api.openAsset(t.dataset.id); });
      g.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => api.setFilter(b.dataset.f); });
      g.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => api.toast(b.dataset.a + ' · simulated in the demo'); });
      const cb = $('#cancel-btn'); if (cb) cb.onclick = () => api.cancel();
    }
    function renderDetail() {
      const d = $('.det'); const a = st.sel && byId(st.sel);
      if (!a) { d.style.display = 'none'; return; }
      d.style.display = 'block';
      const k = KIND[a.kind];
      d.innerHTML = '<div class="dp k-' + a.kind + (a.kind === 'pixel' ? ' pix' : '') + '"><button class="x" id="dx"><span class="ms">close</span></button><img src="' + D.media + a.src + '" alt="">' + (a.kind === 'video' ? '<span class="play"><span class="ms">play_arrow</span></span>' : '') + '</div>'
        + '<div style="display:flex;gap:6px;margin-bottom:9px;flex-wrap:wrap"><span class="chip pri"><span class="ms">' + k.icon + '</span>' + k.label.replace(/s$/, '') + '</span>' + (a.winner ? '<span class="chip ok"><span class="ms">star</span>Winner</span>' : '') + (a.pass ? '<span class="chip">Pass #' + a.pass + '</span>' : '') + '</div>'
        + '<h3>' + esc(a.title) + '</h3><p>' + esc(a.prompt) + '</p>'
        + '<dl class="dl"><dt>Model</dt><dd>' + esc(a.model) + '</dd><dt>Size</dt><dd class="mono">' + a.w + ' × ' + a.h + (a.kind === 'video' ? ' · ' + a.dur : '') + '</dd><dt>Seed</dt><dd class="mono">' + a.seed + '</dd><dt>Cost</dt><dd>' + a.cost + ' credits ($' + (a.cost / 100).toFixed(2) + ')</dd><dt>Project</dt><dd><span class="dot" style="display:inline-block;background:' + (PROJ_COLOR[a.project] || '#999') + ';margin-right:6px"></span>' + esc(a.project) + '</dd><dt>Created</dt><dd>' + ago(a.mins) + '</dd></dl>'
        + '<div class="acts">' + (a.kind === 'image' || a.kind === 'icon' ? '<button class="btn" data-a="Upscale"><span class="ms">zoom_out_map</span>Upscale 4×</button><button class="btn" data-a="Remove background"><span class="ms">content_cut</span>Remove BG</button><button class="btn" data-a="Edit"><span class="ms">brush</span>Edit</button><button class="btn" data-a="Variations"><span class="ms">auto_awesome_motion</span>Variations</button>' : '<button class="btn" data-a="Download"><span class="ms">download</span>Download</button><button class="btn" data-a="Copy prompt"><span class="ms">content_copy</span>Copy prompt</button>')
        + '<button class="btn primary" style="grid-column:1/-1" data-a="Send to Apollo"><span class="ms">send</span>Send to Apollo</button></div>';
      $('#dx').onclick = () => api.closeAsset();
      d.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => api.toast(b.dataset.a + ' · simulated in the demo'); });
    }
    function paint() { renderTop(); renderTabs(); renderControls(); renderGallery(); renderDetail(); }

    // ── generation (simulated): reveals pre-drawn files with timed progress; no generator is ever called ──
    const timers = [];
    function mirrorState() { try { const S = parent.__demo && parent.__demo.state; if (S) S.studio = { mode: st.mode, generating: !!(st.gen && st.gen.active), lastPass: st.gen ? st.gen.no : st.pass.no, assets: st.assets.length, credits: st.credits }; } catch (e) { /* standalone */ } }
    function startGeneration() {
      if (st.gen && st.gen.active) return;
      const n = st.variations, m = model(), prompt = st.prompt.trim() || D.prompt;
      const src = D.generated.slice(0, n);
      const no = (st.gen && st.gen.no ? st.gen.no : D.lastPass) + 1;
      const g = st.gen = { active: true, finished: false, no, prompt, modelLabel: m.label.replace(/^[^·]*·\s*/, ''), aspect: st.aspect, cost: Math.round(m.price * 100) * n, seed: src[0].seed, secs: 0, t0: performance.now(), tiles: src.map((a) => ({ id: a.id, src: a.src, p: 0, started: false })) };
      st.sel = null; mirrorState(); paint();
      // staged like a real queue: first tile starts at 0.7s, each next 0.55s later; every tile takes 2.8-4.4s
      const starts = src.map((_, i) => 900 + i * 700), durs = src.map((_, i) => 3800 + i * 650);
      const iv = setInterval(() => {
        const t = performance.now() - g.t0; let changed = false;
        g.tiles.forEach((tl, i) => {
          if (!tl.started && t >= starts[i]) { tl.started = true; changed = true; }
          if (tl.started && tl.p < 1) { const raw = Math.min(1, (t - starts[i]) / durs[i]); tl.p = raw * raw * (3 - 2 * raw); if (raw >= 1) { tl.p = 1; changed = true; } }
        });
        if (changed || g.tiles.some((x) => x.started && x.p < 1)) updateLive();
        if (g.tiles.every((x) => x.p >= 1)) { clearInterval(iv); finish(g); }
      }, 90);
      timers.push(iv); g.iv = iv;
    }
    function updateLive() {
      const g = st.gen; if (!g) return; const root = $('#live-pass'); if (!root) return;
      const needFull = g.tiles.some((tl, i) => { const el = root.querySelector('.prow').children[i]; return (tl.started && el.classList.contains('q')) || (tl.p >= 1 && !el.classList.contains('done')); });
      if (needFull) { renderGallery(); return; }
      g.tiles.forEach((tl, i) => { const el = root.querySelector('.prow').children[i]; if (!el || !tl.started || tl.p >= 1) return; const img = el.querySelector('img'), pc = el.querySelector('.pc'); if (img) { img.style.filter = 'blur(' + Math.round((1 - tl.p) * 30) + 'px) saturate(' + (0.5 + tl.p * 0.5) + ')'; img.style.opacity = Math.min(1, 0.35 + tl.p); } if (pc) { pc.children[0].textContent = Math.round(tl.p * 100) + '%'; pc.querySelector('b').style.width = tl.p * 100 + '%'; pc.children[2].textContent = tl.p < 0.45 ? 'Denoising' : tl.p < 0.9 ? 'Refining' : 'Finishing'; } });
    }
    function finish(g) {
      g.active = false; g.finished = true; g.secs = (performance.now() - g.t0) / 1000;
      const add = D.generated.slice(0, g.tiles.length).map((a) => Object.assign({}, a, { pass: g.no, prompt: g.prompt, title: g.prompt, model: g.modelLabel, mins: 0, cost: Math.round(g.cost / g.tiles.length) }));
      add.forEach((a) => { if (!st.assets.some((x) => x.id === a.id)) st.assets.unshift(a); });
      st.credits -= g.cost; mirrorState(); paint();
      const cr = $('#credits'); if (cr) cr.textContent = fmtN(st.credits);
      api.toast(g.tiles.length + ' images ready · ' + g.cost + ' credits · ' + g.secs.toFixed(1) + ' s');
    }

    const api = {
      ready: false, state: st,
      reset() { if (st.gen && st.gen.active) return; timers.forEach(clearInterval); st.gen = null; st.sel = null; st.menu = null; st.prompt = ''; st.assets = st.assets.filter((a) => !a.isNew); st.credits = D.credits; st.filter = 'all'; st.project = 'all'; st.winners = false; paint(); },
      setMode(m) { st.mode = m; st.menu = null; if (m !== 'library') st.filter = 'all'; st.sel = null; paint(); },
      setFilter(f) { st.filter = f; paint(); },
      openAsset(id) { st.sel = id; renderGallery(); renderDetail(); },
      closeAsset() { st.sel = null; renderGallery(); renderDetail(); },
      async typePrompt(text, ms) {
        const ta = $('#prompt'); if (!ta) return; ta.focus(); st.prompt = '';
        const step = ms / text.length;
        for (let i = 1; i <= text.length; i++) { st.prompt = text.slice(0, i); ta.value = st.prompt; await sleep(step); }
      },
      clickGenerate() { const b = $('#gen-btn'); if (b) b.click(); else startGeneration(); },
      cancel() { if (st.gen && st.gen.active) { clearInterval(st.gen.iv); st.gen = null; paint(); api.toast('Generation cancelled'); } },
      toast(t) { const old = $('.toast'); if (old) old.remove(); document.body.insertAdjacentHTML('beforeend', '<div class="toast"><span class="ms" style="color:#7fd4a0">check_circle</span>' + esc(t) + '</div>'); setTimeout(() => { const x = $('.toast'); if (x) x.remove(); }, 3600); },
    };
    window.__studio = api;
    document.getElementById('app').innerHTML = '<div class="top"></div><div class="tabs"></div><div class="body"><div class="ctl"></div><div class="gal"></div><div class="det" style="display:none"></div></div>';
    document.addEventListener('click', (e) => { if (st.menu && !e.target.closest('.sel')) { st.menu = null; renderControls(); } });
    const imgs = D.assets.slice(0, 12).map((a) => new Promise((res) => { const i = new Image(); i.onload = i.onerror = res; i.src = D.media + a.src; }));
    Promise.all(imgs).then(() => { paint(); api.ready = true; mirrorState(); });
  }
})();
