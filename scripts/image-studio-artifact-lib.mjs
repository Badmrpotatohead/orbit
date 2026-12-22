import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

export const ORBIT_ROOT = resolve(SCRIPT_DIR, '..');
export const IMAGE_STUDIO_DESTINATION = join(ORBIT_ROOT, 'resources', 'image-studio');
// electron-builder packs from here, not from IMAGE_STUDIO_DESTINATION. beforePack rebuilds
// it per target so the staged tree above stays pristine and a mac build followed by a
// Windows build out of the same checkout each get their own binaries.
export const IMAGE_STUDIO_PACK_DESTINATION = join(ORBIT_ROOT, 'resources', 'image-studio-pack');
export const IMAGE_STUDIO_MANIFEST = join(ORBIT_ROOT, 'resources', 'image-studio-artifact.json');
export const IMAGE_STUDIO_PROVENANCE = '.orbit-image-studio-artifact.json';
export const MAX_STAGED_MB = 200;
export const MAX_STAGED_BYTES = MAX_STAGED_MB * 1024 * 1024;

export const EXCLUDE_NAMES = new Set([
  'node_modules', 'dist', 'logs', 'pipeline-tests',
  'temp_gdgs_2', 'output', 'exports', 'generated',
  'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md',
  'AGENTS.md', 'CLAUDE.md', 'CODEX.md', 'GEMINI.md',
  'ORCHESTRATOR.md', 'AI_README.md', 'startup.log',
]);

export const EXCLUDE_TOP_LEVEL_DIRS = new Set(['context', 'tools', 'results']);
export const EXCLUDE_PATH_SUFFIXES = [join('scripts', 'qa')];

// Per-node completion logs (COMPLETION_LOG.<node>.md, COMPLETION_LOG.<node>.archive.md)
// are the same family as the two exact names above, but the node segment is machine
// specific so it cannot be enumerated. A name-based rule that predates the per-node
// log files has now broken two subsystems: Orbit's integration worktree cleanliness
// check (#6343) and this bundler's cleanliness gate. Match the family, not instances.
export const EXCLUDE_NAME_PATTERNS = [/^COMPLETION_LOG(?:\.[^/\\]+?)?(?:\.archive)?\.md$/];

export function isExcludedName(name) {
  if (EXCLUDE_NAMES.has(name)) return true;
  return EXCLUDE_NAME_PATTERNS.some(pattern => pattern.test(name));
}

const REFERENCE_TEXT_EXTENSIONS = new Set([
  '.cjs', '.css', '.csv', '.html', '.htm', '.js', '.json', '.jsx', '.md',
  '.mjs', '.scss', '.svg', '.toml', '.ts', '.tsx', '.txt', '.webmanifest',
  '.xml', '.yaml', '.yml',
]);
const MAX_REFERENCE_TEXT_BYTES = 8 * 1024 * 1024;
const ASSET_REFERENCE_PROGRAM_DIRS = new Set(['server', 'renderer', 'stitch']);

