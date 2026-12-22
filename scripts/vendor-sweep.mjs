#!/usr/bin/env node
// Orbit demo mode — vendor Sweep's viewer into this repository. Zero dependencies (node + git only).
//
// The demo's Sweep workspace runs Sweep's REAL viewer on synthetic data (demo/README.md, "Sweep (the real viewer)"). Its files are
// vendored into demo/vendor/sweep/ so a clean checkout of Orbit builds the demo without any other repository. This script refreshes
// that copy from a COMMIT of the Sweep repository (never its working tree, which may hold unrelated uncommitted edits), byte for byte,
// laid out like the Sweep repository (viewer/index.html, viewer/sweep-v2/*, viewer/assets/*).
//
//   node scripts/vendor-sweep.mjs --repo "../Sweep" --commit f68a73a
//       --repo <dir>     a Sweep git repository (default: ORBIT_DEMO_SWEEP_ROOT, else ../Sweep beside this repo)
//       --commit <rev>   the commit to read (default HEAD of that repository; pin an explicit sha for a reproducible refresh)
//       --out <dir>      where to write (default demo/vendor/sweep, replaced wholesale)
//       --dry-run        list what would be written, write nothing
//       --verify         do not refresh: check the vendored files against VENDOR.json (sizes and sha256)
//
// Which files: the ones the viewer page needs (selectSweepSources() in scripts/serve-demo.mjs, the same rule the dev server and the
// bundle use): viewer/index.html, the scripts, stylesheet and image it references, and the font files its stylesheet loads. Sweep's
// tests, its e2e scripts, serve.js and the legacy visual-review.html are not part of the page and are not vendored. VENDOR.json records
// the source repository name, commit, commit date, licence, every file with its size and sha256, and when it was vendored.
// Nothing is ever written to the Sweep repository, and nothing in it is built, installed or run.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectSweepSources, SW_VENDOR_REL, mainCheckout } from './serve-demo.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const flag = (name) => args.includes(`--${name}`);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const fail = (msg) => { console.error(`[vendor-sweep] ${msg}`); process.exit(1); };

const OUT = resolve(ROOT, opt('out', SW_VENDOR_REL));

if (flag('verify')) {
  const metaFile = join(OUT, 'VENDOR.json');
  if (!existsSync(metaFile)) fail(`no VENDOR.json in ${OUT}`);
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
  let bad = 0;
  for (const f of meta.files) {
    const file = join(OUT, ...f.path.split('/'));
    if (!existsSync(file)) { console.error(`missing   ${f.path}`); bad++; continue; }
    const buf = readFileSync(file);
    if (buf.length !== f.bytes || sha256(buf) !== f.sha256) { console.error(`modified  ${f.path}`); bad++; }
  }
  console.log(`[vendor-sweep] ${meta.files.length} files checked against commit ${meta.source.commit.slice(0, 8)}: ${bad ? `${bad} differ` : 'all byte-identical'}`);
  process.exit(bad ? 1 : 0);
}

const repoArg = opt('repo', process.env.ORBIT_DEMO_SWEEP_ROOT) || join(dirname(mainCheckout(ROOT)), 'Sweep');
const REPO = resolve(repoArg);
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const gitText = (...a) => git(...a).toString('utf8').trim();

if (!existsSync(join(REPO, '.git'))) fail(`${REPO} is not a git repository (pass --repo <Sweep checkout>)`);
let sha;
try { sha = gitText('rev-parse', '--verify', `${opt('commit', 'HEAD')}^{commit}`); } catch (e) { fail(`commit ${opt('commit', 'HEAD')} not found in ${REPO}`); }

const listed = git('ls-tree', '-r', '--name-only', '-z', sha).toString('utf8').split('\0').filter(Boolean);
const blob = (p) => git('cat-file', 'blob', `${sha}:${p}`); // raw bytes: no EOL conversion, no smudge filters
const picked = selectSweepSources(listed, (p) => blob(p).toString('utf8'));
if (!picked.includes('viewer/index.html') || !picked.includes('viewer/sweep-v2/real-data.js')) fail(`commit ${sha.slice(0, 8)} has no viewer/index.html + viewer/sweep-v2/real-data.js`);
const paths = [...picked].sort();

let pkg = {};
try { pkg = JSON.parse(blob('package.json').toString('utf8')); } catch { /* no package.json at that commit */ }
const subject = gitText('show', '-s', '--format=%s', sha);
const commitDate = gitText('show', '-s', '--format=%cI', sha);

const files = paths.map((p) => { const b = blob(p); return { path: p, bytes: b.length, sha256: sha256(b), data: b }; });
const total = files.reduce((n, f) => n + f.bytes, 0);
console.log(`[vendor-sweep] ${pkg.name || 'sweep'} @ ${sha.slice(0, 8)} (${commitDate}) "${subject}"`);
console.log(`[vendor-sweep] ${files.length} files, ${(total / 1048576).toFixed(2)} MB -> ${OUT}`);
if (flag('dry-run')) { for (const f of files) console.log(`  ${String(f.bytes).padStart(9)}  ${f.path}`); process.exit(0); }

const out = resolve(OUT);
if (out === ROOT || !out.startsWith(ROOT + sep)) fail(`refusing to replace ${out}: --out must be a directory inside this repository`);
rmSync(out, { recursive: true, force: true });
for (const f of files) {
  const dest = join(out, ...f.path.split('/'));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, f.data);
}
const meta = {
  source: { name: pkg.name || null, commit: sha, commitDate, subject },
  license: pkg.license || null,
  licenseNote: 'Sweep is the operator\'s own project (package.json license "UNLICENSED": no public licence is granted). Its viewer is vendored here with the operator\'s approval, to run in the Orbit demo.',
  thirdParty: 'viewer/sweep-v2/fonts.css states the provenance of the fonts: Nunito Sans, Fredoka, Caveat and Geist Mono from @fontsource-variable/* (SIL Open Font License 1.1) and Material Symbols Rounded from the material-symbols package (Apache-2.0).',
  vendoredAt: new Date().toISOString(),
  vendoredBy: 'scripts/vendor-sweep.mjs',
  note: 'Byte-identical to the committed files at source.commit (not a working tree). scripts/serve-demo.mjs and scripts/build-demo.mjs serve them under /sweep-app/ (viewer/ is the mount root); index.html is rendered for that mount (see demo/README.md).',
  totalBytes: total,
  files: files.map(({ path, bytes, sha256: h }) => ({ path, bytes, sha256: h })),
};
writeFileSync(join(out, 'VENDOR.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(`[vendor-sweep] wrote ${files.length + 1} files; check later with: node scripts/vendor-sweep.mjs --verify`);
