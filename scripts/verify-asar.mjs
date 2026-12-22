// Post-build integrity gate: confirm the packaged app.asar is INTERNALLY intact.
//
// A desynced index (wrong offsets/sizes) makes extracted files come out as
// scrambled bytes spanning file boundaries — which do not parse. So we extract
// the archive and PARSE-CHECK a spread of packaged code files. This is immune to
// working-tree drift (the live queue runner may edit src/ after a build), unlike
// comparing bytes to source. Normalize ASAR paths before extracting nested files.
import { existsSync, mkdirSync, rmSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { execFileSync } from '../src/managed-child-process.js';
import { extractForVerification } from './extract-asar-for-verification.mjs';
import { resolveCopySource } from './resolve-copy-source.mjs';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Fail fast if defaults/ has drifted from its canonical sources — a stale
// bundled default ships silently otherwise, since nothing else gates it.
export function checkDefaultsFreshness({
  manifestPath = join(root, 'defaults', 'sync-manifest.json'),
  root: repoRoot = root,
} = {}) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const copies = manifest.entries.filter(entry => entry.kind === 'copy');
  const problems = [];
  for (const entry of copies) {
    const destination = join(repoRoot, 'defaults', entry.destination);
    if (!existsSync(destination)) {
      problems.push(`missing defaults/${entry.destination} (declared in sync-manifest.json)`);
      continue;
    }
    const source = resolveCopySource(repoRoot, entry);
    if (!source || !existsSync(source)) {
      problems.push(`missing canonical source for defaults/${entry.destination}`);
      continue;
    }
    if (!readFileSync(source).equals(readFileSync(destination))) {
      problems.push(`stale: defaults/${entry.destination} does not match its source (${relative(repoRoot, source).replace(/\\/g, '/')})`);
    }
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const problems = checkDefaultsFreshness();
  if (problems.length) {
    console.error('[verify-asar] FAILED — defaults/ is out of sync with its canonical sources:');
    for (const problem of problems) console.error(`  ${problem}`);
    console.error('[verify-asar] Run: node scripts/sync-release-defaults.mjs');
    process.exit(1);
  }
  console.log('[verify-asar] defaults/ is in sync with its canonical sources');
}

if (isMain) {
const releaseBuild = process.env.ORBIT_RELEASE_BUILD === '1';
const macOutputDirs = ['mac-arm64', 'mac-universal', 'mac'].map(dir => join(root, 'dist', dir));

function resolveDefaultResourcesRoot() {
  if (process.platform === 'win32') return join(root, 'dist', 'win-unpacked', 'resources');
  if (process.platform === 'linux') return join(root, 'dist', 'linux-unpacked', 'resources');
  if (process.platform !== 'darwin') return join(root, 'dist', 'win-unpacked', 'resources');

  const macOutputDir = macOutputDirs.find(existsSync);
  if (!macOutputDir) {
    console.error(`[verify-asar] no mac packaged output found; looked in ${macOutputDirs.join(', ')}`);
    process.exit(1);
  }

  const appBundles = readdirSync(macOutputDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.app'));
  if (appBundles.length !== 1) {
    const found = appBundles.length ? appBundles.map(entry => entry.name).join(', ') : 'none';
    console.error(`[verify-asar] expected one .app bundle in ${macOutputDir}; found ${found}. Looked in ${macOutputDirs.join(', ')}`);
    process.exit(1);
  }

  return join(macOutputDir, appBundles[0].name, 'Contents', 'Resources');
}

const resourcesRoot = process.env.ORBIT_ASAR_RESOURCES || resolveDefaultResourcesRoot();
const archive = process.env.ORBIT_ASAR_ARCHIVE || join(resourcesRoot, 'app.asar');
if (!existsSync(archive)) { console.error(`[verify-asar] no app.asar at ${archive}`); process.exit(1); }

function findBakedMemtraceKeys(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) findBakedMemtraceKeys(path, out);
    else if (entry.name === 'memtrace-oem-key.json') out.push(path);
  }
  return out;
}

if (releaseBuild) {
  const found = findBakedMemtraceKeys(resourcesRoot);
  try {
    for (const file of asar.listPackage(archive)) {
      const normalized = file.replace(/\\/g, '/');
      if (normalized.split('/').pop() === 'memtrace-oem-key.json') found.push(`app.asar:${normalized}`);
    }
  } catch (err) {
    console.error(`[verify-asar] could not read app.asar: ${err.message}`);
    process.exit(1);
  }
  if (found.length) {
    console.error('[verify-asar] FAILED — release build contains forbidden baked Memtrace OEM key:');
    for (const path of found) {
      const label = path.startsWith('app.asar:')
        ? path
        : relative(root, path).replace(/\\/g, '/');
      console.error(`  ${label}`);
    }
    process.exit(1);
  }
  console.log('[verify-asar] release build excludes memtrace-oem-key.json');
}

const dest = join(tmpdir(), 'orbit-asar-verify');
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
const { pruned } = extractForVerification(archive, dest);
console.log(`[verify-asar] ${pruned} intentionally pruned foreign native file(s) excluded`);
// Ensure .js under the extract parse as ESM (the app is "type":"module").
writeFileSync(join(dest, 'package.json'), '{"type":"module"}');
// A syntax check alone cannot detect a lost CommonJS package boundary.
const relayUrl = pathToFileURL(join(dest, 'src/plugins/codex-live-relay.js'));
const relay = await import(relayUrl.href);
if (typeof relay.deliverBatch !== 'function') throw new Error('Packaged Codex relay failed to load');

function walk(dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(c|m)?js$|\.json$/.test(e.name)) out.push(p);
  }
}
const all = [];
for (const sub of ['src', 'electron']) { const d = join(dest, sub); if (existsSync(d)) walk(d, all); }

// Spread sample (desync cascades, so an even spread across the archive catches
// it) + always the two entry files. ~60 files keeps the gate fast.
all.sort();
const MUST = ['src/server.js', 'electron/main.js', 'src/vault.js', 'src/mcp-schema.js']
  .map(r => join(dest, r)).filter(p => existsSync(p));
const step = Math.max(1, Math.floor(all.length / 60));
const sample = new Set(MUST);
for (let i = 0; i < all.length; i += step) sample.add(all[i]);

let bad = 0, checked = 0;
for (const f of sample) {
  const rel = relative(dest, f).replace(/\\/g, '/');
  checked++;
  try {
    if (f.endsWith('.json')) JSON.parse(readFileSync(f, 'utf8'));
    else execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch {
    console.error(`  ✗ SCRAMBLED / unparseable: ${rel}`);
    bad++;
  }
}
rmSync(dest, { recursive: true, force: true });

console.log(`[verify-asar] parse-checked ${checked} packaged code files (spread sample)`);
if (bad) {
  console.error(`[verify-asar] FAILED — ${bad} file(s) don't parse; the app.asar index is desynced and the build will NOT boot. DO NOT SHIP.`);
  console.error('[verify-asar] Re-run the build; ideally with nothing editing src/ during packaging.');
  process.exit(1);
}
console.log('[verify-asar] OK — packaged code files parse; app.asar is intact.');
}
