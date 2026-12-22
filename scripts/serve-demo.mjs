#!/usr/bin/env node
// Orbit demo mode — servers.
//
// Dev mode (default) serves the REAL src/dashboard.html (plus its static assets)
// with the demo runtime from demo/runtime/ injected first, so the dashboard runs
// entirely on in-page data. It never proxies to a running Orbit: any non-asset
// request that reaches this server is a runtime miss, logged and answered 404.
//
//   node scripts/serve-demo.mjs [--port 4870]                 dev server, reads src/ live
//   node scripts/serve-demo.mjs --static dist-demo --port 4873  serve a BUILT bundle (scripts/build-demo.mjs)
//   node scripts/serve-demo.mjs --app mobile                    same dev server, but / redirects to the mobile PWA demo
//                                                               (the PWA is always served at /mobile/, next to the dashboard at /)
//   GET /__demo/misses  → requests the runtime failed to intercept / assets that 404ed
//   --image-studio <dir|off>  (or ORBIT_DEMO_IMAGE_STUDIO_ROOT) override where Image Studio's real front-end is read from. By default it
//                             is the copy vendored in this repository (demo/vendor/image-studio/, refreshed by
//                             scripts/vendor-image-studio.mjs); a directory reads a live Image Studio checkout READ-ONLY instead;
//                             `off` = use the srcdoc stand-in. It is served at /image-studio-app/ (see the Image Studio section below).
//   --sweep <dir|off>         (or ORBIT_DEMO_SWEEP_ROOT) the same for Sweep's real viewer: by default the copy vendored in this
//                             repository (demo/vendor/sweep/, refreshed by scripts/vendor-sweep.mjs); a directory reads a live Sweep
//                             checkout READ-ONLY; `off` = the srcdoc stand-in. Served at /sweep-app/, with its /out/ captures.
//
// node_modules is resolved from this checkout, falling back to the main
// checkout of the same repository (worktrees do not carry node_modules).
// Files are only read, never written.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, extname, dirname, relative, sep, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { demoBootHtml } from './demo-boot.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The main checkout of this repository (differs from ROOT inside a worktree).
const mainCache = new Map();
export function mainCheckout(root = ROOT) {
  if (mainCache.has(root)) return mainCache.get(root);
  let main;
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim();
    main = dirname(common);
  } catch { main = root; }
  mainCache.set(root, main);
  return main;
}

export function resolveNodeModules(root = ROOT) {
  for (const base of [root, mainCheckout(root)]) {
    const nm = join(base, 'node_modules');
    if (existsSync(join(nm, 'xterm'))) return nm;
  }
  throw new Error('node_modules with xterm not found in this checkout or the main checkout');
}

// Untracked build outputs (e.g. src/dashboard.generated.css) exist only where
// they were built. Fall back to the same relative path in the main checkout.
export function withMainFallback(file, root = ROOT) {
  const main = mainCheckout(root);
  if (!file || existsSync(file) || main === root || !file.startsWith(root)) return file;
  const alt = join(main, file.slice(root.length));
  return existsSync(alt) ? alt : file;
}

// Static routes mirror src/server.js (createApp / mountIconAssetRoutes) so asset
// URLs resolve identically. Two entries have NO route in the real server and are
// demo-only additions: the /glossary/ prefix (modules/glossary-ui.js imports
// ../glossary/atlas-renderer.js, which the real server 404s) and /favicon.ico
// (browsers ask for it; uses the dashboard favicon). /planetarium/
// is the real app (src/planetarium/index.html), served at /planetarium and /planetarium/.
export function assetTable(root = ROOT, nm = resolveNodeModules(root)) {
  const src = join(root, 'src');
  return {
    exact: {
      '/vendor/xterm.css': join(nm, 'xterm', 'css', 'xterm.css'),
      '/vendor/xterm.js': join(nm, 'xterm', 'lib', 'xterm.js'),
      '/vendor/xterm-addon-fit.js': join(nm, 'xterm-addon-fit', 'lib', 'xterm-addon-fit.js'),
      '/vendor/xterm-addon-webgl.js': join(nm, '@xterm', 'addon-webgl', 'lib', 'addon-webgl.js'),
      '/favicon.ico': join(root, 'src', 'public', 'icons', 'favicon.ico'),
      '/vendor/mermaid.min.js': join(root, 'vendor', 'mermaid.min.js'),
      '/vendor/highlight.min.js': join(root, 'vendor', 'highlight.min.js'),
      '/vendor/highlight-github.min.css': join(root, 'vendor', 'highlight-github.min.css'),
      '/vendor/diff2html.min.js': join(root, 'vendor', 'diff2html.min.js'),       // src/server.js vendors diff2html now (was cdnjs)
      '/vendor/diff2html.min.css': join(root, 'vendor', 'diff2html.min.css'),
      '/theme-tokens.css': join(src, 'theme-tokens.css'),
      '/dashboard.css': join(src, 'dashboard.css'),
      '/dashboard.generated.css': join(src, 'dashboard.generated.css'),
      '/glossary.css': join(src, 'glossary.css'),
      '/boards-panel.css': join(src, 'boards-panel.css'),
      '/completion-verdict-reader.cjs': join(src, 'completion-verdict-reader.cjs'),
      // Apollo's [ACTION:highlight|...] ring (src/server.js serves it at the root; the dashboard imports it on first use).
      '/onboarding-highlight.js': join(src, 'onboarding-highlight.js'),
      '/utils/html.js': join(src, 'utils', 'html.js'),
      '/assets/icons/discord.png': join(root, 'assets', 'icons', 'discord.png'),
      '/assets/orbit-icon.png': join(src, 'assets', 'orbit-icon.png'),
    },
    prefix: [
      ['/demo-runtime/', join(root, 'demo', 'runtime')],
      ['/modules/', join(src, 'modules')],
      ['/vendor/fonts/', join(root, 'vendor', 'fonts')],
      ['/icons/', join(src, 'public', 'icons')],
      ['/assets/icons/png/', join(root, 'assets', 'icons', 'png')],
      ['/assets/icons/providers/', join(root, 'assets', 'icons', 'providers')],
      ['/assets/images/', join(root, 'assets', 'images')], // includes /assets/images/startup/
      ['/assets/onboarding/', join(src, 'assets', 'onboarding')],
      ['/ui/animations/', join(src, 'ui', 'animations')],
      // Atlas: modules/glossary-ui.js imports ../glossary/atlas-renderer.js (the real server has no route for it).
      ['/glossary/', join(src, 'glossary')],
      // Planetarium: the real studio star-map app (src/planetarium/index.html); src/server.js serves it at /planetarium and /planetarium/.
      ['/planetarium/', join(src, 'planetarium')],
    ],
  };
}

