#!/usr/bin/env node
// Orbit demo mode — static bundle builder.
//
// Builds a self-contained static copy of the demo (the real src/dashboard.html with
// the demo runtime injected, plus every asset it loads) that any static host can
// serve at an ORIGIN ROOT (the dashboard references /modules/…, /vendor/…, /icons/…
// by absolute path, so it cannot live under a sub-path). See demo/README.md.
//
//   node scripts/build-demo.mjs [--out dist-demo] [--minify] [--slim-images]
//        [--include /assets/icons/png/] ... [--loose-csp] [--frame-ancestors "https://www.orbitdev.app"]
//        [--css-fallback] [--quiet] [--app desktop|mobile|both]
//
//   --app            desktop (default): the dashboard at /. mobile: only the PWA demo at /mobile/ (orbit-mobile/dist,
//                    committed; never rebuilt here). both (or --mobile): one origin serves / and /mobile/.
//
//   --no-minify      disable default external + inline minification (legacy --minify flags remain accepted)
//   --no-slim-images disable default image shrinking (legacy --slim-images remains accepted)
//   --include P      also bundle URL path P (a file, or a directory ending in "/")
//   --loose-csp      only strip localhost origins from the page CSP (default also pins connect-src)
//   --frame-ancestors  who may embed the bundle: a Content-Security-Policy: frame-ancestors header in vercel.json.
//                    Default "https://www.orbitdev.app https://orbitdev.app"; "off" sends none.
//   --allow-vercel-previews  also allow https://*.vercel.app to embed it (preview builds)
//   --no-measure     do not boot the bundle in headless Chromium to build preload-manifest.json (static guess instead)
//   --css-fallback   skip Tailwind, copy the main checkout's src/dashboard.generated.css
//   --image-studio <dir|off>  where Image Studio's real front-end (bundled at /image-studio-app/) is read from. Default: the copy
//                    vendored in this repository, demo/vendor/image-studio/ (scripts/vendor-image-studio.mjs refreshes it). A
//                    directory reads a live Image Studio checkout instead (read-only; also ORBIT_DEMO_IMAGE_STUDIO_ROOT). `off`, or a
//                    directory that is not a checkout: the dashboard falls back to its srcdoc stand-in and nothing is bundled.
//   --sweep <dir|off>  the same for Sweep's real viewer (bundled at /sweep-app/, with its captures under /out/acme-web/): by default the
//                    copy vendored in demo/vendor/sweep/ (scripts/vendor-sweep.mjs refreshes it); a directory reads a live Sweep checkout
//                    read-only (also ORBIT_DEMO_SWEEP_ROOT); `off`, or a directory that is not a checkout: the srcdoc stand-in.
//
// Nothing is written inside any node_modules; all tools are loaded from the main
// checkout read-only. Output goes to <repo>/dist-demo by default (gitignored).
import { readFile, writeFile, mkdir, rm, copyFile, readdir, stat } from 'node:fs/promises';
import { existsSync, readdirSync, statSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve, dirname, extname, relative, sep, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  assetTable, renderDemoHtml, resolveAsset, resolveNodeModules, withMainFallback, mainCheckout,
  renderMobileHtml, mobileDistDir, mobileRuntimeScripts, MOBILE_EXCLUDED,
  IS_BASE, resolveImageStudioRoot, imageStudioFiles, renderImageStudioHtml,
  SW_BASE, resolveSweepRoot, sweepFiles, sweepOutImages, renderSweepHtml, publicVendorText,
  RC_BASE, reachFiles, publicReachText,
} from './serve-demo.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const all = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const flag = (name) => args.includes(`--${name}`);
if (opt('image-studio', null)) process.env.ORBIT_DEMO_IMAGE_STUDIO_ROOT = opt('image-studio', null);
if (opt('sweep', null)) process.env.ORBIT_DEMO_SWEEP_ROOT = opt('sweep', null);

// --app desktop (default) | mobile | both. `--mobile` is shorthand for `--app both`.
//   desktop  the dashboard at the origin root (unchanged behaviour)
//   mobile   the PWA at /mobile/ only (the root page forwards to it); /demo-runtime/ is shared
//   both     one origin serves the dashboard at / and the PWA at /mobile/
const APP = flag('mobile') && !opt('app', null) ? 'both' : opt('app', 'desktop');
if (!['desktop', 'mobile', 'both'].includes(APP)) throw new Error(`--app must be desktop, mobile or both (got ${APP})`);
const WANT_DESKTOP = APP !== 'mobile';
const WANT_MOBILE = APP !== 'desktop';

const OUT = resolve(ROOT, opt('out', 'dist-demo'));
const MINIFY = !flag('no-minify');
const MINIFY_INLINE = !flag('no-minify');
const SLIM = !flag('no-slim-images');
const LOOSE_CSP = flag('loose-csp');
const QUIET = flag('quiet');
// Who may embed the bundle in an <iframe> (sent as a frame-ancestors header in vercel.json). The default is the
// production website; --allow-vercel-previews adds https://*.vercel.app for preview builds; --frame-ancestors off
// sends no header.
const PROD_ANCESTORS = 'https://www.orbitdev.app https://orbitdev.app';
const ANCESTORS_ARG = opt('frame-ancestors', PROD_ANCESTORS);
// 'self' is always listed: the demo embeds its own same-origin iframes (Apollo at /#apollo, Image Studio at /image-studio-app/, Sweep at /sweep-app/),
// and frame-ancestors is checked against EVERY ancestor, including the demo page itself.
const FRAME_ANCESTORS = ANCESTORS_ARG === 'off' ? null
  : ["'self'", ANCESTORS_ARG, flag('allow-vercel-previews') ? 'https://*.vercel.app' : ''].filter(Boolean).join(' ');
const EXTRA = all('include');
const TMP = join(ROOT, '.orbit', 'tmp', 'demo-build');
const warnings = [];
const webpOutputs = [];
const log = (...a) => { if (!QUIET) console.log(...a); };
const warn = (msg) => { warnings.push(msg); console.warn(`[build-demo] WARN ${msg}`); };