export function canonicalPath(input) {
  const absolute = resolve(input);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

export function isInsideOrEqual(parent, candidate) {
  const rel = relative(canonicalPath(parent), canonicalPath(candidate));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function assertSafeSource(source, destination = IMAGE_STUDIO_DESTINATION) {
  if (isInsideOrEqual(destination, source)) {
    throw new Error(
      `Image Studio source resolves inside its build destination: source=${canonicalPath(source)} destination=${canonicalPath(destination)}. `
      + 'Refusing to create a circular or empty artifact.',
    );
  }
}

export function normalizedRelative(root, path) {
  return relative(root, path).split(sep).join('/');
}

export function isExcludedSourcePath(sourceRoot, sourcePath, ignoredRuntime = new Set()) {
  const name = basename(sourcePath);
  if (name.startsWith('.')) return true;
  if (isExcludedName(name)) return true;
  if (ignoredRuntime.has(sourcePath)) return true;
  for (const ignored of ignoredRuntime) {
    if (sourcePath.startsWith(`${ignored}${sep}`)) return true;
  }

  const rel = normalizedRelative(sourceRoot, sourcePath);
  const top = rel.split('/').filter(Boolean)[0] || '';
  if (EXCLUDE_TOP_LEVEL_DIRS.has(top)) return true;
  return EXCLUDE_PATH_SUFFIXES.some(suffix => {
    const normalizedSuffix = suffix.split(sep).join('/');
    return rel === normalizedSuffix || rel.endsWith(`/${normalizedSuffix}`);
  });
}

// A path is excluded if it, or ANY ancestor, is excluded — cpSync's filter gets that
// for free by pruning at the directory, but a bare path from `git status` does not.
export function isExcludedRelativePath(sourceRoot, relPath, ignoredRuntime = new Set()) {
  const segments = relPath.split('/').filter(Boolean);
  if (!segments.length) return false;
  for (let i = 0; i < segments.length; i += 1) {
    const full = join(sourceRoot, ...segments.slice(0, i + 1));
    if (isExcludedSourcePath(sourceRoot, full, ignoredRuntime)) return true;
  }
  return false;
}

// `git status --porcelain` path fields: 'XY <path>', renames as 'XY <old> -> <new>',
// and any path containing unusual characters is C-quoted. Both sides of a rename count.
export function parsePorcelainPaths(porcelain) {
  const paths = [];
  for (const line of String(porcelain || '').split('\n')) {
    if (line.length < 4) continue;
    const field = line.slice(3);
    const sides = /^(".*?[^\\]"|[^"].*?) -> (.*)$/.exec(field);
    for (const side of sides ? [sides[1], sides[2]] : [field]) {
      const trimmed = side.trim();
      if (!trimmed) continue;
      let value = trimmed;
      if (value.startsWith('"') && value.endsWith('"')) {
        try {
          value = JSON.parse(value);
        } catch {
          value = value.slice(1, -1);
        }
      }
      paths.push(value.replace(/\/+$/, ''));
    }
  }
  return paths;
}

// The cleanliness gate exists so the artifact is honestly addressed by its source
// commit. That rationale only covers paths whose content can actually reach the
// artifact — refusing over a path the bundler drops on the floor blocks the build
// for no gain. Measure cleanliness over the bundled set, not the whole tree.
export function bundleRelevantDirtyPaths(sourceRoot, porcelain, ignoredRuntime = new Set()) {
  return parsePorcelainPaths(porcelain)
    .filter(rel => !isExcludedRelativePath(sourceRoot, rel, ignoredRuntime));
}

function sourceFiles(root, ignoredRuntime, { beneathAssets }) {
  const files = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (isExcludedSourcePath(root, full, ignoredRuntime)) continue;
      const rel = normalizedRelative(root, full);
      const isAssetPath = rel === 'assets' || rel.startsWith('assets/');
      if (entry.isDirectory()) {
        if ((beneathAssets && (isAssetPath || rel === '')) || (!beneathAssets && !isAssetPath)) visit(full);
      } else if ((beneathAssets && isAssetPath) || (!beneathAssets && !isAssetPath)) {
        files.push({ full, rel, stat: lstatSync(full) });
      }
    }
  }
  const start = beneathAssets ? join(root, 'assets') : root;
  if (existsSync(start)) visit(start);
  return files;
}

function isReferenceText(path, stat) {
  const dot = basename(path).lastIndexOf('.');
  const extension = dot === -1 ? '' : basename(path).slice(dot).toLowerCase();
  return stat.isFile() && stat.size <= MAX_REFERENCE_TEXT_BYTES && REFERENCE_TEXT_EXTENSIONS.has(extension);
}

function referenceForms(assetRel) {
  const withinAssets = assetRel.replace(/^assets\//, '');
  const filename = basename(assetRel);
  const forms = new Set([
    assetRel,
    `/${assetRel}`,
    withinAssets,
    `/${withinAssets}`,
    filename,
  ]);
  for (const value of [...forms]) {
    try { forms.add(encodeURI(value)); } catch {}
  }
  return [...forms].filter(value => value.length > 2);
}

function referencingFiles(scanFiles, candidates, selected, reasons) {
  let additions = 0;
  for (const source of scanFiles) {
    if (!isReferenceText(source.full, source.stat)) continue;
    let content;
    try { content = readFileSync(source.full, 'utf8').replace(/\\\\/g, '/'); } catch { continue; }
    for (const candidate of candidates) {
      if (selected.has(candidate.rel)) continue;
      if (referenceForms(candidate.rel).some(form => content.includes(form))) {
        selected.add(candidate.rel);
        reasons.set(candidate.rel, source.rel);
        additions += 1;
      }
    }
  }
  return additions;
}

// Image Studio has accumulated large binary experiments under assets/. Rather
// than maintain a brittle panorama deny-list, retain only assets reached by
// literal references from the included program, then follow references from
// selected textual assets (CSS, manifests, modules, and similar files).
export function discoverReferencedAssets(sourceRoot, ignoredRuntime = new Set()) {
  const candidates = sourceFiles(sourceRoot, ignoredRuntime, { beneathAssets: true });
  const programFiles = sourceFiles(sourceRoot, ignoredRuntime, { beneathAssets: false }).filter(file => {
    const [top, ...rest] = file.rel.split('/');
    return rest.length === 0 || ASSET_REFERENCE_PROGRAM_DIRS.has(top);
  });
  const selected = new Set();
  const reasons = new Map();

  referencingFiles(programFiles, candidates, selected, reasons);
  let previousSize = -1;
  while (selected.size !== previousSize) {
    previousSize = selected.size;
    const selectedText = candidates.filter(candidate => selected.has(candidate.rel));
    referencingFiles(selectedText, candidates, selected, reasons);
  }

  return {
    selected,
    candidates,
    reasons,
    method: 'runtime-literal-reference-closure-v1',
    referenceRoots: ['<top-level files>', ...ASSET_REFERENCE_PROGRAM_DIRS].sort(),
  };
}

export function isSelectedAssetPath(sourceRoot, sourcePath, selectedAssets) {
  const rel = normalizedRelative(sourceRoot, sourcePath);
  if (rel !== 'assets' && !rel.startsWith('assets/')) return true;
  if (rel === 'assets') return selectedAssets.size > 0;
  if (selectedAssets.has(rel)) return true;
  return [...selectedAssets].some(selected => selected.startsWith(`${rel}/`));
}

export function dirSizeBytes(root, { excludeNodeModules = false } = {}) {
  let total = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (excludeNodeModules && entry.name === 'node_modules') continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full, { excludeNodeModules });
    else total += statSync(full).size;
  }
  return total;
}

export function listTree(root, { skipTopLevel = new Set() } = {}) {
  const entries = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const rel = normalizedRelative(root, full);
      if (!rel.includes('/') && skipTopLevel.has(rel)) continue;
      if (entry.isDirectory()) visit(full);
      else entries.push({ full, rel, stat: lstatSync(full) });
    }
  }
  visit(root);
  return entries;
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function readArtifactManifest(path = IMAGE_STUDIO_MANIFEST) {
  if (!existsSync(path)) {
    throw new Error(`Image Studio artifact manifest is missing: ${path}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Image Studio artifact manifest is invalid JSON: ${path} (${error.message})`);
  }
  const required = ['schemaVersion', 'imageStudioCommit', 'builtAt', 'stagedBytes', 'archiveBytes', 'sha256', 'assetName', 'url'];
  const missing = required.filter(key => manifest[key] === undefined || manifest[key] === null || manifest[key] === '');
  if (missing.length > 0) {
    throw new Error(`Image Studio artifact manifest is incomplete (${missing.join(', ')}): ${path}`);
  }
  if (manifest.schemaVersion !== 1 || !/^[a-f0-9]{40}$/i.test(manifest.imageStudioCommit)
      || !/^[a-f0-9]{64}$/i.test(manifest.sha256)
      || !Number.isSafeInteger(manifest.stagedBytes) || manifest.stagedBytes <= 0
      || !Number.isSafeInteger(manifest.archiveBytes) || manifest.archiveBytes <= 0) {
    throw new Error(`Image Studio artifact manifest has invalid field values: ${path}`);
  }
  if (manifest.stagedBytes > MAX_STAGED_BYTES) {
    throw new Error(
      `Image Studio artifact manifest declares ${(manifest.stagedBytes / 1024 / 1024).toFixed(1)} MB, exceeding the ${MAX_STAGED_MB} MB cap: ${path}`,
    );
  }
  const expectedAssetName = `image-studio-${manifest.imageStudioCommit}.zip`;
  if (manifest.assetName !== expectedAssetName || basename(manifest.assetName) !== manifest.assetName) {
    throw new Error(`Image Studio artifact is not commit-addressed as ${expectedAssetName}: ${path}`);
  }
  let artifactUrl;
  try { artifactUrl = new URL(manifest.url); } catch {}
  if (!artifactUrl || artifactUrl.protocol !== 'https:' || basename(artifactUrl.pathname) !== manifest.assetName) {
    throw new Error(`Image Studio artifact URL is invalid or does not name ${manifest.assetName}: ${path}`);
  }
  if (Number.isNaN(Date.parse(manifest.builtAt))) {
    throw new Error(`Image Studio artifact build timestamp is invalid: ${path}`);
  }
  return manifest;
}

