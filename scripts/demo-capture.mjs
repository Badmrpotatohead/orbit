#!/usr/bin/env node
// Orbit demo mode — launch-video footage capture (zero dependencies).
//
// Loads the demo in headless Chromium, enumerates Object.keys(window.__demo.scenes)
// (defined by demo/runtime/scenario.js), then for each scene loads
// `?scene=<name>&clean=1` and saves a PNG (or a numbered frame sequence) per scene.
// With no scenes defined it captures the default view once, as scene "default".
//
//   node scripts/demo-capture.mjs [--url http://localhost:4870/ | --bundle dist-demo]
//        [--out .orbit/tmp/demo-capture] [--qhd | --width 1920 --height 1080 --scale 1]
//        [--scenes a,b] [--list] [--autoplay 0|1] [--clean 0|1]
//        [--wait 10000] [--scene-wait 8000] [--ready '<js expr>']
//        [--frames 120 --interval 100] [--format png|jpeg --quality 92]
//        [--play-on-capture] (start the frozen timeline immediately before frame 1)
//        [--ui basic] (set the dashboard density in the URL hash)
//        [--mobile [--scale 2]]
//
//   --mobile          phone-sized frames of the PWA demo (/mobile/): 390x844 CSS px, scale 3 by default
//                     (1170x2532 pixels), touch + Android UA. With --url, pass the app URL (.../mobile/).
//
//   --url / --bundle  what to capture. Default: ./dist-demo if built, else a live dev server
//                     (src/ + demo/runtime/) started in-process on a free port.
//   --qhd             2560x1440 output (1920x1080 layout, deviceScaleFactor 4/3: same layout,
//                     sharper pixels). Default output is 1920x1080.
//   --scenes          comma list; default all
//   --list            print the scene names and exit
//   --autoplay        append &autoplay=<v> (0 freezes the runtime's live timeline)
//   --scene-wait      ms to let each scene settle after load before the first frame
//   --ready           JS expression polled (up to 30s) after --scene-wait; capture starts when truthy
//   --frames N        capture N frames per scene as <out>/<scene>/0001.png … for ffmpeg:
//                       ffmpeg -framerate 10 -i <out>/<scene>/%04d.png -c:v libx264 -pix_fmt yuv420p out.mp4
//   --interval ms     target time between frames (default 100; capture itself may be slower, see manifest.json)
//
// Writes <out>/manifest.json describing what was captured. Uses a throwaway browser
// profile under .orbit/tmp/ and is always cleaned up.
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, sleep, MOBILE_PROFILE } from './demo-cdp.mjs';
import { startStaticServer, startDevServer } from './serve-demo.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const flag = (name) => args.includes(`--${name}`);

// --mobile: capture the PWA demo (/mobile/) in a phone viewport (390x844 CSS px, 3x = 1170x2532 pixels by
// default; --scale 2 gives 780x1688 frames). Scenes are the mobile scenes (mobile-pipeline, mobile-cli, ...).
const mobile = flag('mobile');
const qhd = !mobile && flag('qhd');
const width = Number(opt('width', mobile ? MOBILE_PROFILE.width : 1920));
const height = Number(opt('height', mobile ? MOBILE_PROFILE.height : 1080));
const scale = qhd ? 4 / 3 : Number(opt('scale', mobile ? MOBILE_PROFILE.deviceScaleFactor : 1));
const appPath = mobile ? '/mobile/' : '/';
const outDir = resolve(ROOT, opt('out', join('.orbit', 'tmp', 'demo-capture')));
const initialWait = Number(opt('wait', 10000));
const sceneWait = Number(opt('scene-wait', 8000));
const ready = opt('ready', null);
const frames = Number(opt('frames', 0));
const interval = Number(opt('interval', 100));
const format = opt('format', 'png');
const quality = Number(opt('quality', 92));
const autoplay = opt('autoplay', null);
const clean = opt('clean', '1');
const ui = opt('ui', null);
const only = opt('scenes', null)?.split(',').map((s) => s.trim()).filter(Boolean);
const ext = format === 'jpeg' ? 'jpg' : 'png';
const safe = (s) => String(s).replace(/[^a-zA-Z0-9._-]+/g, '_');

function pngSize(buf) {
  return buf.length > 24 && buf.toString('ascii', 12, 16) === 'IHDR' ? { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) } : null;
}

