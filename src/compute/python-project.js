import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { gzip } from 'node:zlib';
const compress = promisify(gzip);

// Only ship the public runtime bytes for the supported Pyodide release.
// Project dependencies and local configuration never become job inputs.
const runtimeFiles = {
  'pyodide.js': '718d40f1c015dd25ec724cc8fc4e2325d6a45a92ae225121ff6953f224a16f72',
  'pyodide.asm.js': '1263f02b5b26099b96112378156f242dd98b39a8201ba7765e5fe3d455c5ce91',
  'pyodide.asm.wasm': 'e2f4ee75b325e35eb31bfb8c613d4dd5098f5502c156a97847686875b5025480',
  'python_stdlib.zip': '4298b6ee445cb724c3973437da47789752b9e6ff4e26619026b283ec801fc46b',
  'pyodide-lock.json': '3256ffc76388de0e37f4b34d42ab484268d1afc675179ff97b2a5bb14f84ccac',
};

let cachedAssets = null;
async function loadRuntime(runtimeDir, maxBytes) {
  const assets = {};
  for (const [name, digest] of Object.entries(runtimeFiles)) {
    const path = join(runtimeDir, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size > maxBytes) throw new Error('Python jobs require pyodide@0.29.3 in the submitting project.');
    const bytes = await readFile(path);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error('The installed Python runtime differs from pyodide@0.29.3.');
    }
    assets[name] = (await compress(bytes)).toString('base64');
  }
  return JSON.stringify(assets);
}

export async function buildPythonBundle(projectRoot, source, maxBytes) {
  const runtimeDir = join(projectRoot, 'node_modules', 'pyodide');
  // Simultaneous shards share only verified public interpreter assets.
  if (cachedAssets?.runtimeDir !== runtimeDir) cachedAssets = { runtimeDir, promise: loadRuntime(runtimeDir, maxBytes) };
  const cache = cachedAssets;
  let assets;
  try { assets = await cache.promise; }
  catch (error) { if (cachedAssets === cache) cachedAssets = null; throw error; }
  const adapter = await readFile(new URL('../jobs/templates/python-worker-runtime.mjs', import.meta.url), 'utf8');
  const bundle = Buffer.from(adapter + '\nconst files = ' + assets
    + ';\nconst source = ' + JSON.stringify(source) + ';\nexport default input => runPython(input, files, source);\n');
  if (bundle.length > maxBytes) throw new Error('The packaged Python job exceeds the signed worker size limit.');
  return bundle;
}
