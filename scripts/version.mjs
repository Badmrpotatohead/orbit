// Read / bump / set the package.json version WITHOUT reformatting the file.
//   node scripts/version.mjs current      -> prints current version
//   node scripts/version.mjs next         -> prints current with patch +1
//   node scripts/version.mjs set X.Y.Z    -> writes X.Y.Z into package.json
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
const rootDir = dirname(pkgPath);
const lockPath = join(rootDir, 'package-lock.json');
const raw = readFileSync(pkgPath, 'utf8');
const cur = (raw.match(/"version"\s*:\s*"([^"]+)"/) || [])[1];
if (!cur) { console.error('[version] no "version" field in package.json'); process.exit(1); }

const nextPatch = () => { const p = cur.split('.'); p[2] = String((Number(p[2]) || 0) + 1); return p.join('.'); };
const cmd = process.argv[2];

if (cmd === 'current' || !cmd) {
  // Bare invocation defaults to printing the current version (exit 0) — Dispatch runs
  // the configured versionCommand with no subcommand just to read the version.
  process.stdout.write(cur);
} else if (cmd === 'next') {
  process.stdout.write(nextPatch());
} else if (cmd === 'set') {
  const v = (process.argv[3] || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(v)) { console.error(`[version] invalid "${v}" — expected X.Y.Z`); process.exit(1); }
  if (v === cur) { console.log(`[version] already ${v} — no change`); process.exit(0); }
  writeFileSync(pkgPath, raw.replace(/("version"\s*:\s*")[^"]+(")/, `$1${v}$2`));

  if (existsSync(lockPath)) {
    const lockRaw = readFileSync(lockPath, 'utf8');
    const lock = JSON.parse(lockRaw);
    const previousLockVersion = lock.version;
    const previousPackageVersion = lock.packages?.['']?.version;

    lock.version = v;
    if (!lock.packages || typeof lock.packages !== 'object') lock.packages = {};
    if (!lock.packages[''] || typeof lock.packages[''] !== 'object') lock.packages[''] = {};
    lock.packages[''].version = v;

    const indentation = (lockRaw.match(/^[ \t]+(?=")/m) || [])[0] || '';
    const lineEnding = lockRaw.includes('\r\n') ? '\r\n' : '\n';
    const trailingNewline = lockRaw.endsWith('\r\n') || lockRaw.endsWith('\n') ? lineEnding : '';
    const serialized = JSON.stringify(lock, null, indentation).replace(/\n/g, lineEnding) + trailingNewline;
    writeFileSync(lockPath, serialized);

    if (previousLockVersion !== v || previousPackageVersion !== v) {
      console.log(`[version] package-lock.json ${previousLockVersion} -> ${v}`);
    }
  }
  console.log(`[version] ${cur} -> ${v}`);
} else {
  console.error('usage: version.mjs current|next|set X.Y.Z');
  process.exit(1);
}