let server = null;
let browser = null;
let exitCode = 0;
try {
  let base = opt('url', null);
  if (!base) {
    const bundle = opt('bundle', existsSync(join(ROOT, 'dist-demo', 'index.html')) ? 'dist-demo' : null);
    if (bundle) server = await startStaticServer({ dir: resolve(ROOT, bundle), port: 0 });
    else { server = await startDevServer({ port: 0 }); console.log('[capture] no --url/--bundle and no dist-demo/: using a live dev server'); }
    base = `http://localhost:${server.port}${appPath}`;
  }
  const withQuery = (q) => {
    const u = new URL(base);
    for (const [k, v] of Object.entries(q)) if (v !== null && v !== undefined) u.searchParams.set(k, v);
    if (ui) { const hash = new URLSearchParams(u.hash.slice(1)); hash.set('ui', ui); u.hash = hash.toString(); }
    return u.toString();
  };

  browser = await launchBrowser({ width, height, deviceScaleFactor: scale, mobile });

  // 1. Discover scenes from the default (frozen, clean) view.
  await browser.navigate(withQuery({ clean, autoplay: '0' }));
  let names = [];
  for (let waited = 0; waited < initialWait; waited += 500) {
    await sleep(500);
    names = (await browser.evaluate('window.__demo && window.__demo.scenes ? Object.keys(window.__demo.scenes) : []')) || [];
    if (Array.isArray(names) && names.length) break;
  }
  if (!Array.isArray(names)) names = [];
  const titles = {};
  for (const n of names) titles[n] = await browser.evaluate(`window.__demo.scenes[${JSON.stringify(n)}]?.title ?? null`);
  console.log(`[capture] scenes: ${names.length ? names.join(', ') : '(none defined — capturing the default view)'}`);
  if (flag('list')) {
    console.log(JSON.stringify(titles, null, 2));
    await browser.close(); // process.exit below skips the finally block
    server?.server.close();
    process.exit(0);
  }

  const todo = names.length ? names.filter((n) => !only || only.includes(n)) : ['default'];
  if (only && !todo.length) throw new Error(`none of --scenes ${only.join(',')} exist (have: ${names.join(', ')})`);

  mkdirSync(outDir, { recursive: true });
  const manifest = { capturedAt: new Date().toISOString(), base, width, height, scale, format, frames: frames || 1, interval: frames ? interval : null, scenes: [] };

  // 2. One navigation per scene (fresh page state each time, as the runtime expects).
  for (const name of todo) {
    const isDefault = name === 'default' && !names.length;
    const url = isDefault ? withQuery({ clean, autoplay }) : withQuery({ scene: name, clean, autoplay });
    browser.collected.consoleErrors.length = 0;
    await browser.navigate(url);
    await sleep(sceneWait);
    if (ready) {
      for (let i = 0; i < 60; i++) { if (await browser.evaluate(ready)) break; await sleep(500); }
    }
    const entry = { scene: name, title: titles[name] ?? null, url, files: [] };
    const n = frames > 0 ? frames : 1;
    const dir = frames > 0 ? join(outDir, safe(name)) : outDir;
    mkdirSync(dir, { recursive: true });
    if (flag('play-on-capture')) {
      const started = await browser.evaluate('!!(window.__demo?.state.ready && window.__demo?.scenario && (window.__demo.scenario.play(), true))');
      if (!started) throw new Error(`scene ${name} was not ready to play at capture start`);
    }
    const t0 = Date.now();
    for (let i = 0; i < n; i++) {
      const due = t0 + i * interval;
      if (i > 0 && Date.now() < due) await sleep(due - Date.now());
      const buf = await browser.screenshot({ format, quality });
      const file = frames > 0 ? join(dir, `${String(i + 1).padStart(4, '0')}.${ext}`) : join(dir, `${safe(name)}.${ext}`);
      writeFileSync(file, buf);
      entry.files.push(file);
      if (i === 0 && format === 'png') { const s = pngSize(buf); if (s) entry.pixels = `${s.w}x${s.h}`; }
    }
    if (frames > 0) entry.effectiveFps = Number((n / Math.max(1, (Date.now() - t0) / 1000)).toFixed(2));
    entry.consoleErrors = browser.collected.consoleErrors.slice(0, 5);
    manifest.scenes.push(entry);
    console.log(`[capture] ${name}: ${n} file(s)${entry.pixels ? ` ${entry.pixels}` : ''}${entry.effectiveFps ? `, ${entry.effectiveFps} fps` : ''}${entry.consoleErrors.length ? `, ${entry.consoleErrors.length} console error(s) — see manifest.json` : ''}`);
  }
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`[capture] wrote ${outDir}`);
} catch (e) {
  console.error('[capture]', e.message);
  exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server) server.server.close();
}
process.exit(exitCode);