// ── Image Studio's real front-end ─────────────────────────────────────────────────
// The dashboard embeds Sivants Studio (a separate local app, `server.js` on :4854) in an iframe. Studio's UI is ONE static
// file, renderer/index.html, plus a polyfill that talks to its backend with plain fetch() against its own origin
// (renderer/server-polyfill.js), seven small scripts, nine panel fragments and a self-hosted font set. There is no build
// step, so the demo serves those files under /image-studio-app/, with the demo runtime (demo/runtime/shim.js +
// features/image-studio-app.js) injected first. They come from the copy vendored into this repository
// (demo/vendor/image-studio/, laid out like the Image Studio repository and refreshed from a commit by
// scripts/vendor-image-studio.mjs); `--image-studio <dir>` reads a live checkout instead, read-only, never written to or executed.
// `--image-studio off` falls back to the srcdoc stand-in in features/image-studio.js.
export const IS_BASE = '/image-studio-app/';
export const IS_RUNTIME = ['shim.js', 'features/image-studio-app.js'];
export const IS_VENDOR_REL = join('demo', 'vendor', 'image-studio');

const isCheckout = (d) => existsSync(join(d, 'renderer', 'index.html')) && existsSync(join(d, 'renderer', 'server-polyfill.js'));
const warnedBadRoot = new Set();

// Where the front-end is read from: an explicit override (`--image-studio <dir>` / ORBIT_DEMO_IMAGE_STUDIO_ROOT), else the vendored
// copy. `off` and an override that is not an Image Studio checkout both answer null (the stand-in): an override that cannot be used
// never silently turns into some other checkout.
export function resolveImageStudioRoot(root = ROOT, explicit = process.env.ORBIT_DEMO_IMAGE_STUDIO_ROOT) {
  if (explicit && /^(off|none|0|false)$/i.test(explicit)) return null;
  if (explicit) {
    const d = resolve(explicit);
    if (isCheckout(d)) return d;
    if (!warnedBadRoot.has(d)) { warnedBadRoot.add(d); console.warn(`[demo] --image-studio ${d} is not an Image Studio checkout (no renderer/index.html): using the srcdoc stand-in`); }
    return null;
  }
  const vendored = join(root, IS_VENDOR_REL);
  return isCheckout(vendored) ? vendored : null;
}

