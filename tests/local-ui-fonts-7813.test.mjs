import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import express from 'express';
import asar from '@electron/asar';
import postcss from 'postcss';

const root = fileURLToPath(new URL('../', import.meta.url));
const fontDir = join(root, 'vendor', 'fonts');
const manifest = JSON.parse(readFileSync(join(fontDir, 'sources.json'), 'utf8'));
const css = readFileSync(join(fontDir, 'fonts.css'), 'utf8');
const assets = [...new Set(manifest.fonts.flatMap(font => font.files.map(file => file.file)))];
const read = path => readFileSync(join(root, path), 'utf8');
const families = ['Plus Jakarta Sans', 'Material Symbols Outlined', 'Geist', 'Geist Mono', 'Material Symbols Rounded', 'Inter', 'JetBrains Mono'];

test('every local font is the pinned WOFF2 download and every license is present', () => {
  for (const font of manifest.fonts) {
    assert.doesNotMatch(font.stylesheet, /[?&](?:text|icon_names)=/);
    for (const asset of font.files) {
      const bytes = readFileSync(join(fontDir, asset.file));
      assert.equal(bytes.toString('ascii', 0, 4), 'wOF2');
      assert.equal(bytes.readUInt32BE(8), bytes.length);
      assert.equal(bytes.length, asset.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256);
    }
  }
  assert.equal(manifest.licenses.length, 6);
  for (const license of manifest.licenses) {
    assert.match(readFileSync(join(fontDir, license.file), 'utf8'), /SIL OPEN FONT LICENSE|Apache License/);
  }
});

test('local CSS preserves all families, icon blocking, ligatures and variable weights', () => {
  assert.doesNotMatch(css, /https?:|@import/);
  const faces = [];
  postcss.parse(css).walkAtRules('font-face', face => {
    const values = Object.fromEntries(face.nodes.map(node => [node.prop, node.value]));
    faces.push(values);
    for (const [, file] of values.src.matchAll(/url\(\.\/([^)]+)\)/g)) assert.ok(assets.includes(file), file);
  });
  assert.deepEqual(new Set(faces.map(face => face['font-family'].replaceAll("'", ''))), new Set(families));
  for (const family of ['Material Symbols Outlined', 'Material Symbols Rounded']) {
    const face = faces.find(face => face['font-family'] === `'${family}'`);
    assert.equal(face['font-display'], 'block');
    assert.equal(face['font-weight'], '100 700');
  }
  for (const name of ['outlined', 'rounded']) {
    assert.match(css, new RegExp(`\\.material-symbols-${name} \\{[\\s\\S]*?font-feature-settings: 'liga'`));
  }
  for (const style of ['normal', 'italic']) {
    for (const weight of ['300', '400', '500', '600', '700', '800']) {
      assert.ok(faces.some(face => face['font-family'] === "'Plus Jakarta Sans'" && face['font-style'] === style && face['font-weight'] === weight));
    }
  }
});

test('Orbit runtime has no Google font URLs except generated Qubic user-page support', () => {
  const exceptions = new Set(['src/qubic-theme.js', 'src/routes/qa.js']);
  function walk(relative) {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.(?:html|css|[cm]?js)$/.test(path) && !exceptions.has(path)) {
        assert.doesNotMatch(read(path), /fonts\.(?:googleapis|gstatic)\.com/, path);
      }
    }
  }
  walk('src');
  walk('electron');
  for (const page of ['src/dashboard.html', 'src/planetarium/index.html']) {
    assert.equal((read(page).match(/href="\/vendor\/fonts\/fonts\.css"/g) || []).length, 1, page);
  }
  assert.ok(JSON.parse(read('package.json')).build.files.includes('vendor/**/*'));
});

async function checkStaticRoute(t, sourceRoot) {
  const source = readFileSync(join(sourceRoot, 'src', 'server.js'), 'utf8');
  const route = source.match(/app\.use\('\/vendor\/fonts', express\.static\(join\(vendorDir, 'fonts'\), \{[\s\S]*?\}\)\);/);
  assert.ok(route, 'production font mount exists');
  const app = express();
  vm.runInNewContext(route[0], { app, express, join, vendorDir: join(sourceRoot, 'vendor') });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/vendor/fonts/`;
  for (const file of ['fonts.css', ...assets]) {
    const response = await fetch(new URL(file, base));
    assert.equal(response.status, 200, file);
    assert.match(response.headers.get('content-type'), file.endsWith('.css') ? /text\/css/ : /font\/woff2/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(join(fontDir, file)), file);
  }
  assert.equal((await fetch(new URL('.missing.woff2', base))).status, 404);
}

test('production static mount serves CSS and every font over loopback in dev', async t => {
  await checkStaticRoute(t, root);
});

// Run with ORBIT_FONTS_ASAR pointing at a freshly built app.asar. The project's
// Electron-as-Node test runner provides real ASAR filesystem handling to Express.
test('packaged ASAR includes and serves identical fonts and licenses', { skip: !process.env.ORBIT_FONTS_ASAR }, async t => {
  const archive = resolve(process.env.ORBIT_FONTS_ASAR);
  const listing = new Set(asar.listPackage(archive).map(file => file.replaceAll('\\', '/')));
  for (const file of ['fonts.css', 'sources.json', ...assets, ...manifest.licenses.map(license => license.file)]) {
    const relative = `vendor/fonts/${file}`;
    assert.ok(listing.has(`/${relative}`), relative);
    assert.deepEqual(asar.extractFile(archive, normalize(relative)), readFileSync(join(fontDir, file)), relative);
  }
  for (const page of ['src/dashboard.html', 'src/planetarium/index.html']) {
    assert.match(asar.extractFile(archive, normalize(page)).toString(), /href="\/vendor\/fonts\/fonts\.css"/);
  }
  assert.ok(process.versions.electron, 'use the Electron-as-Node test runner for ASAR serving');
  await checkStaticRoute(t, archive);
});
