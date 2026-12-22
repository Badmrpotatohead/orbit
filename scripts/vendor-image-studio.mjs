#!/usr/bin/env node
// Orbit demo mode — vendor Image Studio's front-end into this repository. Zero dependencies (node + git only).
//
// The demo's Sivants Studio workspace runs Image Studio's REAL renderer on synthetic data (demo/README.md, "Image Studio").
// Its files are vendored into demo/vendor/image-studio/ so a clean checkout of Orbit builds the demo without any other repository.
// This script refreshes that copy from a COMMIT of the Image Studio repository (never its working tree, which may hold unrelated
// uncommitted edits), byte for byte, laid out like the Image Studio repository (renderer/, shared/, apollo-cta.js, ...).
//
//   node scripts/vendor-image-studio.mjs --repo "../Image Studio" --commit 97255b09
//       --repo <dir>     an Image Studio git repository (default: ORBIT_DEMO_IMAGE_STUDIO_ROOT, else ../Image Studio beside this repo)
//       --commit <rev>   the commit to read (default HEAD of that repository; pin an explicit sha for a reproducible refresh)
//       --out <dir>      where to write (default demo/vendor/image-studio, replaced wholesale)
//       --dry-run        list what would be written, write nothing
//       --verify         do not refresh: check the vendored files against VENDOR.json (sizes and sha256)
//
// Which files: the ones the demo serves (selectImageStudioSources() in scripts/serve-demo.mjs, the same rule the dev server and the
// bundle use), plus the licence material that has to travel with them: LICENSE, NOTICE, THIRD_PARTY_NOTICES.md and licenses/fonts,
// licenses/tailwindcss (the font and CSS licences). VENDOR.json records the source repository name, commit, commit date, licence,
// every file with its size and sha256, and when it was vendored. Nothing is ever written to the Image Studio repository.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectImageStudioSources, IS_VENDOR_REL, mainCheckout } from './serve-demo.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const flag = (name) => args.includes(`--${name}`);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const fail = (msg) => { console.error(`[vendor-image-studio] ${msg}`); process.exit(1); };

const OUT = resolve(ROOT, opt('out', IS_VENDOR_REL));
const OPTIONAL_LICENSE_FILES = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'];
const LICENSE_DIRS = ['licenses/fonts/', 'licenses/tailwindcss/'];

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
  console.log(`[vendor-image-studio] ${meta.files.length} files checked against commit ${meta.source.commit.slice(0, 8)}: ${bad ? `${bad} differ` : 'all byte-identical'}`);
  process.exit(bad ? 1 : 0);
}

const repoArg = opt('repo', process.env.ORBIT_DEMO_IMAGE_STUDIO_ROOT) || join(dirname(mainCheckout(ROOT)), 'Image Studio');
const REPO = resolve(repoArg);
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const gitText = (...a) => git(...a).toString('utf8').trim();

if (!existsSync(join(REPO, '.git'))) fail(`${REPO} is not a git repository (pass --repo <Image Studio checkout>)`);
let sha;
try { sha = gitText('rev-parse', '--verify', `${opt('commit', 'HEAD')}^{commit}`); } catch (e) { fail(`commit ${opt('commit', 'HEAD')} not found in ${REPO}`); }

const listed = git('ls-tree', '-r', '--name-only', '-z', sha).toString('utf8').split('\0').filter(Boolean);
const blob = (p) => git('cat-file', 'blob', `${sha}:${p}`); // raw bytes: no EOL conversion, no smudge filters
const picked = selectImageStudioSources(listed, (p) => blob(p).toString('utf8'));
const have = new Set(listed);
const extra = [...OPTIONAL_LICENSE_FILES.filter((p) => have.has(p)), ...listed.filter((p) => LICENSE_DIRS.some((d) => p.startsWith(d)))];
const paths = [...new Set([...picked, ...extra])].sort();
if (!picked.includes('renderer/index.html') || !picked.includes('renderer/server-polyfill.js')) fail(`commit ${sha.slice(0, 8)} has no renderer/index.html + renderer/server-polyfill.js`);

let pkg = {};
try { pkg = JSON.parse(blob('package.json').toString('utf8')); } catch { /* no package.json at that commit */ }
const subject = gitText('show', '-s', '--format=%s', sha);
const commitDate = gitText('show', '-s', '--format=%cI', sha);

const files = paths.map((p) => { const b = blob(p); return { path: p, bytes: b.length, sha256: sha256(b), data: b }; });
const total = files.reduce((n, f) => n + f.bytes, 0);
const served = files.filter((f) => picked.includes(f.path));
console.log(`[vendor-image-studio] ${pkg.name || 'image-studio'} @ ${sha.slice(0, 8)} (${commitDate}) "${subject}"`);
console.log(`[vendor-image-studio] ${files.length} files, ${(total / 1048576).toFixed(2)} MB (${served.length} served, ${files.length - served.length} licence) -> ${OUT}`);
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
  vendoredAt: new Date().toISOString(),
  vendoredBy: 'scripts/vendor-image-studio.mjs',
  note: 'Byte-identical to the committed files at source.commit (not a working tree). scripts/serve-demo.mjs and scripts/build-demo.mjs serve them under /image-studio-app/; index.html is rendered for that mount (see demo/README.md).',
  totalBytes: total,
  files: files.map(({ path, bytes, sha256: h }) => ({ path, bytes, sha256: h })),
};
writeFileSync(join(out, 'VENDOR.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(`[vendor-image-studio] wrote ${files.length + 1} files; check later with: node scripts/vendor-image-studio.mjs --verify`);