// Which files of the Image Studio repository the demo serves, chosen from a file listing (repo-relative, forward slashes) so the
// same rule drives the live-checkout reader here AND scripts/vendor-image-studio.mjs (which lists a git commit). `readText(path)`
// reads renderer/vendor/fonts/fonts.css: only the font files it names are shipped. renderer/world-viewer.js is not among them: the
// served page never loads it (see renderImageStudioHtml).
export function selectImageStudioSources(listed, readText) {
  const have = new Set(listed);
  const out = ['renderer/index.html', 'renderer/server-polyfill.js', 'renderer/stitch.css', 'apollo-cta.js', 'renderer/vendor/tailwind.css', 'renderer/vendor/fonts/fonts.css'].filter((p) => have.has(p));
  for (const p of listed) if (/^renderer\/panels\/[a-z0-9-]+\.html$/.test(p) || /^shared\/[a-z0-9-]+\.js$/.test(p)) out.push(p);
  const css = 'renderer/vendor/fonts/fonts.css';
  if (have.has(css)) {
    for (const m of readText(css).matchAll(/url\(\s*['"]?(files\/[A-Za-z0-9_.-]+\.woff2)['"]?\s*\)/g)) {
      const f = `renderer/vendor/fonts/${m[1]}`;
      if (have.has(f)) out.push(f);
    }
  }
  return [...new Set(out)];
}
// repo-relative source path -> URL relative to IS_BASE (renderer/ is the app's own directory, so it is the mount root)
export const imageStudioServedRest = (src) => (src.startsWith('renderer/') ? src.slice('renderer/'.length) : src);

// Repo-relative listing of the folders selectImageStudioSources() looks into, for a directory on disk.
export function listImageStudioSources(isRoot) {
  const out = [];
  for (const dir of ['', 'renderer', 'renderer/panels', 'renderer/vendor', 'renderer/vendor/fonts', 'renderer/vendor/fonts/files', 'shared']) {
    const abs = join(isRoot, ...dir.split('/').filter(Boolean));
    if (!existsSync(abs)) continue;
    for (const f of readdirSync(abs, { withFileTypes: true })) if (f.isFile()) out.push(dir ? `${dir}/${f.name}` : f.name);
  }
  return out;
}

// Served URL (relative to IS_BASE) -> source file inside the Image Studio checkout, or null. A fixed allow-list of folders.
export function resolveImageStudioAsset(isRoot, rest) {
  if (!isRoot || !rest || rest.includes('..') || rest.includes('\\') || rest.startsWith('/')) return null;
  const R = join(isRoot, 'renderer');
  if (['server-polyfill.js', 'stitch.css'].includes(rest)) return join(R, rest);
  if (rest === 'apollo-cta.js') return join(isRoot, 'apollo-cta.js');
  if (/^vendor\/(?:tailwind\.css|fonts\/fonts\.css|fonts\/files\/[A-Za-z0-9_.-]+\.woff2)$/.test(rest)) return join(R, ...rest.split('/'));
  if (/^panels\/[a-z0-9-]+\.html$/.test(rest)) return join(R, ...rest.split('/'));
  if (/^shared\/[a-z0-9-]+\.js$/.test(rest)) return join(isRoot, ...rest.split('/'));
  return null;
}

// Every file of the app that the demo ships, as served URL -> file (index.html is rendered, not copied).
export function imageStudioFiles(isRoot) {
  const out = new Map();
  if (!isRoot) return out;
  const picked = selectImageStudioSources(listImageStudioSources(isRoot), (p) => readFileSync(join(isRoot, ...p.split('/')), 'utf8'));
  for (const src of picked) {
    if (src === 'renderer/index.html') continue;
    const rest = imageStudioServedRest(src);
    const f = resolveImageStudioAsset(isRoot, rest);
    if (f && existsSync(f)) out.set(IS_BASE + rest, f);
  }
  return out;
}

// The app's own CSP, minus what the demo must never allow: no localhost origins, no file:, no remote https images.
export const IS_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'self'";

// renderer/index.html as the real server's GET / would send it (CSP meta replaced, polyfill added, build token filled in), but
// for a page mounted at /image-studio-app/: the `../shared/`, `../apollo-cta.js` and `../node_modules/` references of the file
// (which assume renderer/ sits inside the repo) are re-pointed at the mount, and the WebGL world viewer (three + spark, 3D
// splats) is left out: it needs ~30 MB of node_modules and a GPU, and has no meaning on synthetic data.
// Needs Image Studio at or after 97255b09: older sources compare the build token with a literal that the substitution below
// rewrites too (the "backend is out of date" banner never hides), and render the Settings account section at boot before
// settingsState exists (a TypeError that stops the rest of the boot).
export async function renderImageStudioHtml(isRoot, { runtimeBase = '/demo-runtime/', headExtra = '' } = {}) {
  let html = await readFile(join(isRoot, 'renderer', 'index.html'), 'utf8');
  const before = html;
  html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, '');
  html = html.replace(/<script type="importmap">[\s\S]*?<\/script>/i, '');
  html = html.replace(/<script type="module" src="world-viewer\.js"><\/script>/, '<script>window.__demoNoWorldViewer = true;</script>');
  html = html.replace(/(["'])\.\.\/shared\//g, '$1shared/').replace(/(["'])\.\.\/apollo-cta\.js\1/g, '$1./apollo-cta.js$1');
  // The build token, exactly as the real server fills it in (server.js: split/join over the whole page): the page compares it with
  // /api/settings `assetToken` (the stale-backend banner), and the demo's settings answer 'demo'.
  html = html.split('__IS_PAGE_BUILD_TOKEN__').join('demo');
  html = html.replace('</head>', '<script src="server-polyfill.js"></script>\n</head>');
  if (html === before) throw new Error('renderer/index.html was not transformed');
  const tags = IS_RUNTIME.map((s) => `<script src="${runtimeBase}${s}"></script>`).join('');
  const m = html.match(/<meta\s+charset=[^>]*>/i);
  if (!m) throw new Error('renderer/index.html has no <meta charset>');
  const at = m.index + m[0].length;
  // <base>: every relative URL of the app (panels/, vendor/, shared/, ./apollo-cta.js) is anchored to the mount, so the page works
  // whether a host serves it at /image-studio-app/ or redirects that to /image-studio-app (Vercel with trailingSlash: false).
  return html.slice(0, at) + `<base href="${IS_BASE}"><meta http-equiv="Content-Security-Policy" content="${IS_CSP}">` + headExtra + tags + html.slice(at);
}

// ── Sweep's real viewer ───────────────────────────────────────────────────────────
// The dashboard embeds Sweep (a separate local app, `viewer/serve.js` on :7357) in an iframe. Sweep's viewer is plain static
// files (viewer/index.html + viewer/sweep-v2/*.js|css + fonts), a classic-script app that talks to its server with fetch() against
// its own origin: /api/* and the harness output tree /out/<target>/... (JSON records and PNG captures). The demo serves those files
// under /sweep-app/ with the demo runtime (shim.js + features/sweep-app.js) injected first; sweep-app.js answers every /api/* and
// /out/*.json request from in-page synthetic data, and the captures are real files under /out/acme-web/ (<img src="/out/...">
// cannot be intercepted by a script), built from the original renders in demo/runtime/media/sweep/. The viewer files come from the
// copy vendored into this repository (demo/vendor/sweep/, laid out like the Sweep repository, refreshed from a commit by
// scripts/vendor-sweep.mjs); `--sweep <dir>` reads a live Sweep checkout instead, read-only. `--sweep off` falls back to the
// srcdoc stand-in in features/sweep.js.
export const SW_BASE = '/sweep-app/';
export const SW_RUNTIME = ['shim.js', 'features/sweep-app.js'];
export const SW_VENDOR_REL = join('demo', 'vendor', 'sweep');
export const SW_MEDIA_REL = join('demo', 'runtime', 'media', 'sweep');
export const SW_TARGET = 'acme-web';

const swCheckout = (d) => existsSync(join(d, 'viewer', 'index.html')) && existsSync(join(d, 'viewer', 'sweep-v2', 'real-data.js'));
const warnedBadSweepRoot = new Set();

// Where the viewer is read from: an explicit override (`--sweep <dir>` / ORBIT_DEMO_SWEEP_ROOT), else the vendored copy. `off` and an
// override that is not a Sweep checkout both answer null (the stand-in), never some other checkout.
export function resolveSweepRoot(root = ROOT, explicit = process.env.ORBIT_DEMO_SWEEP_ROOT) {
  if (explicit && /^(off|none|0|false)$/i.test(explicit)) return null;
  if (explicit) {
    const d = resolve(explicit);
    if (swCheckout(d)) return d;
    if (!warnedBadSweepRoot.has(d)) { warnedBadSweepRoot.add(d); console.warn(`[demo] --sweep ${d} is not a Sweep checkout (no viewer/index.html): using the srcdoc stand-in`); }
    return null;
  }
  const vendored = join(root, SW_VENDOR_REL);
  return swCheckout(vendored) ? vendored : null;
}

// Which files of the Sweep repository the page needs, chosen from a file listing (repo-relative, forward slashes) so the same rule
// drives the live-checkout reader, the bundle AND scripts/vendor-sweep.mjs (which lists a git commit): index.html, every local
// script / stylesheet / image it references, and what its stylesheets load (the font files). Tests, e2e scripts, serve.js and the
// legacy visual-review.html are not part of the page. `readText(path)` reads a listed text file.
export function selectSweepSources(listed, readText) {
  const have = new Set(listed);
  const page = 'viewer/index.html';
  if (!have.has(page)) return [];
  const out = [page];
  const local = (ref, fromDir) => {
    if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
    const p = posix.normalize(posix.join(fromDir, ref.replace(/[?#].*$/, '')));
    return have.has(p) ? p : null;
  };
  const add = (p) => { if (p && !out.includes(p)) out.push(p); return p; };
  for (const m of readText(page).matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) add(local(m[1], 'viewer'));
  for (const css of out.filter((p) => p.endsWith('.css'))) {
    for (const m of readText(css).matchAll(/url\(\s*['"]?([^'")\s]+)['"]?\s*\)/g)) add(local(m[1], posix.dirname(css)));
  }
  return out;
}
// repo-relative source path -> URL relative to SW_BASE (viewer/ is the mount root)
export const sweepServedRest = (src) => (src.startsWith('viewer/') ? src.slice('viewer/'.length) : src);

// Repo-relative listing of the folders selectSweepSources() looks into, for a directory on disk.
export function listSweepSources(swRoot) {
  const out = [];
  for (const dir of ['viewer', 'viewer/sweep-v2', 'viewer/assets', 'viewer/assets/fonts']) {
    const abs = join(swRoot, ...dir.split('/'));
    if (!existsSync(abs)) continue;
    for (const f of readdirSync(abs, { withFileTypes: true })) if (f.isFile()) out.push(`${dir}/${f.name}`);
  }
  return out;
}

// The vendored copies stay byte-identical to their source commits, but a few of their seed values name the
// operator's real projects, which must not be published on the demo origin. Rewrite those in the SERVED copy
// only (dev server and build both go through here). Sweep's TARGETS / COV / ROUTES seed lists are emptied: Sweep
// itself seeds none since 55681ed (#132: targets are discovered from out/portfolio.json and local registrations,
// which sweep-app.js answers), so this is a no-op on the vendored copy and a guard for an older checkout given with
// --sweep. Image Studio's plan card carries
// a placeholder project name that the app overwrites on first generation.
function emptyConstArray(text, name) {
  const at = text.search(new RegExp(`const\\s+${name}\\s*=\\s*\\[`));
  if (at < 0) return text;
  const open = text.indexOf('[', at);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']' && --depth === 0) return `${text.slice(0, open)}[]${text.slice(i + 1)}`;
  }
  return text;
}
export function publicVendorText(url, buf) {
  if (/\/sweep-v2\/data\.js$/.test(url)) {
    let t = buf.toString('utf8');
    for (const name of ['TARGETS', 'COV', 'ROUTES']) t = emptyConstArray(t, name);
    return Buffer.from(t);
  }
  if (/\/panels\/image-mode\.html$/.test(url)) return Buffer.from(buf.toString('utf8').split('HereForIt').join('Acme Web'));
  return buf;
}

// Every file of the viewer the demo ships, as served URL -> file (index.html is rendered, not copied).
export function sweepFiles(swRoot) {
  const out = new Map();
  if (!swRoot) return out;
  const picked = selectSweepSources(listSweepSources(swRoot), (p) => readFileSync(join(swRoot, ...p.split('/')), 'utf8'));
  for (const src of picked) {
    if (src === 'viewer/index.html') continue;
    const f = join(swRoot, ...src.split('/'));
    if (existsSync(f)) out.set(SW_BASE + sweepServedRest(src), f);
  }
  return out;
}

// The captures the viewer asks for: <img src="/out/acme-web/mockup/<id>.png"> (design) and /impl/<id>.png (build). They are the
// original renders in demo/runtime/media/sweep/ (WebP bytes, served under the .png names the viewer builds; vercel.json sends the
// real Content-Type): <id>-mock.webp and <id>-build.webp differ, <id>.webp is the same picture on both sides (a surface that matches).
export function sweepOutImages(root = ROOT) {
  const dir = join(root, SW_MEDIA_REL);
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const m = f.match(/^([a-z0-9-]+?)(?:-(mock|build))?\.webp$/);
    if (!m) continue;
    const sides = m[2] === 'mock' ? ['mockup'] : m[2] === 'build' ? ['impl'] : ['mockup', 'impl'];
    for (const side of sides) out.set(`/out/${SW_TARGET}/${side}/${m[1]}.png`, join(dir, f));
  }
  return out;
}

// The viewer's own page needs nothing from outside: images, fonts and the demo's synthetic data are all same-origin.
export const SW_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";

// viewer/index.html for a page mounted at /sweep-app/: the CSP meta, a <base> (every relative URL of the page, sweep-v2/*, assets/*,
// is anchored to the mount whether a host serves it at /sweep-app/ or redirects that to /sweep-app) and the demo runtime go straight
// after <meta charset>, before any script of the page. The page itself is not otherwise touched.
export async function renderSweepHtml(swRoot, { runtimeBase = '/demo-runtime/', headExtra = '' } = {}) {
  const html = await readFile(join(swRoot, 'viewer', 'index.html'), 'utf8');
  const m = html.match(/<meta\s+charset=[^>]*>/i);
  if (!m) throw new Error('viewer/index.html has no <meta charset>');
  const at = m.index + m[0].length;
  const tags = SW_RUNTIME.map((s) => `<script src="${runtimeBase}${s}"></script>`).join('');
  return html.slice(0, at) + `<base href="${SW_BASE}"><meta http-equiv="Content-Security-Policy" content="${SW_CSP}">` + headExtra + tags + html.slice(at);
}

// ── the Reach plugin (defaults/plugins/orbit-reach/) ─────────────────────────────
// The dashboard's Plugins panel frames a plugin's own page, served by src/plugins/plugin-loader.js at /plugins/<id>/ (an
// express.static mount of the plugin folder). The demo serves the bundled first-party Reach plugin the same way, from this
// repository, at the same URLs: panel.html and editor.html get the demo runtime for plugin pages (features/reach-app.js, which hands
// the pages' call-tool and vault requests to the dashboard's runtime) right after <meta charset>; index.js and signup-snippets.js
// are served too, because features/reach.js runs the plugin's REAL tool handlers in the page (against a fake Reach). Two text
// substitutions in every served file (the files on disk are never touched): Reach's real address becomes the demo's fake host,
// and the signup signature header carries no product name of another project. Nothing else in the plugin is changed.
export const RC_BASE = '/plugins/orbit-reach/';
export const RC_DIR_REL = join('defaults', 'plugins', 'orbit-reach');
export const RC_FAKE_HOST = 'reach.pocketnotes.dev';
export const RC_FILES = ['panel.html', 'editor.html', 'panel.js', 'editor.js', 'panel.css', 'editor.css', 'reach-icon.png', 'index.js', 'signup-snippets.js'];
const RC_PAGES = new Set(['panel.html', 'editor.html']);
export function reachFiles(root = ROOT) {
  const dir = join(root, RC_DIR_REL);
  const out = new Map();
  if (!existsSync(join(dir, 'panel.html'))) return out;
  for (const f of RC_FILES) if (existsSync(join(dir, f))) out.set(RC_BASE + f, join(dir, f));
  return out;
}
export function publicReachText(url, buf) {
  if (!/\.(js|html|css)$/.test(url)) return buf;
  let t = buf.toString('utf8')
    .split('https://www.studioanchor.app').join(`https://${RC_FAKE_HOST}`)
    .split('X-DanceOS-Signature').join('X-Reach-Signature');
  const name = url.slice(url.lastIndexOf('/') + 1);
  if (RC_PAGES.has(name)) {
    const m = t.match(/<meta\s+charset=[^>]*>/i);
    const tag = '<script src="/demo-runtime/features/reach-app.js"></script>';
    t = m ? t.slice(0, m.index + m[0].length) + tag + t.slice(m.index + m[0].length) : tag + t;
  }
  return Buffer.from(t);
}

export async function renderDemoHtml(root = ROOT, { runtimeBase = '/demo-runtime/' } = {}) {
  const src = join(root, 'src');
  let registry = 'null';
  try {
    const mod = await import(`${pathToFileURL(join(src, 'model-registry.js')).href}?t=${Date.now()}`);
    registry = mod.modelRegistryBrowserPayload();
  } catch (e) {
    console.warn('[demo] model registry unavailable, injecting null:', e.message);
  }
  const manifest = JSON.parse(await readFile(join(root, 'demo', 'runtime', 'manifest.json'), 'utf8'));
  let tags = manifest.scripts.map((s) => `<script src="${runtimeBase}${s}"></script>`).join('');
  // Tells features/image-studio.js whether the real Image Studio front-end is mounted at /image-studio-app/ (else: stand-in).
  if (resolveImageStudioRoot(root)) tags = `<script>window.__demoImageStudioApp = '${IS_BASE}';</script>` + tags;
  // Same for Sweep (features/sweep.js): the real viewer is mounted at /sweep-app/ (else: srcdoc stand-in).
  if (resolveSweepRoot(root)) tags = `<script>window.__demoSweepApp = '${SW_BASE}';</script>` + tags;
  let html = await readFile(join(src, 'dashboard.html'), 'utf8');
  html = html.replace('/*__ORBIT_MODEL_REGISTRY__*/ null', registry);
  const i = html.indexOf('<head>');
  return demoBootHtml(i >= 0 ? html.slice(0, i + 6) + tags + html.slice(i + 6) : tags + html);
}

// ── mobile app (orbit-mobile/, the React/Vite PWA) ──────────────────────────────
// The PWA is built with Vite `base: '/mobile/'` and its dist is committed, so the demo serves that
// dist as-is under /mobile/ with the mobile runtime (demo/runtime/manifest.mobile.json) injected
// into the top of <head>. The real server's service worker is never served: the runtime installs a
// fake ServiceWorkerContainer (demo/runtime/mobile/pwa-boot.js) and nothing requests /mobile/sw.js.
export const MOBILE_BASE = '/mobile/';
export function mobileDistDir(root = ROOT) {
  const dist = join(root, 'orbit-mobile', 'dist');
  return existsSync(join(dist, 'index.html')) ? dist : join(mainCheckout(root), 'orbit-mobile', 'dist');
}
// Files of the committed dist that the demo never serves (the service worker would intercept the
// demo's own in-page routing and could register against a real origin).
export const MOBILE_EXCLUDED = new Set(['sw.js']);

// The ordered runtime script list for the mobile page: every script of the manifest it `extends`
// (minus `omit`), then its own `scripts`. Tracks the shared files if the data/CLI owners add one.
export async function mobileRuntimeScripts(root = ROOT) {
  const dir = join(root, 'demo', 'runtime');
  const m = JSON.parse(await readFile(join(dir, 'manifest.mobile.json'), 'utf8'));
  let base = [];
  if (m.extends) {
    const parent = JSON.parse(await readFile(join(dir, m.extends), 'utf8'));
    // `omit` entries are file names, or prefixes ending in `*` (e.g. "features/*").
    const omitted = (s) => (m.omit || []).some((o) => (o.endsWith('*') ? s.startsWith(o.slice(0, -1)) : s === o));
    base = parent.scripts.filter((s) => !omitted(s));
  }
  return [...base, ...(m.scripts || [])];
}

// `headExtra` (e.g. the bundle's CSP and robots metas) goes before the runtime scripts; the runtime scripts
// go before every other tag of the PWA's own <head>, after its <meta charset>. The shim is the first script.
export async function renderMobileHtml(root = ROOT, { runtimeBase = '/demo-runtime/', headExtra = '' } = {}) {
  const tags = (await mobileRuntimeScripts(root)).map((s) => `<script src="${runtimeBase}${s}"></script>`).join('');
  let html = await readFile(join(mobileDistDir(root), 'index.html'), 'utf8');
  // No web-app manifest: nothing for a browser to offer "Install" against, no beforeinstallprompt.
  // Favicon points at a file inside the bundle so the browser never asks the origin root for one.
  html = html.replace(/<link\s+rel="manifest"[^>]*>\s*/i, '<link rel="icon" href="/mobile/icons/icon-192.png" />');
  const m = html.match(/<meta\s+charset=[^>]*>/i);
  if (m) { const at = m.index + m[0].length; return html.slice(0, at) + headExtra + tags + html.slice(at); }
  const i = html.indexOf('<head>');
  return i >= 0 ? html.slice(0, i + 6) + headExtra + tags + html.slice(i + 6) : headExtra + tags + html;
}

// /mobile/<rest> -> file inside the committed dist, or null.
export function resolveMobileAsset(root, pathname) {
  if (!pathname.startsWith(MOBILE_BASE)) return null;
  let rest;
  try { rest = decodeURIComponent(pathname.slice(MOBILE_BASE.length)); } catch { return null; }
  if (!rest || rest.includes('..') || MOBILE_EXCLUDED.has(rest)) return null;
  return join(mobileDistDir(root), ...rest.split('/').filter(Boolean));
}

export const TYPES = {
  '.js': 'application/javascript', '.cjs': 'application/javascript', '.mjs': 'application/javascript',
  '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.ico': 'image/x-icon', '.gif': 'image/gif',
  '.mp3': 'audio/mpeg', '.webm': 'video/webm', '.mp4': 'video/mp4', '.txt': 'text/plain', '.map': 'application/json',
};
export const contentType = (file) => TYPES[extname(file).toLowerCase()] || 'application/octet-stream';

export function resolveAsset(table, pathname) {
  if (table.exact[pathname]) return table.exact[pathname];
  for (const [prefix, dir] of table.prefix) {
    if (!pathname.startsWith(prefix)) continue;
    let rest;
    try { rest = decodeURIComponent(pathname.slice(prefix.length)); } catch { return null; }
    if (rest.includes('..')) return null;
    return join(dir, rest);
  }
  return null;
}

function listen(server, port) {
  return new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(port, '127.0.0.1', () => res(server.address().port));
  });
}

function recordMiss(misses, req, p) {
  const k = `${req.method} ${p}`;
  misses.set(k, (misses.get(k) || 0) + 1);
  if (misses.get(k) === 1) console.log('[demo] miss', k);
}

function sendMisses(res, misses) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(Object.fromEntries(misses), null, 2));
}

// Dev server: live src/ + demo/runtime/. Resolves with { server, port, misses }.
export async function startDevServer({ port = 4870, root = ROOT, app = 'desktop' } = {}) {
  const nm = resolveNodeModules(root);
  const table = assetTable(root, nm);
  const misses = new Map();
  const isRoot = resolveImageStudioRoot(root);
  const swRoot = resolveSweepRoot(root);
  const swFiles = sweepFiles(swRoot);
  const swOut = swRoot ? sweepOutImages(root) : new Map();
  const rcFiles = reachFiles(root);
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    try {
      // Mobile PWA: always reachable under /mobile/; `app: 'mobile'` also sends / there.
      if (p === '/mobile' || (app === 'mobile' && (p === '/' || p === '/index.html'))) {
        res.writeHead(302, { location: MOBILE_BASE });
        return res.end();
      }
      if (p === MOBILE_BASE || p === `${MOBILE_BASE}index.html`) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(await renderMobileHtml(root));
      }
      if (p.startsWith(MOBILE_BASE)) {
        const mfile = resolveMobileAsset(root, p);
        if (mfile) {
          await stat(mfile);
          res.writeHead(200, { 'content-type': contentType(mfile), 'cache-control': 'no-store' });
          return res.end(await readFile(mfile));
        }
      }
      if (p === '/' || p === '/dashboard.html' || p === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(await renderDemoHtml(root));
      }
      if (p === '/__demo/misses') return sendMisses(res, misses);
      // Image Studio's real front-end (read-only from its checkout).
      if (isRoot && p === IS_BASE.slice(0, -1)) { res.writeHead(302, { location: IS_BASE + new URL(req.url, 'http://localhost').search }); return res.end(); }
      if (isRoot && p.startsWith(IS_BASE)) {
        const rest = decodeURIComponent(p.slice(IS_BASE.length));
        if (rest === '' || rest === 'index.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(await renderImageStudioHtml(isRoot));
        }
        const f = resolveImageStudioAsset(isRoot, rest);
        if (f) {
          await stat(f);
          res.writeHead(200, { 'content-type': contentType(f), 'cache-control': 'no-store' });
          return res.end(publicVendorText(p, await readFile(f)));
        }
      }
      // Sweep's real viewer (read-only from the vendored copy or a checkout) and its capture images.
      if (swRoot && p === SW_BASE.slice(0, -1)) { res.writeHead(302, { location: SW_BASE + new URL(req.url, 'http://localhost').search }); return res.end(); }
      if (swRoot && (p === SW_BASE || p === `${SW_BASE}index.html`)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(await renderSweepHtml(swRoot));
      }
      const swFile = swFiles.get(p) || swOut.get(p);
      if (swFile) {
        await stat(swFile);
        res.writeHead(200, { 'content-type': contentType(swFile), 'cache-control': 'no-store' });
        return res.end(publicVendorText(p, await readFile(swFile)));
      }
      // The Reach plugin's own pages and files, at the URLs the real plugin loader serves them.
      const rcFile = rcFiles.get(p);
      if (rcFile) {
        res.writeHead(200, { 'content-type': contentType(rcFile), 'cache-control': 'no-store' });
        return res.end(publicReachText(p, await readFile(rcFile)));
      }
      // /planetarium (no slash) is served like /planetarium/, as src/server.js does.
      let file = withMainFallback(resolveAsset(table, p === '/planetarium' ? '/planetarium/index.html' : p), root);
      if (file) {
        if ((await stat(file)).isDirectory()) file = join(file, 'index.html'); // /planetarium/
        res.writeHead(200, { 'content-type': contentType(file), 'cache-control': 'no-store' });
        return res.end(await readFile(file));
      }
    } catch { /* fall through to miss */ }
    recordMiss(misses, req, p);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"demo: not served"}');
  });
  const bound = await listen(server, port);
  return { server, port: bound, misses, root, nm, imageStudioRoot: isRoot, sweepRoot: swRoot };
}

