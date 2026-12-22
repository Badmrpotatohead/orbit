// Orbit demo mode — Image Studio's REAL front-end, on synthetic data. Owner: features workstream.
//
// This file runs INSIDE the iframe at /image-studio-app/ (the dashboard's Sivants Studio workspace). That document is
// Image Studio's own renderer/index.html, served from the copy vendored in demo/vendor/image-studio/ (or a read-only live checkout)
// by scripts/serve-demo.mjs / build-demo.mjs, with demo/runtime/shim.js and THIS file injected before any of its scripts.
// The parent's shim does not reach into an iframe document, so this document carries its own: the shim replaces
// fetch / EventSource / WebSocket, and this file answers the routes Image Studio's backend (server.js, :4854) would.
//
// What the real front-end does at boot (renderer/index.html ~7643, renderer/server-polyfill.js):
//   window.studio is a fetch() client over its own origin. GET /api/integrations -> mode and branding, /api/registry -> the model
//   list, GET {orbit}/projects -> the project list (synced from Orbit), then per project /api/passes/:id, /api/videos,
//   /api/icon-sessions, /api/icon-passes/:id, /api/world-gen/list, /api/credits ... Generation is a POST whose response is an SSE
//   stream (`data: {...}` lines: start, item-start, item-done, done); here the stream is produced in-page, on a timer.
//
// What is NOT done here, on purpose:
//   * no image, video or 3D generator is ever called: "generating" reveals pre-made art from demo/runtime/media/studio/ with
//     simulated progress, and the "providers" and "prices" are the registry's own (shared/model-registry.js, loaded read-only);
//   * nothing is read from Image Studio's output/, results/, artifacts/ or logs/ folders at run time: the pictures under
//     media/studio/showcase/ are a handful of real Image Studio outputs, downscaled to webp and copied in once, and nothing private is shown;
//   * the WebGL world viewer (three + spark) is not loaded (scripts/serve-demo.mjs leaves it out): World shows its gallery.
//
// Parent API (the dashboard reads it through iframe.contentWindow.__studioApp): see `api` at the bottom.
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;
  const fx = demo.fixtures;
  const PREFIX = '/image-studio-app/';
  const MEDIA = '/demo-runtime/media/studio/';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const params = new URLSearchParams(location.search);

  // ── own static files: the shim answers every non-asset URL, so the app's own panels/ and shared/ go around it ──────────
  const shimFetch = window.fetch;
  const xhrText = (href) => new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open('GET', href);
    x.onload = () => res(new Response(patchPanel(href, x.responseText), { status: x.status, headers: { 'content-type': /\.json(\?|$)/.test(href) ? 'application/json' : 'text/plain' } }));
    x.onerror = () => rej(new TypeError('Failed to fetch'));
    x.send();
  });
  // panels/image-mode.html carries a design placeholder as the plan card's "Saves to" value (a leftover project name, already rewritten to "Acme Web" in the served copy by publicVendorText);
  // in the app it is overwritten on first generation. Show the project the demo saves to instead.
  function patchPanel(href, text) {
    return /\/panels\/image-mode\.html/.test(href) ? text.replace('>Acme Web<', '>' + ((PROJECTS.find((p) => p.id === params.get('orbit_project')) || PROJECTS[0]).name) + '<') : text;
  }
  // Generation endpoints answer with an SSE stream; `streams[path] = (ctx, send) => Promise`.
  const streams = {};
  const enc = new TextEncoder();
  function streamResponse(run, ctx) {
    let closed = false;
    const body = new ReadableStream({
      start(ctrl) {
        const send = (obj) => { if (!closed) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)); };
        Promise.resolve(run(ctx, send)).catch((e) => send({ type: 'error', message: String((e && e.message) || e) })).finally(() => { closed = true; try { ctrl.close(); } catch { /* already closed */ } });
      },
      cancel() { closed = true; },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  window.fetch = (input, init = {}) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    let u = null;
    try { u = new URL(raw, document.baseURI); } catch { /* not a URL */ }
    if (u && u.origin === location.origin && u.pathname.startsWith(PREFIX)) return xhrText(u.href);
    const method = String(init.method || (input && input.method) || 'GET').toUpperCase();
    if (u && method === 'POST' && streams[u.pathname]) {
      let body = init.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* raw */ } }
      return Promise.resolve(streamResponse(streams[u.pathname], { url: u, body }));
    }
    return shimFetch(input, init);
  };

  // ── the cast: the same three projects as the dashboard demo ─────────────────────────────────────────────────────
  const PROJECTS = [
    { id: 'acme-web', name: 'Acme Web', color: '#0EA5E9', path: 'X:/Profiles/demo/code/acme-web' },
    { id: 'acme-api', name: 'Acme API', color: '#F59E0B', path: 'X:/Profiles/demo/code/acme-api' },
    { id: 'pocket-notes', name: 'Pocket Notes', color: '#10B981', path: 'X:/Profiles/demo/code/pocket-notes' },
  ];
  const outDir = (p) => `${p.path}/assets/images`;
  const projectOf = (id) => PROJECTS.find((p) => p.id === id) || PROJECTS[0];
  const dirOf = (q) => PROJECTS.find((p) => q && q.includes(p.path)) || null;
  // fileUri is absolute: the app runs some of these through toFileUri(), which would turn a site-relative path into file:///...
  const uri = (f) => (/^(?:https?:|data:)/.test(f) ? f : location.origin + (f.startsWith('/') ? f : MEDIA + f));
  // a synthetic on-disk path for every picture, remembered so the routes that read "a file by path" (the Editor) can find the art again
  const FILEMAP = new Map();
  const pathFor = (p, f, art) => { const fp = `${outDir(p)}/${f.replace(/^showcase\//, '')}`; FILEMAP.set(fp, art || f); return fp; };
  const blobToDataUri = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
  // The Editor shows an image at its natural width inside a flex stage (~730 px wide) that squeezes anything wider (the img can shrink
  // horizontally while its height stays put), so pictures handed to it are downscaled to 640 px wide first.
  const EDITOR_MAX_W = 640;
  async function fitForEditor(blob) {
    try {
      const bmp = await createImageBitmap(blob);
      if (bmp.width <= EDITOR_MAX_W) return blob;
      const c = document.createElement('canvas');
      c.width = EDITOR_MAX_W; c.height = Math.round((bmp.height * EDITOR_MAX_W) / bmp.width);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      return await new Promise((res) => c.toBlob((b) => res(b || blob), 'image/webp', 0.92));
    } catch { return blob; }
  }
  const artDataUri = async (art) => blobToDataUri(await fitForEditor(await (await fetch(uri(art))).blob()));
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  // ── dashboard/Orbit routes the embedded app calls back to ──────────────────────────────────────────────────────
  fx['GET /projects'] = { projects: PROJECTS.map((p) => ({ slug: p.id, display_name: p.name, color: p.color, path: p.path })) };
  fx['GET /api/integrations'] = {
    billingMode: 'optional-credits',
    sivants: { enabled: true, configured: true, apiBaseUrl: 'https://api.sivants.com' },
    orbit: { enabled: true, detected: true, baseUrl: 'http://localhost:4853' },
  };
  fx['GET /api/version'] = { version: '0.1.1' };
  fx['GET /api/health'] = { ok: true, mode: 'orbit', service: 'image-studio' };
  fx['GET /health'] = { ok: true };
  fx['GET /api/default-output-folder'] = { path: 'X:/Profiles/demo/Pictures/Orbit', legacyLibrary: 'X:/Profiles/demo/Pictures/Orbit' };
  fx['POST /api/client-error-log'] = { ok: true };
  fx['GET /api/client-error-log'] = { entries: [] };
  fx['POST /api/orbit-port'] = { ok: true };

  // settings: onboarding done, all three Orbit projects "included", Apollo defaults
  const settings = {
    onboardingComplete: true, rememberDestination: false, hiddenFromIconGen: [],
    orbitProjectSelection: Object.fromEntries(PROJECTS.map((p) => [p.id, 'included'])),
    projects: PROJECTS.map((p) => ({ id: p.id, name: p.name, color: p.color, prefix: '', outputDir: outDir(p), icons: [] })),
    assetToken: 'demo',
    apollo: { model: 'gemini-3-flash', enabled: true },
  };
  fx['GET /api/settings'] = () => settings;
  fx['POST /api/settings'] = (c) => { if (c.body && typeof c.body === 'object') Object.assign(settings, c.body, { assetToken: 'demo' }); return { ok: true }; };
  fx['GET /api/projects'] = () => settings.projects;
  fx['POST /api/projects'] = (c) => { if (Array.isArray(c.body)) settings.projects = c.body; return { ok: true }; };
  fx['GET /api/apollo/settings'] = () => settings.apollo;
  fx['POST /api/apollo/settings'] = (c) => Object.assign(settings.apollo, c.body || {});
  fx['GET /api/keys'] = {};
  fx['POST /api/keys'] = { ok: true };
  fx['GET /api/has-byok-keys'] = { hasAny: false };
  fx['GET /api/providers/modes'] = {
    fal: false, kling: false, bfl: false, recraft: false, ideogram: false, atlas: false, higgsfield: false, openai: false,
    gemini: false, google: false, removebg: false, worldlabs: false, blockade: false, tripo: false, pixellab: false,
  };
  let uiState = {};
  fx['GET /api/ui-state'] = () => uiState;
  fx['POST /api/ui-state'] = (c) => { if (c.body && typeof c.body === 'object') uiState = c.body; return true; };

  // credits (the Sivants optional-credits mode): a signed-in demo account with a balance that goes down per generation
  S.studioCredits = S.studioCredits == null ? 18450 : S.studioCredits;
  fx['GET /api/credits'] = () => ({ balance: S.studioCredits });
  fx['GET /api/auth/session'] = { authenticated: true };
  fx['GET /api/auth/me'] = { email: 'demo@example.com', name: 'Demo User', tier: 'pro', trial_ends_at: null };
  fx['GET /api/credits/transactions'] = () => [
    { id: 't6', type: 'usage', amount: -4, description: 'Image generation', created_at: iso(14) },
    { id: 't5', type: 'usage', amount: -46, description: 'Video generation', created_at: iso(31) },
    { id: 't4', type: 'usage', amount: -15, description: 'Skybox generation', created_at: iso(48) },
    { id: 't3', type: 'usage', amount: -2, description: 'Icon generation', created_at: iso(118) },
    { id: 't2', type: 'topup', amount: 20000, description: 'Credit top-up', created_at: iso(60 * 24 * 3) },
  ];
  fx['POST /api/credits/topup'] = { error: 'Top-ups are switched off in the demo.' };
  function iso(minAgo) { return new Date(Date.now() - minAgo * 60000).toISOString(); }

  // ── the model registry, read from the app's own shared/model-registry.js (CommonJS, no dependencies) ─────────────
  let registryPromise = null;
  function loadRegistry() {
    if (!registryPromise) {
      registryPromise = fetch(PREFIX + 'shared/model-registry.js').then((r) => r.text()).then((src) => {
        const m = { exports: {} };
        new Function('module', 'exports', src)(m, m.exports); // eslint-disable-line no-new-func
        return m.exports;
      }).catch(() => ({ MODEL_REGISTRY: [] }));
    }
    return registryPromise;
  }
  fx['GET /api/registry'] = async () => {
    const { MODEL_REGISTRY = [] } = await loadRegistry();
    const models = MODEL_REGISTRY.map(({ vaultKey, useFalAdapter, useGeminiPath, useAtlasPath, ...pub }) => pub);
    const bySurface = {};
    const byProvider = {};
    for (const m of MODEL_REGISTRY) {
      for (const s of m.surfaces || []) bySurface[s] = (bySurface[s] || 0) + 1;
      byProvider[m.provider] = (byProvider[m.provider] || 0) + 1;
    }
    return { models, counts: { total: models.length, bySurface, byProvider } };
  };
  fx['GET /api/models'] = async () => (await fx['GET /api/registry']()).models.filter((m) => (m.surfaces || []).some((s) => s === 'image' || s === 'icongen'));
  fx['GET /api/pixellab/pricing'] = { keyMode: 'credits', estimate: { credits: 10, usd: 0.01, estimated: true, priceUnit: 'per-generation' } };
  fx['GET /api/fal/pricing'] = { prices: [], markup: 1.2, cached_at: Date.now() };
  fx['GET /api/video/pricing'] = { prices: [], markup: 1.2 };
  fx['GET /api/video-constraints'] = [];

  // ── data: image passes, icon sessions, videos, worlds, skyboxes, pixel art ─────────────────────────────────────
  // art: file -> what it shows (see README "Image Studio"). media/studio/showcase/ holds real Image Studio outputs (downscaled webp);
  // everything else in media/studio/ is original procedural art.
  const PASSES = {
    'acme-web': [
      { n: 15, fav: 0, prompt: 'Painterly fantasy village courtyard at dusk, a lantern-topped stone well with curved cloth blades, market stalls, timber houses with glowing windows, violet sky', provider: 'flux-pro', model: 'FLUX1.1 [pro]', aspect: '16:9', mins: 14, files: ['showcase/scene-lantern-courtyard.webp', 'showcase/scene-market-dusk.webp'] },
      { n: 14, fav: 0, prompt: 'Paper-cut mountain valley at sunrise, layered ridges, soft mist, warm peach sky, small pine trees in the foreground', provider: 'flux-pro', model: 'FLUX1.1 [pro]', aspect: '16:9', mins: 58, files: ['img-sunrise.webp', 'img-autumn.webp'] },
      { n: 13, fav: 0, prompt: 'Prop sheet on a plain light background: thatched cottage, hanging lavender, wicker basket, brass oil can, flowering stone planter, lantern-lit window, painterly, consistent soft lighting', provider: 'gpt', model: 'GPT Image 1.5', aspect: '16:9', mins: 96, files: ['showcase/props-sheet.webp'] },
      { n: 12, fav: 0, prompt: 'Product photography stage, stacked cream podiums, a terracotta sphere, two small pastel cubes, soft studio light', provider: 'gpt', model: 'GPT Image 1.5', aspect: '1:1', mins: 150, files: ['img-pedestal.webp'] },
      { n: 11, fav: 0, prompt: 'Abstract layered waves in indigo and cyan, soft gradients, thin highlight lines, calm and modern, hero background', provider: 'flux', model: 'FLUX Dev', aspect: '16:9', mins: 220, files: ['img-waves.webp'] },
      { n: 10, fav: 0, prompt: 'Botanical pattern, leafy branches with small terracotta berries, flat vector style on a cream background, for packaging', provider: 'recraft', model: 'Recraft V3', aspect: '9:16', mins: 300, files: ['img-botanical.webp'] },
    ],
    'acme-api': [
      { n: 6, fav: 0, prompt: 'Night city skyline, lit windows, teal and magenta neon signs, wet street reflections, big pale moon', provider: 'flux-pro', model: 'FLUX1.1 [pro]', aspect: '16:9', mins: 1440, files: ['img-city.webp'] },
      { n: 5, fav: 0, prompt: 'Synthwave sunset with a striped sun, mountain silhouette and a glowing perspective grid', provider: 'flux-schnell', model: 'FLUX Schnell', aspect: '1:1', mins: 1580, files: ['img-synth.webp'] },
    ],
    'pocket-notes': [
      { n: 10, fav: 0, prompt: 'Hand-drawn flat illustrations for onboarding screens: a two-storey stone cottage with a slate roof, a wind-bent oak tree, muted earthy palette, plain light background', provider: 'recraft', model: 'Recraft V3', aspect: '1:1', mins: 200, files: ['showcase/flat-stone-house.webp', 'showcase/flat-windswept-tree.webp'] },
      { n: 9, fav: 0, prompt: 'Floating grassy islands with small trees above soft clouds, a thin waterfall, bright morning light', provider: 'flux', model: 'FLUX Dev', aspect: '16:9', mins: 420, files: ['img-islands.webp'] },
      { n: 8, fav: 0, prompt: 'Portrait aurora over a still mirror lake, dark ridge line, reflected colours', provider: 'flux', model: 'FLUX Dev', aspect: '9:16', mins: 2950, files: ['img-aurora.webp'] },
    ],
  };
  const passRecord = (p, pj) => ({
    pass: p.n,
    files: p.files.map((f, i) => ({ filename: `${pj.id}-pass${p.n}-v${i + 1}.png`, filePath: pathFor(pj, f), fileUri: uri(f), variation: i + 1 })),
    metadata: { passNumber: p.n, prompt: p.prompt, provider: p.provider, model: p.model, aspectRatio: p.aspect, timestamp: Date.now() - p.mins * 60000, favorite: p.fav > 0, favoriteFilePath: p.fav > 0 ? pathFor(pj, p.files[p.fav - 1]) : '', favoriteFileUri: p.fav > 0 ? uri(p.files[p.fav - 1]) : '' },
    favorite: p.fav > 0, favoriteFilePath: p.fav > 0 ? pathFor(pj, p.files[p.fav - 1]) : '', favoriteFileUri: p.fav > 0 ? uri(p.files[p.fav - 1]) : '',
  });
  S.studioPasses = S.studioPasses || {};
  demo.route('GET', /^\/api\/passes\/([^/]+)$/, (c) => {
    const pj = PROJECTS.find((p) => p.id === decodeURIComponent(c.match[1]));
    if (!pj) return []; // the default "Pictures/Orbit" library of a fresh install holds nothing
    const live = (S.studioPasses[pj.id] || []).map((p) => passRecord(p, pj));
    return [...live, ...(PASSES[pj.id] || []).map((p) => passRecord(p, pj))].sort((a, b) => b.pass - a.pass);
  });
  fx['POST /api/passes/metadata'] = { ok: true };
  fx['POST /api/passes/winners'] = { path: 'winners.json' };
  fx['POST /api/passes/delete'] = { deleted: 0 };

  // the Editor reads pictures as data URIs: "From Studio" lists recent creations, a path is turned into a data URI
  fx['GET /api/editor/history'] = async (c) => {
    const pj = projectFor(c.url.searchParams.get('projectId'), c.url.searchParams.get('outputDir'));
    if (!pj) return [];
    const recent = [...(S.studioPasses[pj.id] || []), ...(PASSES[pj.id] || [])].flatMap((p) => p.files).slice(0, 8);
    return Promise.all(recent.map(async (f, i) => { const d = await artDataUri(f); return { name: f, dataUri: d, dataUrl: d, path: pathFor(pj, f), filePath: pathFor(pj, f), timestamp: iso(i * 40 + 10) }; }));
  };
  fx['POST /api/file-base64'] = async (c) => {
    const art = FILEMAP.get(String((c.body || {}).path || ''));
    if (!art) return { __status: 400, __body: { error: 'File not found' } };
    const d = await artDataUri(art);
    return { dataUri: d, dataUrl: d };
  };

  // videos: short camera moves over the original stills (ffmpeg zoompan, VP9, ~4 s, no audio): see README "Image Studio"
  const VIDEOS = {
    'acme-web': [
      { f: 'vid-canyon.webm', prompt: 'Slow drone flight over a layered desert canyon at golden hour, long shadows, drifting dust', model: 'kling-v3', provider: 'kling3-standard', duration: 5, aspect: '16:9', mins: 31 },
      { f: 'vid-islands.webm', prompt: 'Camera pushes in between floating islands, clouds parting, bright morning light', model: 'kling-v3', provider: 'kling3-standard', duration: 5, aspect: '16:9', mins: 4300 },
    ],
    'acme-api': [
      { f: 'vid-neon.webm', prompt: 'Slow dolly down a rainy neon-lit street at night, reflections on wet asphalt, distant traffic', model: 'veo-3-fast', provider: 'veo3-fast', duration: 8, aspect: '16:9', mins: 244 },
    ],
    'pocket-notes': [
      { f: 'vid-lake.webm', prompt: 'Time-lapse of low clouds rolling over an alpine lake, pine forest in the foreground', model: 'kling-v3', provider: 'kling3-standard', duration: 5, aspect: '16:9', mins: 1500 },
    ],
  };
  const videoRecords = (pj) => (VIDEOS[pj.id] || []).map((v) => ({ prompt: v.prompt, model: v.model, duration: v.duration, aspectRatio: v.aspect, provider: v.provider, timestamp: Date.now() - v.mins * 60000, filePath: pathFor(pj, `video/${v.f}`), fileUri: uri(v.f), motionScale: 5, hasReferenceImg: false, mode: 't2v' }));
  const projectFor = (id, dir) => PROJECTS.find((p) => p.id === id) || dirOf(dir || '') || null;
  fx['GET /api/videos'] = (c) => { const pj = projectFor(c.url.searchParams.get('projectId'), c.url.searchParams.get('outputDir')); return pj ? videoRecords(pj) : []; };
  fx['POST /api/videos/list'] = (c) => { const pj = projectFor((c.body || {}).projectId, (c.body || {}).outputDir); return pj ? videoRecords(pj) : []; };

  // icon sets (Icon Gen): one session on Acme Web, six storefront icons, three takes per icon (variations per icon = 3, so each
  // icon has passes 1-3, as the real server lists pass_<n>_<icon>.png), and Pick Winners has a real choice to make.
  // Take 1 of each icon is the procedural tile in media/studio/icon-*.webp; takes 2 and 3 are the same tile re-tinted in a canvas
  // (hue-rotate) at load, so every take is still the demo's own original art and nothing is generated or fetched.
  const ICON_PROJECT = 'acme-web';
  const ICONS = [
    ['bookmark', 'icon-bookmark.webp', 'a bookmark ribbon, for saved items'],
    ['check', 'icon-check.webp', 'a checkmark in a circle, for a confirmed order'],
    ['leaf', 'icon-leaf.webp', 'a single leaf with a centre vein, for eco shipping'],
    ['note', 'icon-note.webp', 'a folded page with three text lines, for the receipt'],
    ['pencil', 'icon-pencil.webp', 'a pencil at 45 degrees, for edit address'],
    ['star', 'icon-star.webp', 'a five-point star, for product ratings'],
  ];
  const TAKES = ['none', 'hue-rotate(34deg) saturate(1.08)', 'hue-rotate(-38deg) saturate(1.15) brightness(1.03)'];
  const ICON_SESSION = {
    id: 'sess-acme-icons', name: 'Acme Web Icons', createdAt: iso(60 * 3), updatedAt: iso(118),
    basePrefix: 'App icon, rounded square tile, soft top-to-bottom gradient, one centred white glyph, subtle shadow, flat modern style',
    styleReference: null, variationsPerIcon: TAKES.length,
    icons: ICONS.map(([name, , d], i) => ({ id: `ic${i + 1}`, name, prompt: d, enabled: true, passCount: TAKES.length })),
  };
  let takesPromise = null;
  function iconTakes() {
    if (!takesPromise) {
      takesPromise = Promise.all(ICONS.map(async ([, f]) => {
        const out = [uri(f)];
        try {
          const bmp = await createImageBitmap(await (await fetch(uri(f))).blob());
          for (const filter of TAKES.slice(1)) {
            const c = document.createElement('canvas');
            c.width = bmp.width; c.height = bmp.height;
            const g = c.getContext('2d');
            g.filter = filter;
            g.drawImage(bmp, 0, 0);
            out.push(c.toDataURL('image/webp', 0.92));
          }
        } catch { while (out.length < TAKES.length) out.push(uri(f)); }
        return out;
      }));
    }
    return takesPromise;
  }
  fx['GET /api/icon-sessions'] = () => ({ sessions: [ICON_SESSION], lastActiveSessionId: ICON_SESSION.id, activeSession: ICON_SESSION });
  fx['POST /api/icon-sessions'] = (c) => c.body || ICON_SESSION;
  fx['POST /api/icon-sessions/active'] = { ok: true };
  demo.route('GET', /^\/api\/icon-passes\/([^/]+)$/, async (c) => {
    const pj = PROJECTS.find((p) => p.id === decodeURIComponent(c.match[1]));
    const q = c.url.searchParams;
    if (!pj || pj.id !== ICON_PROJECT) return [];
    const showAll = q.get('showAll') === 'true';
    if (!showAll && q.get('sessionId') && q.get('sessionId') !== ICON_SESSION.id) return [];
    const takes = await iconTakes();
    return ICONS.map(([name], i) => ({
      iconName: name, sessionId: ICON_SESSION.id, sessionName: showAll ? ICON_SESSION.name : null,
      passes: takes[i].map((u, k) => ({ passNumber: k + 1, fileName: `pass_${k + 1}_${name}.png`, filePath: pathFor(pj, `pass_${k + 1}_${name}.png`, ICONS[i][1]), fileUri: u, generatedAt: iso(118 - k), sessionId: ICON_SESSION.id, sessionName: showAll ? ICON_SESSION.name : null })),
    }));
  });
  fx['POST /api/icon-passes/delete'] = { deleted: false };

  // skybox styles (Blockade Labs, model 3): names as the style picker lists them; the ids are the demo's own
  fx['GET /api/skybox/styles'] = { styles: ['Fantasy Landscape', 'Sci-Fi', 'Dreamlike', 'Digital Painting', 'Realistic', 'Nebula', 'Anime Art Style', 'Oil Painting', 'Interior Views'].map((name, i) => ({ id: 10 + i, name })) };

  // worlds: gallery entries (the 3D viewer is not loaded in the demo). The app shows each world by the panorama it was built from
  // (source_image_path), so these are real 360-degree skyboxes (2048x1024 webp, showcase/pano-*).
  const WORLDS = [
    { id: 'wld-a41c9e02', f: 'showcase/pano-moonlit-plaza.webp', prompt: 'A timber-framed village square at night under a huge moon, a glowing crystal fountain in the middle, lantern-lit paving', mins: 71, secs: 187 },
    { id: 'wld-7be0d315', f: 'showcase/pano-garden-chapel.webp', prompt: 'A walled garden path at golden hour, ancient trees, a gilded chapel tower and a turquoise fountain behind clipped hedges', mins: 540, secs: 203 },
    { id: 'wld-c2f8a690', f: 'showcase/pano-ivy-arches.webp', prompt: 'An overgrown stone folly with ivy-covered arches, storm clouds lit by a warm sunset, a glowing fountain in the lawn', mins: 2900, secs: 176 },
  ];
  demo.route('GET', /^\/api\/world-gen\/list$/, (c) => {
    const pj = dirOf(c.url.searchParams.get('outputDir') || '') || PROJECTS.find((p) => p.id === c.url.searchParams.get('projectId'));
    if (!pj || pj.id !== 'acme-web') return [];
    return WORLDS.map((w) => ({
      operation_id: w.id, world_id: w.id, status: 'complete', source_type: 'text', model: 'marble-1.1', prompt: w.prompt, duration_seconds: w.secs,
      created_at: iso(w.mins), source_image_path: uri(w.f), spz_local_path: pathFor(pj, `worlds/${w.id}/world.spz`), glb_local_path: pathFor(pj, `worlds/${w.id}/collider.glb`),
    }));
  });
  fx['GET /api/characters'] = () => [];
  fx['GET /api/sprite-sessions'] = () => [];
  fx['GET /api/sprite-sessions/history'] = () => [];
  fx['GET /api/pixel-art-sessions'] = () => [];
  fx['GET /api/orbit/active-work'] = { active: false };

  // ── generation: image ───────────────────────────────────────────────────────────────────────────────────────────
  // POST /api/generate -> SSE: start, item-start, item-done (per variation), done. The art is pre-made: the plan asks for two
  // views of a workshop (outside, inside); a third and fourth variation, if the viewer asks for them, reuse two of the courtyard scenes.
  const GEN = ['showcase/scene-workshop-front.webp', 'showcase/scene-workshop-interior.webp', 'showcase/scene-market-dusk.webp', 'showcase/scene-lantern-courtyard.webp'];
  S.studioGenRuns = S.studioGenRuns || 0;
  streams['/api/generate'] = async ({ body }, send) => {
    const b = body || {};
    const pj = projectOf(b.projectId);
    const live = S.studioPasses[pj.id] || [];
    const all = [...live, ...(PASSES[pj.id] || [])];
    const passNumber = Math.max(0, ...all.map((p) => p.n)) + 1;
    const count = Math.max(1, Math.min(4, b.variationCount || 1));
    const generationId = `demo-gen-${++S.studioGenRuns}`;
    const dir = b.outputDir || outDir(pj);
    send({ type: 'start', generationId, total: count, passNumber, outputDir: dir, resolvedDir: dir });
    const results = [];
    const cost = 3;
    for (let i = 0; i < count; i++) {
      send({ type: 'item-start', variationIndex: i, total: count });
      await sleep([1700, 1100, 1000, 900][i % 4]);
      const f = GEN[i % GEN.length];
      const item = { variationIndex: i, filePath: pathFor(pj, `${pj.id}-pass${passNumber}-v${i + 1}.png`, f), fileUri: uri(f), legacyFilePath: null };
      results.push(item);
      S.studioCredits = Math.max(0, S.studioCredits - cost);
      send({ type: 'item-done', ...item, total: count });
      send({ type: 'credits-balance-updated', balance: S.studioCredits });
    }
    live.unshift({ n: passNumber, fav: 0, prompt: b.prompt || '', provider: b.provider || 'flux', model: b.model || 'FLUX Dev', aspect: b.aspectRatio || '16:9', mins: 0, files: GEN.slice(0, count) });
    S.studioPasses[pj.id] = live;
    send({ type: 'done', generationId, total: count, passNumber, outputDir: dir, resolvedDir: dir, results });
  };
  demo.route('POST', /^\/api\/generate\/cancel$/, () => ({ ok: true }));

  // ── Apollo, the creative director: the guided flows ask it for a JSON plan ("IMAGE PLAN REQUEST ...") and only parse the reply.
  // The reply here is written, not generated: one plan per kind of request, shaped to what the front-end's own prompt asks for.
  const PLANS = {
    image: () => ({ making: 'Two views of a cosy timber workshop at dusk', look: 'Painterly dusk light, warm lantern glow in the windows, a violet sky, mossy flagstones', engine: 'flux', count: 2, size: '1536×1024', costEst: '~6¢ · 2 images · ready in ~8s', resultsApolloMsg: 'Here are two views of the workshop, outside and in. Pick a favorite and I will refine it.' }),
    world: () => ({ making: 'A small low-poly archipelago with a snow-capped peak', look: 'Calm sea, sandy shores, soft golden light', build: 'Explorable 3D world', model: 'marble-1.1', costEst: '~$1.26 · Marble · ready in ~3 min', resultsApolloMsg: 'Your world is ready to walk around in.' }),
    video: () => ({ making: 'A slow drone flight over a desert canyon', look: 'Golden hour, long shadows, drifting dust, a gentle forward glide', engine: 'Kling', duration: 5, costEst: '~$0.42 · Kling · 5s · ready in ~2 min', finalPrompt: 'Slow drone flight forward over a layered desert canyon at golden hour, long shadows, drifting dust, smooth steady camera.', resultsApolloMsg: 'Your clip is ready.' }),
    icongen: () => ({
      sessionName: 'Acme Web Icons', provider: 'recraft', styleApproach: 'anchor', styleSummary: 'Rounded square tiles, a soft gradient, one white glyph', costEst: '~$0.16 · 6 icons · Recraft',
      rationale: 'Recraft keeps a set consistent, and a style reference locks the look across all six.', resultsApolloMsg: 'Your set is set up. Generate it and pick a winner for each icon.',
      icons: ICONS.map(([name, , prompt]) => ({ name, prompt })),
    }),
  };
  demo.route('POST', /^\/api\/apollo\/chat$/, async (c) => {
    const text = JSON.stringify((c.body && c.body.messages) || '');
    const kind = /IMAGE PLAN REQUEST/.test(text) ? 'image' : /WORLD PLAN REQUEST/.test(text) ? 'world' : /VIDEO PLAN REQUEST/.test(text) ? 'video' : /ICON SET PLAN REQUEST/.test(text) ? 'icongen' : null;
    await sleep(1100);
    if (!kind) return { text: 'This demo answers Apollo for the guided plans only. Try the "What shall we create today?" box.' };
    return { text: JSON.stringify(PLANS[kind]()) };
  });
  fx['GET /api/apollo/key-info'] = { key: 'demo', endpoint: 'flash', source: 'credits' };
  fx['GET /api/apollo/health'] = { ok: true };
  fx['GET /api/apollo/history'] = () => [];
  fx['POST /api/apollo/history'] = { ok: true };
  fx['GET /api/apollo/models'] = { models: [{ id: 'gemini-3-flash', label: 'Gemini 3 Flash' }] };
  fx['GET /api/apollo/playbook'] = { ok: false };

  // ── what the dashboard scenes (and a probe) drive: window.__studioApp ───────────────────────────────────────────────
  const waitFor = async (fn, ms = 15000, step = 60) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* not ready */ } await sleep(step); }
    return null;
  };
  const el = (id) => document.getElementById(id);
  const api = window.__studioApp = {
    ready: false,
    projects: PROJECTS,
    streams,
    // Name a view; the real app's own functions do the work (selectProject, switchMode, Flow.toManual, loadPassHistory).
    //   image-results   Image Mode, the latest saved pass restored (the app's own "back where you left them" state)
    //   image-manual    Image Mode, the prompt workshop, empty
    //   icons / video / world / pixelart / editor   the other tabs, on a project that has something in them
    async show(view, projectId = 'acme-web') {
      if (view.startsWith('image')) {
        if (typeof selectProject === 'function') selectProject(projectId);
        switchMode('image');
        // selectProject reloads the pass history, and when that lands the app restores its "results" state: wait for it,
        // then pick the state this view wants.
        await loadPassHistory({ showInGrid: true });
        if (view === 'image-entry') {
          Flow.toGuided('image');
        } else if (view === 'image-manual') {
          Flow.toManual('image');
          const box = el('img-prompt');
          if (box) { box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); }
        }
      }
      if (view === 'icons' || view === 'icons-list') {
        if (typeof selectProject === 'function') selectProject(ICON_PROJECT);
        switchMode('icongen');
        await loadIconSessionsFromDisk();
        await loadIconPasses();
        Flow.toManual('icongen');
        if (view === 'icons-list') {
          switchIgSection('iconlist');
        } else {
          switchIgSection('pickwinners');
          // the app's own thumb-size slider: at 160 all six icons sit in one row, each card stacking its three takes
          const size = Math.max(120, Math.min(240, Number(params.get('igthumb')) || 160));
          const slider = el('ig-thumb-slider');
          if (slider) slider.value = String(size);
          updateIgThumbSize(size);
        }
      }
      if (view === 'animate') {
        // Image Mode's own "Animate" (the hover action on a result): the picture becomes the start frame of Image to Video
        if (typeof selectProject === 'function') selectProject(projectId);
        switchMode('image');
        await loadPassHistory({ showInGrid: true });
        await sleep(600);
        const btn = await waitFor(() => [...document.querySelectorAll('button')].find((b) => /animateImage/.test(b.getAttribute('onclick') || '') && b.dataset.path), 6000);
        if (btn) {
          // the result's hover actions (Animate, Icon Gen, ...) as the pointer would show them
          if (!el('demo-hover-style')) {
            const st = document.createElement('style');
            st.id = 'demo-hover-style';
            st.textContent = '.demo-hover .group-hover\\:opacity-100{opacity:1!important}.demo-hover .group-hover\\:pointer-events-auto{pointer-events:auto!important}';
            document.head.appendChild(st);
          }
          const cell = btn.closest('.group');
          if (cell) cell.classList.add('demo-hover');
          await sleep(900);
          btn.click();
        }
        await waitFor(() => { const r = el('ref-preview'); return r && !r.classList.contains('hidden') && el('ref-img') && el('ref-img').src; }, 8000);
        // Animate lands on Video Mode's guided entry, which hides the loaded start frame: open Director Controls, as a user would
        await sleep(1200);
        if (typeof Flow !== 'undefined' && Flow.toManual) Flow.toManual('video');
        await sleep(300);
        const zone = el('ref-drop-zone');
        if (zone) zone.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      if (view === 'video') {
        if (typeof selectProject === 'function') selectProject(projectId);
        switchMode('video');
        Flow.toManual('video');
        await loadVidHistory();
        restoreVidHistoryEntry(0);
        await sleep(500);
        const v = document.querySelector('#vid-wide-preview video, video');
        const frame = [...document.querySelectorAll('video')].find((x) => x.offsetHeight > 0) || v;
        if (frame) { frame.scrollIntoView({ block: 'center' }); frame.muted = true; frame.loop = true; frame.play().catch(() => {}); }
      }
      if (view === 'editor') {
        if (typeof selectProject === 'function') selectProject(projectId);
        switchMode('editor');
        await editorLoadImage(await artDataUri('showcase/scene-lantern-courtyard.webp'), { fileName: 'courtyard-dusk.png', name: 'courtyard-dusk.png', filePath: pathFor(projectOf(projectId), 'showcase/scene-lantern-courtyard.webp') });
      }
      if (view === 'world') {
        if (typeof selectProject === 'function') selectProject(projectId);
        switchMode('world');
        Flow.toManual('world');
        await refreshWorldHistory();
      }
      await sleep(250);
    },
    // Icon Gen > Pick Winners: choose each icon's winner, one after the other (`picks[i]` = which take of icon i).
    async pickWinners(gap = 450, picks = [1, 0, 2, 0, 1, 0]) {
      const cards = [...document.querySelectorAll('#ig-winners-grid > div')].filter((c) => c.querySelector('.group.cursor-pointer'));
      for (let i = 0; i < cards.length; i += 1) {
        const thumbs = [...cards[i].querySelectorAll('.group.cursor-pointer')];
        const t = thumbs[Math.min(thumbs.length - 1, picks[i % picks.length] || 0)];
        if (t) { t.click(); await sleep(gap); }
      }
    },
    async typePrompt(text, ms = 1500, boxId = 'img-prompt') {
      const box = el(boxId);
      if (!box) return;
      box.focus();
      const step = Math.max(8, Math.floor(ms / text.length));
      for (let i = 1; i <= text.length; i++) {
        box.value = text.slice(0, i);
        box.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(step);
      }
    },
    generate() { const b = el('btn-gen-img'); if (b) b.click(); },
    // The workshop's Provider control is a native <select>: its open list is drawn by the browser outside the page, so a page
    // capture cannot show it. Instead the control steps through real entries of its own list, then returns to the default.
    async cycleProviders(values = ['flux', 'ideogram', 'gpt', 'flux'], dwell = 900) {
      const sel = el('img-provider-select');
      if (!sel) return;
      sel.scrollIntoView({ block: 'center', behavior: 'smooth' });
      sel.focus();
      for (const v of values) {
        if (!sel.querySelector(`option[value="${v}"]`)) continue;
        sel.value = v;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(dwell);
      }
    },
    // Editor: the AI tools, opened on Fill & extend (Erase area, then Extend canvas).
    async editorFill(dwell = 1500) {
      const tile = document.querySelector('[data-ai-op="fill"]');
      if (tile) tile.scrollIntoView({ block: 'center', behavior: 'smooth' });
      await sleep(700);
      if (typeof editorSelectAiOp === 'function') editorSelectAiOp('fill');
      await sleep(dwell);
      if (typeof editorSelectAiTab === 'function') editorSelectAiTab('outpaint');
      await sleep(400);
    },
    // The guided flow: the "What shall we create today?" box -> Apollo's plan card -> the plan's own "Make it" -> results.
    make() { Flow.submitEntry('image'); },
    confirmPlan() { const b = el('img-plan-cta'); if (b) b.click(); },
  };
  // "ready" = the app's own boot (DOMContentLoaded, ends with hydrateSidebarVersion) has finished; the app declares that function
  // at top level, so it is a property of window by the time DOMContentLoaded fires and can be wrapped here.
  document.addEventListener('DOMContentLoaded', () => {
    const orig = window.hydrateSidebarVersion;
    if (typeof orig !== 'function') { setTimeout(() => { api.ready = true; }, 4000); return; }
    window.hydrateSidebarVersion = function (...a) { const r = orig.apply(this, a); setTimeout(() => { api.ready = true; }, 600); return r; };
  });
})();
