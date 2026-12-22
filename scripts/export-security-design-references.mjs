// Export the Security Mode design prototype's artboards as static references.
//
// This runs the original prototype only long enough for React/Babel to render
// its own artboards. Each output contains one selected artboard, inlined local
// styles, no scripts, and no remote asset links. It never starts Orbit.

import { spawnSync } from '../src/managed-child-process.js';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const BUNDLE = join(repoRoot, 'context', 'design-references', 'design_handoff_security_mode', 'design-files');
const PROTOTYPE = 'Security Mode.html';
const OUT_DIR = join(repoRoot, 'context', 'reference-screens', 'security');
const VIEWPORT = { width: 1440, height: 900 };
const SWEEP_ROOT = process.env.SWEEP_ROOT?.trim() || null;
const GOOGLE_GEIST_CSS = 'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&display=swap';
const ASSET_FILES = {
  rocket: { sources: [join(OUT_DIR, 'orbit-rocket.png'), join(BUNDLE, 'orbit-rocket.png')], mime: 'image/png', name: 'orbit-rocket.png' },
  geistMono: { sources: [join(OUT_DIR, 'geist-mono.woff2'), ...(SWEEP_ROOT ? [join(SWEEP_ROOT, 'node_modules/@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2')] : [])], mime: 'font/woff2', name: 'geist-mono.woff2' },
  symbols: { sources: [join(OUT_DIR, 'material-symbols-rounded.woff2'), ...(SWEEP_ROOT ? [join(SWEEP_ROOT, 'node_modules/material-symbols/material-symbols-rounded.woff2')] : [])], mime: 'font/woff2', name: 'material-symbols-rounded.woff2' },
};
const GEIST_SANS = [
  { weight: 400, name: 'geist-400.ttf', sourceUrl: 'https://fonts.gstatic.com/s/geist/v5/gyBhhwUxId8gMGYQMKR3pzfaWI_RnOM4nQ.ttf' },
  { weight: 500, name: 'geist-500.ttf', sourceUrl: 'https://fonts.gstatic.com/s/geist/v5/gyBhhwUxId8gMGYQMKR3pzfaWI_RruM4nQ.ttf' },
  { weight: 600, name: 'geist-600.ttf', sourceUrl: 'https://fonts.gstatic.com/s/geist/v5/gyBhhwUxId8gMGYQMKR3pzfaWI_RQuQ4nQ.ttf' },
  { weight: 700, name: 'geist-700.ttf', sourceUrl: 'https://fonts.gstatic.com/s/geist/v5/gyBhhwUxId8gMGYQMKR3pzfaWI_Re-Q4nQ.ttf' },
].map((font) => ({ ...font, sources: [join(OUT_DIR, font.name)] }));

if (!process.versions.electron) {
  const electronBin = process.platform === 'win32'
    ? join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
    : join(repoRoot, 'node_modules', '.bin', 'electron');
  const result = spawnSync(electronBin, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    cwd: repoRoot, env: { ...process.env }, stdio: 'inherit', windowsHide: process.platform === 'win32',
  });
  process.exit(result.error ? 1 : (result.status ?? 1));
}

const { app, BrowserWindow } = await import('electron');

const SURFACES = [
  ['connect', 'connect', 'Connect an AI key'],
  ['dashboard', 'dash', 'Dashboard home'],
  ['confirm', 'confirm', 'Confirm an audit'],
  ['running', 'running', 'Audit running'],
  ['results', 'results', 'Audit results'],
  ['clean', 'clean', 'Clean result'],
  ['finding', 'finding', 'Finding detail'],
  ['fix', 'fix', 'Code fix preview'],
  ['fix-secret', 'fixsecret', 'Secret fix and rotation'],
  ['confirmed', 'confirmed', 'Confirmed fixed'],
  ['plan', 'plan', 'Fix plan'],
  ['campaign', 'campaign', 'Working the plan'],
  ['export', 'export', 'Export report'],
  ['set-aside', 'aside', 'Set aside'],
  ['trends', 'trends', 'Trends'],
  ['manage', 'manage', 'Manage past audits'],
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jsx': 'text/babel; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
};