// Static server for a BUILT bundle (dist-demo/). Plain file serving at the origin
// root: no SPA fallback, no rewrites, so a missing asset is a real 404 (recorded in
// `misses`, exposed at /__demo/misses) exactly as a static host would answer it.
// Resolves with { server, port, misses }.
export async function startStaticServer({ dir, port = 4873 } = {}) {
  const base = resolve(dir);
  if (!existsSync(join(base, 'index.html'))) throw new Error(`no index.html in ${base} — run scripts/build-demo.mjs first`);
  const misses = new Map();
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    try {
      if (p === '/__demo/misses') return sendMisses(res, misses);
      let rel;
      try { rel = decodeURIComponent(p); } catch { rel = null; }
      if (rel !== null && !rel.includes('..')) {
        let file = resolve(join(base, rel));
        if (file === base || file.startsWith(base + sep)) {
          if (rel.endsWith('/')) file = join(file, 'index.html');
          const st = await stat(file);
          if (st.isFile()) {
            res.writeHead(200, { 'content-type': contentType(file), 'cache-control': 'no-store' });
            return res.end(await readFile(file));
          }
          // /mobile -> /mobile/ (a sub-app directory with its own index.html)
          if (st.isDirectory() && !rel.endsWith('/') && existsSync(join(file, 'index.html'))) {
            res.writeHead(302, { location: `${p}/` });
            return res.end();
          }
        }
      }
    } catch { /* fall through to miss */ }
    recordMiss(misses, req, p);
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  const bound = await listen(server, port);
  return { server, port: bound, misses, dir: base };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
  if (opt('image-studio', null)) process.env.ORBIT_DEMO_IMAGE_STUDIO_ROOT = opt('image-studio', null);
  if (opt('sweep', null)) process.env.ORBIT_DEMO_SWEEP_ROOT = opt('sweep', null);
  const port = Number(opt('port', process.env.PORT || (opt('static', null) ? 4873 : 4870)));
  const staticDir = opt('static', null);
  if (staticDir) {
    const { port: bound, dir } = await startStaticServer({ dir: staticDir, port });
    console.log(`[demo] static bundle http://localhost:${bound}  (dir ${dir})`);
  } else {
    const app = opt('app', 'desktop');
    if (!['desktop', 'mobile'].includes(app)) throw new Error(`--app must be desktop or mobile (got ${app})`);
    const { port: bound, nm, imageStudioRoot, sweepRoot } = await startDevServer({ port, app });
    console.log(`[demo] http://localhost:${bound}  (root ${ROOT}, node_modules ${nm})`);
    console.log(`[demo] Image Studio: ${imageStudioRoot ? `real front-end from ${imageStudioRoot.startsWith(ROOT + sep) ? relative(ROOT, imageStudioRoot) : `${imageStudioRoot} (read-only)`} at ${IS_BASE}` : 'none (off, or the --image-studio directory is not a checkout): using the srcdoc stand-in'}`);
    console.log(`[demo] Sweep: ${sweepRoot ? `real viewer from ${sweepRoot.startsWith(ROOT + sep) ? relative(ROOT, sweepRoot) : `${sweepRoot} (read-only)`} at ${SW_BASE}` : 'none (off, or the --sweep directory is not a checkout): using the srcdoc stand-in'}`);
    console.log(`[demo] mobile PWA demo: http://localhost:${bound}${MOBILE_BASE}${app === 'mobile' ? '  (also served at /)' : ''}`);
  }
}