const NM = resolveNodeModules(ROOT);
const MAIN = mainCheckout(ROOT);
const table = assetTable(ROOT, NM);
const TEXT_EXT = new Set(['.js', '.cjs', '.mjs', '.css', '.html', '.json', '.svg', '.txt']);
const SCAN_EXT = new Set(['.js', '.cjs', '.mjs', '.css']);

// ── output-dir safety ────────────────────────────────────────────────────────
function assertSafeOut() {
  // Never wipe the checkout itself or one of its parents (or anything inside .git).
  if (OUT === ROOT || ROOT.startsWith(OUT + sep) || OUT.split(sep).includes('.git')) {
    throw new Error(`refusing to use ${OUT} as the output directory`);
  }
  if (!existsSync(OUT)) return;
  const entries = readdirSync(OUT);
  if (entries.length && !existsSync(join(OUT, 'demo-build.json'))) {
    throw new Error(`${OUT} exists, is not empty and is not a demo bundle (no demo-build.json); pick another --out or delete it`);
  }
}

// ── generated CSS (Tailwind) ────────────────────────────────────────────────
// src/dashboard.generated.css is an untracked build output of
// `tailwindcss -i ./src/dashboard.tailwind.css -o ./src/dashboard.generated.css --minify`
// (root package.json "build:css"). Run the main checkout's tailwind CLI with THIS
// checkout as cwd so the content globs see this worktree's dashboard.html/modules, and
// point NODE_PATH at the main checkout's node_modules so tailwind.config.js can
// require('@tailwindcss/forms') without a node_modules here. Output goes to
// .orbit/tmp/, never into node_modules.
function generateCss() {
  const fallback = () => {
    const f = withMainFallback(join(ROOT, 'src', 'dashboard.generated.css'), ROOT);
    if (!existsSync(f)) throw new Error('dashboard.generated.css could not be generated and no copy exists in the main checkout');
    warn(`using ${f} copied from the main checkout — it may be stale relative to this checkout's dashboard.html/modules`);
    return f;
  };
  if (flag('css-fallback')) return fallback();
  const cli = join(NM, 'tailwindcss', 'lib', 'cli.js');
  const outFile = join(TMP, 'dashboard.generated.css');
  mkdirSync(TMP, { recursive: true });
  if (!existsSync(cli)) { warn('tailwindcss CLI not found in node_modules'); return fallback(); }
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [cli, '-i', './src/dashboard.tailwind.css', '-o', outFile, '--minify'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, NODE_PATH: NM, BROWSERSLIST_IGNORE_OLD_DATA: '1' },
  });
  if (r.status !== 0 || !existsSync(outFile) || statSync(outFile).size < 1000) {
    warn(`tailwind build failed (exit ${r.status}): ${(r.stderr || '').split('\n').slice(0, 4).join(' | ')}`);
    return fallback();
  }
  log(`[build-demo] generated CSS via tailwind in ${Date.now() - t0} ms (${statSync(outFile).size} bytes)`);
  return outFile;
}

// ── CSP ──────────────────────────────────────────────────────────────────────
// The dashboard's inline CSP meta (written for the desktop app) allows localhost
// origins and any https host. For a PUBLIC page that is wrong twice over: a stray
// request must never reach a visitor's own Orbit on localhost, and "the demo never
// talks to a real server" should be enforced, not just intended. The runtime answers
// every same-origin non-asset fetch itself and only lets CDN fetches through, so
// connect-src is pinned to 'self' plus those CDNs. script/style/img/font/frame keep
// https: (lazy CDN libs, fonts, avatars). Nothing else in the page is touched.
const CDN_CONNECT = ['https://cdn.jsdelivr.net', 'https://cdnjs.cloudflare.com', 'https://unpkg.com', 'https://fonts.googleapis.com', 'https://fonts.gstatic.com'];
function tightenCsp(content, { loose = false } = {}) {
  return content.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const [name, ...vals0] = d.split(/\s+/);
    let vals = vals0.filter((v) => !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[\d*]+)?$/.test(v));
    if (name === 'connect-src' && !loose) vals = ["'self'", 'data:', 'blob:', ...CDN_CONNECT];
    return [name, ...vals].join(' ');
  }).join('; ') + ';';
}