function startBundleServer() {
  const server = createServer((req, res) => {
    const name = decodeURIComponent(String(req.url || '/').split('?')[0].replace(/^\/+/, '')) || PROTOTYPE;
    if (name.includes('..')) { res.writeHead(400); res.end('no'); return; }
    const file = join(BUNDLE, name);
    if (!existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[extname(name).toLowerCase()] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function copyAssets() {
  mkdirSync(OUT_DIR, { recursive: true });
  const assets = {};
  for (const [name, descriptor] of Object.entries(ASSET_FILES)) {
    const source = descriptor.sources.find((file) => existsSync(file));
    if (!source) { assets[name] = null; continue; }
    const target = join(OUT_DIR, descriptor.name);
    if (source !== target) copyFileSync(source, target);
    assets[name] = descriptor.name;
  }
  const geistSans = {};
  for (const descriptor of GEIST_SANS) {
    const source = descriptor.sources.find((file) => existsSync(file));
    if (!source) continue;
    const target = join(OUT_DIR, descriptor.name);
    if (source !== target) copyFileSync(source, target);
    geistSans[descriptor.weight] = descriptor.name;
  }
  assets.geistSans = Object.keys(geistSans).length ? geistSans : null;
  const staleSubstitute = join(OUT_DIR, 'nunito-sans.woff2');
  if (existsSync(staleSubstitute)) unlinkSync(staleSubstitute);
  return assets;
}

function existingAssetName(descriptor) {
  return descriptor.sources.some((file) => existsSync(file)) ? descriptor.name : null;
}

function checkAssets() {
  const assets = Object.fromEntries(Object.entries(ASSET_FILES).map(([name, descriptor]) => [name, existingAssetName(descriptor)]));
  const geistSans = Object.fromEntries(GEIST_SANS.filter((descriptor) => descriptor.sources.some((file) => existsSync(file))).map((descriptor) => [descriptor.weight, descriptor.name]));
  assets.geistSans = Object.keys(geistSans).length ? geistSans : null;
  return assets;
}

function missingAssets(assets) {
  const missing = Object.entries(assets).filter(([, value]) => !value).map(([name]) => name);
  for (const descriptor of GEIST_SANS) {
    if (!assets.geistSans?.[descriptor.weight]) missing.push(`geistSans-${descriptor.weight}`);
  }
  return missing;
}

function assetProvenance(assets) {
  const records = {};
  for (const [name, descriptor] of Object.entries(ASSET_FILES)) {
    const outputName = assets[name];
    if (!outputName) continue;
    const file = join(OUT_DIR, outputName);
    records[name] = { file: outputName, sha256: hashFile(file), source: descriptor.sources.find((candidate) => existsSync(candidate)) };
  }
  records.geistSans = {};
  for (const descriptor of GEIST_SANS) {
    if (!assets.geistSans?.[descriptor.weight]) continue;
    const file = join(OUT_DIR, descriptor.name);
    records.geistSans[descriptor.weight] = { file: descriptor.name, sha256: hashFile(file), source: descriptor.sourceUrl };
  }
  return records;
}

const SERIALISE = String.raw`((info) => {
  const source = document.querySelector('[data-dc-slot="' + info.artboard + '"] .dc-card');
  if (!source) return { error: 'artboard was not rendered: ' + info.artboard };
  const card = source.cloneNode(true);
  for (const node of card.querySelectorAll('[data-noncommentable], .dc-header, .dc-grip, .dc-btns, .dc-menu, .dc-expand')) node.remove();
  const styles = [...document.querySelectorAll('style')].map((style) => style.textContent || '').join('\n\n');
  const assets = window.__securityReferenceAssets || {};
  for (const image of card.querySelectorAll('img[src]')) {
    if (image.getAttribute('src') === 'orbit-rocket.png' && assets.rocket) image.setAttribute('src', assets.rocket);
  }
  const fontStyles = [
    assets.geistMono && '@font-face{font-family:"Geist Mono";font-style:normal;font-weight:100 900;src:url(' + assets.geistMono + ') format("woff2");font-display:block}',
    assets.symbols && '@font-face{font-family:"Material Symbols Rounded";font-style:normal;font-weight:100 700;src:url(' + assets.symbols + ') format("woff2");font-display:block}',
    ...Object.entries(assets.geistSans || {}).map(([weight, name]) => '@font-face{font-family:Geist;font-style:normal;font-weight:' + weight + ';src:url(' + name + ') format("truetype");font-display:block}'),
  ].filter(Boolean).join('');
  const text = card.textContent || '';
  const html = '<!doctype html>\n<html lang="en"><head>'
    + '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>Orbit Security design reference — ' + info.id + '</title>'
    + '<style>html,body{margin:0;padding:0;background:#f0eee9;color:#2A2117}body{overflow:auto;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}button{font-family:inherit}' + fontStyles + styles + '</style>'
    + '</head><body><main id="root" data-surface="security" data-state="' + info.id + '" data-screen="' + info.screen + '" data-reference-label="' + info.label + '">' + card.outerHTML + '</main></body></html>';
  return { html, bodyChars: text.length, width: source.getBoundingClientRect().width, height: source.getBoundingClientRect().height };
})`;

const CHECK_ONLY = process.argv.includes('--check');

async function main() {
  if (!existsSync(join(BUNDLE, PROTOTYPE))) {
    console.error(`[export-security-design-references] missing ${PROTOTYPE}`);
    app.exit(1); return;
  }
  if (!CHECK_ONLY) mkdirSync(OUT_DIR, { recursive: true });
  const assets = CHECK_ONLY ? checkAssets() : copyAssets();
  const missing = missingAssets(assets);
  if (missing.length) {
    console.error(`[export-security-design-references] missing required local assets: ${missing.join(', ')}. Preserve the generated reference assets or set SWEEP_ROOT to an external tooling checkout containing Geist Mono and Material Symbols.`);
    app.exit(1); return;
  }
  const { server, port } = await startBundleServer();
  const url = `http://127.0.0.1:${port}/${encodeURIComponent(PROTOTYPE)}`;
  const win = new BrowserWindow({
    width: VIEWPORT.width, height: VIEWPORT.height, show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: false },
  });
  const sourceBytes = readFileSync(join(BUNDLE, PROTOTYPE));
  const sourceSha256 = createHash('sha256').update(sourceBytes).digest('hex');
  const records = [];
  let failed = 0;
  try {
    await win.loadURL(url);
    await win.webContents.executeJavaScript(String.raw`(async () => {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const root = document.getElementById('root');
        if (root && root.querySelector('[data-dc-slot="connect"] .dc-card')) return true;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error('the Security prototype did not render within 60s');
    })()`, true);
    await win.webContents.executeJavaScript(`window.__securityReferenceAssets = ${JSON.stringify(assets)}; true`, true);
    for (const [id, artboard, screen] of SURFACES) {
      const out = await win.webContents.executeJavaScript(`(${SERIALISE})(${JSON.stringify({ id, artboard, screen, label: screen })})`, true);
      const remoteAsset = /<(?:script|link|img|iframe|source)\b[^>]+(?:src|href)\s*=\s*["']https?:/i.test(out?.html || '');
      if (!out || out.error || !out.html || out.html.includes('<script') || remoteAsset || out.bodyChars < 100) {
        const reason = out?.error || (out?.html?.includes('<script') ? 'script survived static serialization' : remoteAsset ? 'remote asset survived static serialization' : 'empty artboard');
        console.error(`[export-security-design-references] ${id}: ${reason}`);
        records.push({ id, status: 'failed', reason }); failed += 1; continue;
      }
      const file = join(OUT_DIR, `${id}.html`);
      if (!CHECK_ONLY) writeFileSync(file, out.html, 'utf8');
      records.push({
        id, status: 'exported', screen, artboard,
        file: `context/reference-screens/security/${id}.html`,
        bytes: Buffer.byteLength(out.html, 'utf8'), bodyChars: out.bodyChars,
        renderedCard: { width: Math.round(out.width), height: Math.round(out.height) },
        scripts: false, remoteAssets: false,
      });
      console.log(`[export-security-design-references] ${id}: ${Buffer.byteLength(out.html, 'utf8')} bytes`);
    }
  } catch (error) {
    console.error(`[export-security-design-references] FATAL: ${error?.message || error}`); failed += 1;
  }
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    generator: 'scripts/export-security-design-references.mjs',
    source: {
      bundle: 'context/design-references/design_handoff_security_mode/design-files',
      prototype: PROTOTYPE,
      sha256: sourceSha256,
      note: 'Static exports of the original Security Mode design prototype artboards; Orbit was not started.',
    },
    viewport: VIEWPORT,
    electron: process.versions.electron,
    staticContract: { scripts: false, remoteAssets: false, sourceOnly: true, localAssets: Object.fromEntries(Object.entries(assets).map(([name, value]) => [name, Boolean(value)])), fontSource: GOOGLE_GEIST_CSS, assetProvenance: assetProvenance(assets) },
    surfaces: records,
    summary: { total: SURFACES.length, exported: records.filter((r) => r.status === 'exported').length, failed: records.filter((r) => r.status === 'failed').length },
  };
  if (!CHECK_ONLY) {
    writeFileSync(join(OUT_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
  try { win.destroy(); } catch { /* already gone */ }
  try { server.close(); } catch { /* already gone */ }
  app.exit(failed ? 1 : 0);
}

app.whenReady().then(main).catch((error) => {
  console.error(`[export-security-design-references] FATAL: ${error?.stack || error}`);
  app.exit(1);
});