export function assertProgramTree(root, { allowInstalledDependencies = false, allowDotPaths = [] } = {}) {
  const allowedDotPaths = new Set([IMAGE_STUDIO_PROVENANCE, ...allowDotPaths]);
  for (const required of ['package.json', 'server.js']) {
    const path = join(root, required);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new Error(`Image Studio artifact is partial: required file ${required} is missing from ${root}`);
    }
  }

  const skipTopLevel = allowInstalledDependencies ? new Set(['node_modules']) : new Set();
  for (const { full, rel } of listTree(root, { skipTopLevel })) {
    const segments = rel.split('/');
    if (segments.some(segment => segment.startsWith('.') && !allowedDotPaths.has(segment))) {
      throw new Error(`Image Studio artifact contains excluded dot-path: ${rel}`);
    }
    if (segments.some(segment => isExcludedName(segment)
        && !(allowInstalledDependencies && segment === 'node_modules'))) {
      throw new Error(`Image Studio artifact contains excluded path: ${rel}`);
    }
    if (EXCLUDE_TOP_LEVEL_DIRS.has(segments[0])) {
      throw new Error(`Image Studio artifact contains excluded top-level path: ${rel}`);
    }
    if (rel === 'scripts/qa' || rel.startsWith('scripts/qa/')) {
      throw new Error(`Image Studio artifact contains excluded path: ${rel}`);
    }
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`Image Studio artifact contains unsupported symbolic link: ${rel}`);
    }
  }
}