function finishHtml(html) {
  let cspSeen = false;
  html = html.replace(/(<meta\s+http-equiv=["']Content-Security-Policy["']\s+content=")([^"]*)(")/i, (_m, a, c, z) => {
    cspSeen = true;
    return a + tightenCsp(c, { loose: LOOSE_CSP }) + z;
  });
  if (!cspSeen) warn('no Content-Security-Policy meta found in dashboard.html; nothing tightened');
  // Keep the raw dashboard out of search: the website's /demo page is the indexable entry point.
  return html.replace('<head>', '<head><meta name="robots" content="noindex,nofollow">');
}

// ── reference walking ────────────────────────────────────────────────────────
const SERVED_PREFIX = /(?<![A-Za-z0-9_$.\/\-])((?:\.{1,2}\/)*\/?(?:modules|vendor|icons|assets|ui|utils|glossary|demo-runtime)\/[A-Za-z0-9_\-./%@+]*)/g;
const REF_TYPES = new Set(['.js', '.cjs', '.mjs', '.css', '.png', '.svg', '.webp', '.jpg', '.jpeg', '.gif', '.ico', '.woff2', '.woff', '.ttf', '.mp3', '.json']);
// /planetarium/ is not bundled: the demo shows a placeholder for it (fixtures/workspaces.js), and its index.html seeds the operator's real projects.
const WHOLE_DIRS = ['/modules/', '/demo-runtime/', '/icons/', '/ui/animations/', '/assets/icons/providers/', '/glossary/'];

// Every candidate served URL mentioned in `text`. `base` is the served URL of the
// file being scanned ('/' for the page itself).
function findRefs(text, base, kind) {
  const refs = new Set();
  const dynamic = new Set();
  const add = (raw, relBase) => {
    let ref = raw.replace(/[?#].*$/, '').replace(/[.,;:]+$/, '');
    if (!ref || /^(?:https?:|data:|blob:|file:)/i.test(ref)) return;
    const bases = ref.startsWith('/') ? [base] : [relBase, '/'];
    for (const b of bases) {
      let u;
      try { u = new URL(ref, `http://x${b}`); } catch { continue; }
      if (u.origin !== 'http://x') continue;
      let p;
      try { p = decodeURI(u.pathname); } catch { continue; }
      if (p.endsWith('/')) { if (resolveAsset(table, `${p}x`)) dynamic.add(p); return; }
      if (!REF_TYPES.has(extname(p).toLowerCase())) continue;
      const f = resolveAsset(table, p);
      if (f && (p === '/dashboard.generated.css' || existsSync(withMainFallback(f, ROOT)))) { refs.add(p); return; }
    }
  };
  for (const m of text.matchAll(SERVED_PREFIX)) add(m[1], base);
  // Every quantifier is bounded: these run over a 6 MB page and must stay linear.
  if (kind === 'css') for (const m of text.matchAll(/url\(\s{0,4}(['"]?)([^'")\s]{1,300})\1\s{0,4}\)/g)) add(m[2], base);
  if (kind === 'css') for (const m of text.matchAll(/@import\s{1,4}(?:url\()?\s{0,4}['"]([^'"\s]{1,300})['"]/g)) add(m[1], base);
  if (kind === 'js') {
    for (const m of text.matchAll(/\b(?:import|export)\b[^'"`;()]{0,300}?\bfrom\s{0,4}['"]([^'"\s]{1,300})['"]/g)) add(m[1], base);
    for (const m of text.matchAll(/\bimport\s{0,4}['"]([^'"\s]{1,300})['"]/g)) add(m[1], base);
    for (const m of text.matchAll(/\bimport\(\s{0,4}['"]([^'"\s]{1,300})['"]\s{0,4}\)/g)) add(m[1], base);
  }
  for (const k of Object.keys(table.exact)) if (text.includes(k) || text.includes(k.slice(1))) refs.add(k);
  return { refs, dynamic };
}

function listDir(dirUrl) {
  const dir = resolveAsset(table, `${dirUrl}x`)?.slice(0, -1);
  const out = [];
  if (!dir || !existsSync(dir)) return out;
  const walk = (d, u) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === '__tests__' || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(join(d, e.name), `${u}${e.name}/`);
      else if (!/\.(?:test|spec)\.[cm]?js$/.test(e.name) && !/\.md$/i.test(e.name)) out.push(`${u}${e.name}`);
    }
  };
  walk(dir, dirUrl);
  return out;
}

async function collect(overrides) {
  const files = new Map(); // served URL -> source file
  const dynamicSeen = new Map();
  const missing = [];
  const queue = [];
  const enqueue = (url) => {
    if (files.has(url)) return;
    const src = overrides.get(url) || withMainFallback(resolveAsset(table, url), ROOT);
    if (!src || !existsSync(src)) { missing.push(url); files.set(url, null); return; }
    files.set(url, src);
    if (SCAN_EXT.has(extname(url).toLowerCase())) queue.push(url);
  };

  for (const d of [...WHOLE_DIRS, ...EXTRA.filter((p) => p.endsWith('/'))]) for (const u of listDir(d)) enqueue(u);
  for (const p of EXTRA.filter((p) => !p.endsWith('/'))) enqueue(p);
  enqueue('/favicon.ico');

  const html = await renderDemoHtml(ROOT, { runtimeBase: '/demo-runtime/' });
  const absorb = ({ refs, dynamic }, from) => {
    for (const r of refs) enqueue(r);
    for (const d of dynamic) if (!WHOLE_DIRS.some((w) => d.startsWith(w))) dynamicSeen.set(d, from);
  };
  absorb(findRefs(html, '/', 'js'), 'dashboard.html');
  absorb(findRefs(html, '/', 'css'), 'dashboard.html');
  for (let i = 0; i < queue.length; i++) {
    const url = queue[i];
    const text = await readFile(files.get(url), 'utf8');
    absorb(findRefs(text, url, extname(url) === '.css' ? 'css' : 'js'), url);
  }
  return { html, files, dynamicSeen, missing };
}

// ── optional transforms ──────────────────────────────────────────────────────
function loadFromMain(name) {
  try { return createRequire(join(NM, 'x.js'))(name); } catch (e) { warn(`${name} unavailable (${e.message.split('\n')[0]})`); return null; }
}

// Whitespace + syntax minification of the page's inline classic <script> blocks
// (identifiers are NOT renamed, so globals that inline handlers and other scripts
// rely on keep their names; esbuild also leaves names alone around direct eval).
// Opt-in and riskier than --minify, which only touches external files.
async function minifyInline(html, esbuild) {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let out = '';
  let last = 0;
  let saved = 0;
  for (const m of html.matchAll(re)) {
    const attrs = m[1];
    const body = m[2];
    const plain = !/\bsrc\s*=/.test(attrs) && !/\btype\s*=\s*["']?(?!text\/javascript|module)/i.test(attrs);
    if (!plain || !body.trim()) continue;
    const isModule = /\btype\s*=\s*["']?module/i.test(attrs);
    try {
      const r = await esbuild.transform(body, { loader: 'js', minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false, legalComments: 'none', ...(isModule ? { format: 'esm' } : {}) });
      const code = r.code.replace(/<\/script/gi, '<\\/script');
      out += html.slice(last, m.index) + `<script${attrs}>${code}</script>`;
      last = m.index + m[0].length;
      saved += body.length - code.length;
    } catch (e) { throw new Error(`inline demo script at offset ${m.index} could not be built: ${String(e.message).split('\n')[0]}`); }
  }
  return { html: out + html.slice(last), saved };
}

async function emit(files, html) {
  const esbuild = MINIFY || MINIFY_INLINE ? loadFromMain('esbuild') : null;
  const sharp = SLIM ? loadFromMain('sharp') : null;
  if ((MINIFY || MINIFY_INLINE) && !esbuild) warn('--minify/--minify-inline ignored');
  if (SLIM && !sharp) warn('--slim-images ignored');
  const stats = { minified: 0, slimmed: 0, slimSaved: 0, minSaved: 0, inlineSaved: 0 };

  if (MINIFY_INLINE && esbuild) {
    const r = await minifyInline(html, esbuild);
    html = r.html;
    stats.inlineSaved = r.saved;
  }
  // Keep script order/global scope, but move the large application bodies out
  // of the document so the HTML parser can paint and cache resources separately.
  let chunk = 0;
  const chunks = [];
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (tag, attrs, body) => {
    if (/\bsrc\s*=/.test(attrs) || body.length < 65536) return tag;
    const url = `/demo-runtime/page-${++chunk}.js`;
    chunks.push([url, body]);
    return `<script${attrs} src="${url}"></script>`;
  });
  for (const [url, body] of chunks) {
    await mkdir(join(OUT, 'demo-runtime'), { recursive: true });
    await writeFile(join(OUT, url.slice(1)), body);
  }
  await writeFile(join(OUT, 'index.html'), html);
  for (const [url, src] of files) {
    if (!src) continue;
    const dest = join(OUT, ...url.split('/').filter(Boolean));
    await mkdir(dirname(dest), { recursive: true });
    const ext = extname(url).toLowerCase();
    const minifiable = ['.js', '.cjs', '.mjs'].includes(ext) || (ext === '.css' && !/generated/.test(url));
    if (esbuild && MINIFY && minifiable) {
      try {
        let code = await readFile(src, 'utf8');
        if (url === '/modules/coordinator.js') {
          code = code.replace('function _coordBuildVisualDiffOverlay(coordId, data) {', "function _coordBuildVisualDiffOverlay(coordId, data) {\nif (!window.__demoAssets.loaded('diff')) return window.__demoAssets.load('diff').then(() => _coordBuildVisualDiffOverlay(coordId, data));");
        }
        const r = await esbuild.transform(code, { loader: ext === '.css' ? 'css' : 'js', minify: true, legalComments: 'none' });
        await writeFile(dest, r.code);
        stats.minified++; stats.minSaved += Buffer.byteLength(code) - Buffer.byteLength(r.code);
        continue;
      } catch (e) { warn(`minify failed for ${url}: ${String(e.message).split('\n')[0]} — copied unminified`); }
    }
    if (sharp && ext === '.png') {
      const before = statSync(src).size;
      if (/\/assets\/onboarding\/|\/icons\/sidebar-icon\.png$|\/Qubic\.png$|\/orbit-pass16-v2-deepgreen\.png$/.test(url)) {
        const buf = await sharp(src).resize({ width: 720, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
        await writeFile(dest, buf);
        webpOutputs.push(url);
        stats.slimmed++; stats.slimSaved += before - buf.length;
        continue;
      }
      if (before > 400 * 1024) {
        try {
          const meta = await sharp(src).metadata();
          let img = sharp(src);
          if ((meta.width || 0) > 1600) img = img.resize({ width: 1600 });
          const buf = await img.png({ compressionLevel: 9, adaptiveFiltering: true, palette: true, quality: 90, effort: 8 }).toBuffer();
          if (buf.length < before) {
            await writeFile(dest, buf);
            stats.slimmed++; stats.slimSaved += before - buf.length;
            continue;
          }
        } catch (e) { warn(`slim failed for ${url}: ${String(e.message).split('\n')[0]}`); }
      }
    }
    await copyFile(src, dest);
  }
  return stats;
}

// ── Image Studio's real front-end ─────────────────────────────────────────────
// Copied out of the vendored copy (demo/vendor/image-studio/, or a read-only checkout given with --image-studio) into
// <out>/image-studio-app/ with index.html rendered by renderImageStudioHtml() (CSP pinned to the page's own origin, demo runtime
// injected first). See serve-demo.mjs.
async function emitImageStudio() {
  const isRoot = resolveImageStudioRoot(ROOT);
  if (!isRoot) { warn('no Image Studio front-end found (neither demo/vendor/image-studio nor a usable --image-studio <dir>): the bundle uses the srcdoc stand-in'); return null; }
  let copied = 0;
  let bytes = 0;
  for (const [url, src] of imageStudioFiles(isRoot)) {
    const dest = join(OUT, ...url.split('/').filter(Boolean));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, publicVendorText(url, await readFile(src)));
    copied++; bytes += statSync(src).size;
  }
  const html = (await renderImageStudioHtml(isRoot, { runtimeBase: '/demo-runtime/', headExtra: '<meta name="robots" content="noindex,nofollow">' }));
  await mkdir(join(OUT, 'image-studio-app'), { recursive: true });
  await writeFile(join(OUT, 'image-studio-app', 'index.html'), html);
  log(`[build-demo] Image Studio front-end: ${copied + 1} files, ${((bytes + html.length) / 1048576).toFixed(1)} MB from ${isRoot.startsWith(ROOT + sep) ? relative(ROOT, isRoot) : `${isRoot} (read-only)`} -> ${relative(ROOT, join(OUT, 'image-studio-app'))}${sep}`);
  return { root: isRoot, files: copied + 1 };
}

// ── Sweep's real viewer ───────────────────────────────────────────────────────
// Copied out of the vendored copy (demo/vendor/sweep/, or a read-only checkout given with --sweep) into <out>/sweep-app/ with
// index.html rendered by renderSweepHtml() (CSP pinned to the page's own origin, <base>, demo runtime injected first), plus the capture
// images the viewer asks for at /out/acme-web/{mockup,impl}/<id>.png: the original renders in demo/runtime/media/sweep/ (WebP bytes under
// the .png names the viewer builds; vercel.json sends the real Content-Type). See serve-demo.mjs.
async function emitSweep() {
  const swRoot = resolveSweepRoot(ROOT);
  if (!swRoot) { warn('no Sweep viewer found (neither demo/vendor/sweep nor a usable --sweep <dir>): the bundle uses the srcdoc stand-in'); return null; }
  let copied = 0;
  let bytes = 0;
  for (const [url, src] of [...sweepFiles(swRoot), ...sweepOutImages(ROOT)]) {
    const dest = join(OUT, ...url.split('/').filter(Boolean));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, publicVendorText(url, await readFile(src)));
    copied++; bytes += statSync(src).size;
  }
  const html = await renderSweepHtml(swRoot, { runtimeBase: '/demo-runtime/', headExtra: '<meta name="robots" content="noindex,nofollow">' });
  await mkdir(join(OUT, 'sweep-app'), { recursive: true });
  await writeFile(join(OUT, 'sweep-app', 'index.html'), html);
  log(`[build-demo] Sweep viewer: ${copied + 1} files, ${((bytes + html.length) / 1048576).toFixed(1)} MB from ${swRoot.startsWith(ROOT + sep) ? relative(ROOT, swRoot) : `${swRoot} (read-only)`} -> ${relative(ROOT, join(OUT, 'sweep-app'))}${sep} and ${relative(ROOT, join(OUT, 'out'))}${sep}`);
  return { root: swRoot, files: copied + 1 };
}

// ── the Reach plugin ─────────────────────────────────────────────────────────
// The bundled first-party plugin's own files, copied from defaults/plugins/orbit-reach/ to <out>/plugins/orbit-reach/ (the URLs the real
// plugin loader serves them at) through publicReachText(): the plugin pages get features/reach-app.js, and Reach's real address and
// the signup header name are replaced in the copy. See serve-demo.mjs.
async function emitReach() {
  const files = reachFiles(ROOT);
  if (!files.size) { warn('no Reach plugin in defaults/plugins/orbit-reach: the Reach scenes have no plugin page'); return null; }
  let bytes = 0;
  for (const [url, src] of files) {
    const dest = join(OUT, ...url.split('/').filter(Boolean));
    await mkdir(dirname(dest), { recursive: true });
    const out = publicReachText(url, await readFile(src));
    await writeFile(dest, out);
    bytes += out.length;
  }
  log(`[build-demo] Reach plugin: ${files.size} files, ${(bytes / 1048576).toFixed(2)} MB -> ${relative(ROOT, join(OUT, 'plugins', 'orbit-reach'))}${sep}`);
  return { files: files.size };
}

// ── mobile PWA ───────────────────────────────────────────────────────────────
// orbit-mobile/dist (committed, built by Vite with base '/mobile/') is copied as is to <out>/mobile/, except
// the service worker, with index.html re-rendered: the mobile runtime (demo/runtime/manifest.mobile.json)
// injected at the top of <head>, no web-app manifest link, noindex, and a CSP that pins every request to the
// page's own origin (connect-src 'self' data: blob:), so even a bug cannot reach a real Orbit server.
const MOBILE_CSP = [
  "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'self' data: blob:", "media-src 'self' data: blob:", "worker-src 'none'",
  "frame-src 'self' about: data: blob:", "object-src 'none'", "base-uri 'self'", "form-action 'self'",
].join('; ');

const mobileHeadExtra = () => `<meta name="robots" content="noindex,nofollow">${LOOSE_CSP ? '' : `<meta http-equiv="Content-Security-Policy" content="${MOBILE_CSP}">`}`;

async function listMobileDist(dir, base = dir, acc = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await listMobileDist(p, base, acc);
    else acc.push(relative(base, p).split(sep).join('/'));
  }
  return acc;
}

async function emitMobile() {
  const dist = mobileDistDir(ROOT);
  let copied = 0;
  for (const rel of await listMobileDist(dist)) {
    if (rel === 'index.html' || MOBILE_EXCLUDED.has(rel)) continue;
    const dest = join(OUT, 'mobile', ...rel.split('/'));
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(dist, rel), dest);
    copied++;
  }
  await mkdir(join(OUT, 'mobile'), { recursive: true });
  const html = await renderMobileHtml(ROOT, { runtimeBase: '/demo-runtime/', headExtra: mobileHeadExtra() });
  await writeFile(join(OUT, 'mobile', 'index.html'), html);
  log(`[build-demo] mobile PWA: ${copied + 1} files from ${relative(ROOT, dist) || dist} -> ${relative(ROOT, join(OUT, 'mobile'))}${sep}`);
}

// What a phone downloads at most: everything under /mobile/ plus the runtime scripts the mobile page loads.
async function mobileBundleSize(report) {
  const urls = (await mobileRuntimeScripts(ROOT)).map((s) => `/demo-runtime/${s}`);
  const sum = { files: 0, raw: 0, gzip: 0, brotli: 0 };
  for (const [url, s] of report.perFile) {
    if (!(url.startsWith('/mobile/') || urls.includes(url))) continue;
    sum.files++; sum.raw += s.raw; sum.gzip += s.gzip; sum.brotli += s.brotli;
  }
  return sum;
}

// ── prefetch.html + preload-manifest.json ────────────────────────────────────
// The website warms the demo's cache before a visitor opens it: it loads <demo origin>/prefetch.html#kind=mobile|desktop
// in a hidden iframe; that page fetches the paths listed in /preload-manifest.json for its kind (low priority, six
// at a time, at most 200) and tells its parent when it is done. This file is the contract; do not edit it casually.
const PREFETCH_HTML = `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>prefetch</title>
<script>
(async () => {
  const kind = /kind=mobile/.test(location.hash) ? 'mobile' : 'desktop';
  const FALLBACK = { desktop: ['/', '/dashboard.generated.css', '/dashboard.css', '/theme-tokens.css', '/demo-runtime/fonts/fonts.css', '/modules/pipeline.js'], mobile: [] };
  let list = null;
  try { const j = await (await fetch('/preload-manifest.json')).json(); if (j && j.version === 1 && Array.isArray(j[kind])) list = j[kind]; } catch {}
  list = (list || FALLBACK[kind]).filter((u) => typeof u === 'string' && u[0] === '/' && u[1] !== '/').slice(0, 200);
  const queue = list.slice(); let active = 0, done = 0;
  const finish = () => { if (!queue.length && !active) parent.postMessage({ type: 'orbit-demo:prefetched', count: done }, '*'); };
  const pump = () => { while (active < 6 && queue.length) { active++; fetch(queue.shift(), { priority: 'low' }).then((r) => r.arrayBuffer()).then(() => { done++; }).catch(() => {}).finally(() => { active--; pump(); finish(); }); } };
  if (!list.length) return finish();
  pump();
})();
</script>
`;

const PRELOAD_MAX = 200;
const outPathOf = (p) => (p === '/' ? join(OUT, 'index.html') : p.endsWith('/') ? join(OUT, ...p.split('/').filter(Boolean), 'index.html') : join(OUT, ...p.split('/').filter(Boolean)));
const NOT_PRELOAD = /^\/(__demo\/|events\/|prefetch\.html$|preload-manifest\.json$)/;

// Existing bundle files, largest first, at most PRELOAD_MAX (what a visitor's browser should have cached).
function rankPreload(paths) {
  const seen = new Set();
  const rows = [];
  for (const p of paths) {
    if (!p || p[0] !== '/' || p[1] === '/' || seen.has(p) || NOT_PRELOAD.test(p)) continue;
    seen.add(p);
    let size = -1;
    try { size = statSync(outPathOf(p)).size; } catch { /* not in the bundle */ }
    if (size >= 0) rows.push([p, size]);
  }
  return rows.sort((a, b) => b[1] - a[1]).slice(0, PRELOAD_MAX).map(([p]) => p);
}

// Static guess: what the page's own tags point at, plus the runtime scripts.
function staticBootSet(kind) {
  const page = kind === 'mobile' ? '/mobile/' : '/';
  let html = '';
  try { html = readFileSync(outPathOf(page), 'utf8'); } catch { return []; }
  const refs = [page];
  for (const m of html.matchAll(/<(?:script|link|img)\b[^>]*?\s(?:src|href)="([^"#?]+)"/g)) {
    if (!/^(?:https?:|data:|blob:)/.test(m[1])) refs.push(new URL(m[1], `https://demo.invalid${page}`).pathname);
  }
  // Include font/CSS dependencies, excluding dormant first-use media and libs.
  for (let i = 0; i < refs.length; i++) {
    if (!refs[i].endsWith('.css')) continue;
    try {
      const css = readFileSync(outPathOf(refs[i]), 'utf8');
      for (const m of css.matchAll(/url\(['"]?([^)'"\s]+)['"]?\)/g)) {
        if (/^(?:data:|https?:|blob:)/.test(m[1])) continue;
        const url = new URL(m[1], `https://demo.invalid${refs[i]}`).pathname;
        if (!refs.includes(url)) refs.push(url);
      }
    } catch { /* optional stylesheet absent */ }
  }
  return refs;
}

// Boot the bundle in headless Chromium and record every same-origin request until the demo is up and quiet.
async function measureBootSets(kinds) {
  const { launchBrowser, MOBILE_PROFILE } = await import('./demo-cdp.mjs');
  const { startStaticServer } = await import('./serve-demo.mjs');
  const server = await startStaticServer({ dir: OUT, port: 0 });
  const origin = `http://localhost:${server.port}`;
  const sets = {};
  try {
    for (const kind of kinds) {
      const b = await launchBrowser(kind === 'mobile' ? { ...MOBILE_PROFILE, mobile: true } : { width: 1600, height: 900 });
      try {
        b.collected.requests.length = 0;
        await b.navigate(`${origin}${kind === 'mobile' ? '/mobile/' : '/'}`);
        const upExpr = kind === 'mobile'
          ? "!!(window.__demo && window.__demo.state.ready && document.querySelector('nav[aria-label=\"Primary\"]'))"
          : '!!(window.__demo && window.__demo.state.ready)';
        for (let i = 0; i < 80; i++) { if (await b.evaluate(upExpr)) break; await new Promise((r) => setTimeout(r, 500)); }
        await new Promise((r) => setTimeout(r, 3000)); // lazily requested fonts / images / modules
        sets[kind] = b.collected.requests.map((u) => { try { const x = new URL(u); return x.origin === origin ? decodeURI(x.pathname) : null; } catch { return null; } });
      } finally { await b.close(); }
    }
  } finally { server.server.close(); }
  return sets;
}

async function writePrefetchFiles() {
  const kinds = [...(WANT_DESKTOP ? ['desktop'] : []), ...(WANT_MOBILE ? ['mobile'] : [])];
  let measured = null;
  if (!flag('no-measure')) {
    try { measured = await measureBootSets(kinds); } catch (e) { warn(`boot measurement failed (${String(e.message).split('\n')[0]}); preload-manifest.json uses a static guess`); }
  } else log('[build-demo] --no-measure: preload-manifest.json uses a static guess');
  const manifest = { version: 1, desktop: [], mobile: [] };
  for (const kind of kinds) manifest[kind] = rankPreload(measured && measured[kind] && measured[kind].length ? measured[kind] : staticBootSet(kind));
  await writeFile(join(OUT, 'prefetch.html'), PREFETCH_HTML);
  await writeFile(join(OUT, 'preload-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  log(`[build-demo] prefetch.html + preload-manifest.json: ${manifest.desktop.length} desktop, ${manifest.mobile.length} mobile paths (${measured ? 'measured in headless Chromium' : 'static guess'})`);
}

// ── bundle metadata files ────────────────────────────────────────────────────
function bundleHeaders() {
  const H = (key, value) => ({ key, value });
  const nocache = [H('Cache-Control', 'public, max-age=0, must-revalidate')];
  const code = [H('Cache-Control', 'public, max-age=300')];
  const shortRevalidate = [H('Cache-Control', 'public, max-age=60, must-revalidate')];
  const week = [H('Cache-Control', 'public, max-age=604800, stale-while-revalidate=2592000')];
  const immutable = [H('Cache-Control', 'public, max-age=31536000, immutable')];
  const common = [H('X-Robots-Tag', 'noindex, nofollow'), H('X-Content-Type-Options', 'nosniff'), H('Referrer-Policy', 'no-referrer')];
  if (FRAME_ANCESTORS) common.push(H('Content-Security-Policy', `frame-ancestors ${FRAME_ANCESTORS}`));
  // Order matters: Vercel merges every matching rule and later rules win for the same key,
  // so general -> specific. The pages always revalidate (a warm load is a 304). Code and CSS are not
  // content-hashed, so they get five minutes (measured: a warm boot at 10 Mbps drops from 6.0 s to 2.8 s) and
  // a redeploy is visible within that. Genuinely static assets get long lifetimes; the hash-named font
  // files and Vite's hash-named PWA bundle are immutable.
  const rules = [
    { source: '/(.*)', headers: common },
    // Vercel serves .cjs as application/node, which the browser refuses to execute under nosniff (strict MIME checking);
    // /completion-verdict-reader.cjs and the /modules/*.cjs files are classic scripts the dashboard loads.
    { source: '/(.*)\\.cjs', headers: [H('Content-Type', 'application/javascript; charset=utf-8')] },
    { source: '/', headers: nocache },
    { source: '/index.html', headers: nocache },
    { source: '/prefetch.html', headers: shortRevalidate },
    { source: '/preload-manifest.json', headers: shortRevalidate },
    { source: '/(modules|demo-runtime|utils|glossary|planetarium|ui)/(.*)', headers: code },
    { source: '/(theme-tokens|dashboard|dashboard\\.generated|glossary|boards-panel)\\.css', headers: code },
    { source: '/completion-verdict-reader.cjs', headers: code },
    { source: '/(vendor|icons|assets)/(.*)', headers: week },
    { source: '/favicon.ico', headers: week },
    { source: '/vendor/fonts/(.*)', headers: immutable },
    // Image Studio's real front-end: code revalidates every five minutes, the hash-named fonts are immutable.
    { source: '/image-studio-app/(.*)', headers: code },
    { source: '/image-studio-app/', headers: nocache },
    { source: '/image-studio-app/vendor/fonts/files/(.*)', headers: immutable },
    // Sweep's real viewer: code revalidates every five minutes, its fonts and logo are static (not hash-named: a week). The captures
    // under /out/ are WebP bytes named .png (the names the viewer builds), so the Content-Type is stated.
    { source: '/sweep-app/(.*)', headers: code },
    { source: '/sweep-app', headers: nocache },
    { source: '/sweep-app/', headers: nocache },
    { source: '/sweep-app/assets/(.*)', headers: week },
    { source: '/out/(.*)\\.png', headers: [H('Content-Type', 'image/webp'), ...week] },
    // The Reach plugin's pages and code (not content-hashed): five minutes, as the demo runtime.
    { source: '/plugins/(.*)', headers: code },
  ];
  // Preserve legacy image URLs generated by the dashboard, declare WebP bytes.
  for (const source of webpOutputs) rules.push({ source, headers: [H('Content-Type', 'image/webp')] });
  if (WANT_MOBILE) {
    rules.push(
      { source: '/mobile', headers: nocache },
      { source: '/mobile/', headers: nocache },
      { source: '/mobile/index.html', headers: nocache },
      { source: '/mobile/build.json', headers: nocache },
      { source: '/mobile/(icons|fonts)/(.*)', headers: week },
      { source: '/mobile/orbit-icon-512.png', headers: week },
      // Vite output: assets/index-<content hash>.js|css. A new build is a new file name, so these never go stale.
      { source: '/mobile/assets/(.*)', headers: immutable },
    );
  }
  return rules;
}

// ── size report ──────────────────────────────────────────────────────────────
async function walkOut(dir = OUT, acc = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walkOut(p, acc); else acc.push(p);
  }
  return acc;
}

function category(url) {
  if (url.startsWith('/mobile/')) {
    if (url === '/mobile/index.html') return 'mobile page';
    if (/\.js$/.test(url)) return 'mobile app (js)';
    if (/\.css$/.test(url)) return 'mobile css';
    if (url.startsWith('/mobile/fonts/')) return 'mobile fonts';
    return 'mobile icons/other';
  }
  if (url === '/index.html') return 'page (index.html)';
  if (url.startsWith('/image-studio-app/')) return 'image studio app';
  if (url.startsWith('/sweep-app/')) return 'sweep app';
  if (url.startsWith('/out/')) return 'sweep captures';
  if (url.startsWith(RC_BASE)) return 'reach plugin';
  if (url.startsWith('/modules/')) return 'modules (js)';
  if (url.startsWith('/demo-runtime/')) return 'demo runtime (js)';
  if (url.startsWith('/vendor/fonts/')) return 'fonts (woff2)';
  if (url.startsWith('/vendor/')) return 'vendor libs';
  if (/\.css$/.test(url)) return 'css';
  if (/\.(png|webp|jpe?g|gif|svg|ico)$/.test(url)) return 'images/icons';
  if (/\.c?m?js$/.test(url)) return 'other js';
  return 'other';
}

async function sizeReport(outFiles) {
  const cats = new Map();
  const totals = { files: 0, raw: 0, gzip: 0, brotli: 0 };
  const biggest = [];
  const perFile = new Map();
  for (const f of outFiles) {
    const url = '/' + relative(OUT, f).split(sep).join('/');
    if (url === '/demo-build.json') continue;
    const buf = await readFile(f);
    const text = TEXT_EXT.has(extname(f).toLowerCase());
    // Text is what a CDN compresses; images/fonts are already compressed, count them raw.
    const gz = text ? zlib.gzipSync(buf, { level: 9 }).length : buf.length;
    const br = text ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length : buf.length;
    const c = cats.get(category(url)) || { files: 0, raw: 0, gzip: 0, brotli: 0 };
    for (const t of [c, totals]) { t.files++; t.raw += buf.length; t.gzip += gz; t.brotli += br; }
    cats.set(category(url), c);
    biggest.push([url, buf.length]);
    perFile.set(url, { raw: buf.length, gzip: gz, brotli: br });
  }
  biggest.sort((a, b) => b[1] - a[1]);
  return { cats: Object.fromEntries([...cats].sort((a, b) => b[1].raw - a[1].raw)), totals, biggest: biggest.slice(0, 10), perFile };
}
const mb = (n) => (n / 1048576).toFixed(2).padStart(7) + ' MB';

// ── main ─────────────────────────────────────────────────────────────────────
assertSafeOut();
const t0 = Date.now();
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

let stats;
if (WANT_DESKTOP) {
  const cssFile = generateCss();
  const { html, files, dynamicSeen, missing } = await collect(new Map([['/dashboard.generated.css', cssFile]]));
  if (missing.length) warn(`referenced but not found on disk (not bundled): ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ` …(+${missing.length - 12})` : ''}`);
  if (dynamicSeen.size) warn(`dynamic asset prefixes found (only files referenced statically are bundled; add --include <dir/> if the demo needs them): ${[...dynamicSeen.keys()].join(', ')}`);
  stats = await emit(files, finishHtml(html));
} else {
  // Mobile only: no dashboard. The runtime (all of /demo-runtime/, including the mobile files) is bundled and the
  // origin root forwards to the PWA.
  const files = new Map();
  for (const u of listDir('/demo-runtime/')) files.set(u, withMainFallback(resolveAsset(table, u), ROOT));
  const fav = withMainFallback(resolveAsset(table, '/favicon.ico'), ROOT);
  if (fav && existsSync(fav)) files.set('/favicon.ico', fav);
  const forward = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta http-equiv="refresh" content="0;url=/mobile/"><title>Orbit mobile demo</title></head><body><a href="/mobile/">Open the Orbit mobile demo</a></body></html>';
  stats = await emit(files, forward);
}
let imageStudio = null;
let sweepApp = null;
if (WANT_DESKTOP) imageStudio = await emitImageStudio();
if (WANT_DESKTOP) sweepApp = await emitSweep();
let reachPlugin = null;
if (WANT_DESKTOP) reachPlugin = await emitReach();
if (WANT_MOBILE) await emitMobile();
await writePrefetchFiles();
await writeFile(join(OUT, 'vercel.json'), JSON.stringify({ cleanUrls: false, trailingSlash: false, headers: bundleHeaders() }, null, 2) + '\n');
await writeFile(join(OUT, 'robots.txt'), 'User-agent: *\nDisallow: /\n');

let commit = 'unknown';
try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { /* not a git checkout */ }
const outFiles = await walkOut();
const report = await sizeReport(outFiles);
await writeFile(join(OUT, 'demo-build.json'), JSON.stringify({
  builtAt: new Date().toISOString(), commit, app: APP, imageStudioApp: !!imageStudio, sweepApp: !!sweepApp, reachPlugin: !!reachPlugin, minify: MINIFY, slimImages: SLIM, looseCsp: LOOSE_CSP,
  fileCount: report.totals.files + 1, rawBytes: report.totals.raw,
  ...(WANT_MOBILE ? { mobile: await mobileBundleSize(report) } : {}),
}, null, 2) + '\n');

log(`\n[build-demo] ${OUT}  (main checkout ${MAIN})`);
log('category'.padEnd(22), 'files'.padStart(6), 'raw'.padStart(10), 'gzip'.padStart(10), 'brotli'.padStart(10));
for (const [name, c] of Object.entries(report.cats)) log(name.padEnd(22), String(c.files).padStart(6), mb(c.raw), mb(c.gzip), mb(c.brotli));
const t = report.totals;
log('TOTAL'.padEnd(22), String(t.files).padStart(6), mb(t.raw), mb(t.gzip), mb(t.brotli), '  (gzip/brotli: text compressed, images+fonts raw)');
log('largest:', report.biggest.map(([u, n]) => `${u} ${(n / 1048576).toFixed(2)}MB`).join(', '));
if (WANT_MOBILE) {
  const m = await mobileBundleSize(report);
  log('MOBILE BUNDLE'.padEnd(22), String(m.files).padStart(6), mb(m.raw), mb(m.gzip), mb(m.brotli), '  (/mobile/* + the runtime scripts the PWA page loads)');
}
if (MINIFY) log(`minified ${stats.minified} files, saved ${(stats.minSaved / 1048576).toFixed(2)} MB raw`);
if (MINIFY_INLINE) log(`minified inline page scripts, saved ${(stats.inlineSaved / 1048576).toFixed(2)} MB raw`);
if (SLIM) log(`slimmed ${stats.slimmed} png files, saved ${(stats.slimSaved / 1048576).toFixed(2)} MB`);
log(`[build-demo] done in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${warnings.length} warning(s)`);
log(`next: node scripts/demo-probe.mjs --bundle ${relative(ROOT, OUT) || '.'} --shot .orbit/tmp/demo-build/built.png --strict`);
if (WANT_MOBILE) log(`      node scripts/demo-probe.mjs --mobile --bundle ${relative(ROOT, OUT) || '.'} --shot .orbit/tmp/demo-mobile/built.png --strict`);
process.exit(0); // esbuild/sharp keep worker handles open
