import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const swPath = path.join(root, 'src', 'public', 'sw.js');
const watchedPaths = [
  path.join(root, 'src', 'modules', 'mobile-shell.js'),
  path.join(root, 'orbit-mobile', 'src'),
];

async function collectNewestMtime(target) {
  let info;
  try {
    info = await stat(target);
  } catch {
    return 0;
  }

  if (info.isDirectory()) {
    const entries = await readdir(target, { withFileTypes: true });
    const mtimes = await Promise.all(entries.map((entry) => {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') return 0;
      return collectNewestMtime(path.join(target, entry.name));
    }));
    return Math.max(info.mtimeMs, ...mtimes);
  }

  return info.mtimeMs;
}

function stampFromMtime(ms) {
  const d = new Date(Math.max(0, Math.floor(ms)));
  const pad = (n) => String(n).padStart(2, '0');
  return [
    d.getUTCFullYear(),
    pad(d.getUTCMonth() + 1),
    pad(d.getUTCDate()),
    pad(d.getUTCHours()),
    pad(d.getUTCMinutes()),
    pad(d.getUTCSeconds()),
  ].join('');
}

const newest = Math.max(...await Promise.all(watchedPaths.map(collectNewestMtime)));
const version = `orbit-shell-v6-${stampFromMtime(newest || Date.now())}`;
const source = await readFile(swPath, 'utf8');
const next = source.replace(
  /const CACHE_NAME = 'orbit-shell-v6-[^']+'; \/\/ auto-updated by scripts\/update-sw-cache-version\.mjs/,
  `const CACHE_NAME = '${version}'; // auto-updated by scripts/update-sw-cache-version.mjs`
);

if (next === source) {
  if (!/const CACHE_NAME = 'orbit-shell-v6-[^']+';/.test(source)) {
    // sw.js no longer uses a versioned shell cache — it's now a self-unregistering
    // poison-pill service worker with no CACHE_NAME to bump. Skip quietly instead of
    // throwing, which otherwise aborts `prestart` and blocks `npm start` from source.
    console.log('sw.js has no versioned CACHE_NAME token — skipping cache-version bump.');
  }
} else {
  await writeFile(swPath, next, 'utf8');
  console.log(`Updated service worker cache to ${version}`);
}
