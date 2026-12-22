// Platform-aware prune for the staged Image Studio production dependency tree.
//
// `consume-image-studio-artifact.mjs` runs `npm install --omit=dev`, which resolves
// optional per-platform packages (@img/sharp-*, sharp's vendor/) for the HOST. It does
// nothing about packages that vendor every platform's binaries inside a single tarball:
// onnxruntime-node ships darwin+linux+win32 x arm64+x64 (137 MB, 24 MB of it usable),
// and webgpu ships four dawn binaries plus a DirectX shader compiler (53 MB, 20 MB usable).
//
// This module plans that prune from the electron-builder BUILD TARGET, never from the
// host, and never by naming packages. A package allow/deny list would go stale the first
// time a dependency bump adds a new vendored blob and nobody noticed. The rules below key
// off the packaging conventions the npm ecosystem actually uses, so a new dependency that
// follows those conventions is pruned the day it lands.
//
// Every rule is guarded by a sibling-set requirement: a path is only platform-keyed if at
// least two DIFFERENT platforms (or arches) appear side by side. A lone `darwin-arm64v8/`
// under sharp's `vendor/` is the host's own binary, not a foreign one, and is left alone.
// If nothing in a sibling set matches the target, the whole set is kept and the miss is
// recorded — dropping every candidate would ship a package with no binary at all.

import {
  existsSync,
  linkSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  lstatSync,
} from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { isInsideOrEqual } from './image-studio-artifact-lib.mjs';

// Node's process.platform vocabulary, plus the aliases packages use in file names.
const PLATFORM_ALIASES = new Map([
  ['darwin', 'darwin'], ['mac', 'darwin'], ['macos', 'darwin'], ['osx', 'darwin'],
  ['win32', 'win32'], ['win', 'win32'], ['windows', 'win32'],
  ['linux', 'linux'],
  ['android', 'android'], ['freebsd', 'freebsd'], ['openbsd', 'openbsd'],
  ['sunos', 'sunos'], ['aix', 'aix'],
]);

// `universal` is deliberately absent: it matches every arch and is handled separately.
const ARCH_ALIASES = new Map([
  ['x64', 'x64'], ['x86_64', 'x64'], ['amd64', 'x64'],
  ['arm64', 'arm64'], ['aarch64', 'arm64'], ['arm64v8', 'arm64'],
  ['ia32', 'ia32'], ['x86', 'ia32'], ['i386', 'ia32'], ['i686', 'ia32'],
  ['armv7l', 'armv7l'], ['armv7', 'armv7l'], ['armhf', 'armv7l'], ['arm', 'armv7l'],
  ['ppc64', 'ppc64'], ['ppc64le', 'ppc64'], ['s390x', 's390x'], ['riscv64', 'riscv64'],
]);

const ARCH_WILDCARDS = new Set(['universal', 'fat', 'multi']);

// Rule 3 only reclassifies native artifacts. Restricting it by extension is what keeps a
// JavaScript file called `mac-layout.js` from being read as a platform binary.
const NATIVE_EXTENSIONS = new Set([
  '.node', '.dll', '.dylib', '.exe', '.lib', '.a', '.pdb', '.bin', '.so', '.wasm',
]);

// Nothing on a non-Windows target can load these. Unlike `.dylib`/`.so`, the reverse rule
// is never tempting: a Windows build made on a Mac already has unusable native deps for
// reasons a size prune cannot fix, so dropping `.dylib` there would strip the only
// binaries present without making the build any more correct. Windows-only is one-way.
const WINDOWS_ONLY_EXTENSIONS = new Set(['.dll', '.exe', '.pdb', '.lib', '.winmd']);

export const PRUNE_REPORT = '.orbit-image-studio-prune.json';

// Warn-only budget on the staged dependency tree. The 200 MB cap in the artifact lib
// bounds the PROGRAM; nothing bounded its dependencies, which is how 645 MB of them
// reached a 1.6 GB app unnoticed. Per the project's guardrail-posture rule this records
// rather than blocks: an oversized dependency tree is a review item, not imminent loss.
export const DEPENDENCY_BUDGET_MB = 550;

function extensionOf(name) {
  // `libonnxruntime.so.1.17.3` is a shared object despite the trailing version.
  const soVersioned = /\.so(?:\.\d+)+$/.exec(name);
  if (soVersioned) return '.so';
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

function tokensOf(name) {
  return name.toLowerCase().split(/[-_.]/).filter(Boolean);
}

export function platformOf(name) {
  for (const token of tokensOf(name)) {
    const platform = PLATFORM_ALIASES.get(token);
    if (platform) return platform;
  }
  return null;
}

export function archOf(name) {
  for (const token of tokensOf(name)) {
    if (ARCH_WILDCARDS.has(token)) return 'universal';
    const arch = ARCH_ALIASES.get(token);
    if (arch) return arch;
  }
  return null;
}

function archMatches(candidate, targetArch) {
  return candidate === 'universal' || targetArch === 'universal' || candidate === targetArch;
}

// electron-builder hands beforePack `electronPlatformName` (the target, not the host) and
// an Arch enum ordinal. Translating here keeps the enum out of the rule engine.
export function resolveTarget({ electronPlatformName, archName }) {
  const platform = PLATFORM_ALIASES.get(String(electronPlatformName || '').toLowerCase());
  if (!platform) {
    throw new Error(`Unknown electron platform name for Image Studio prune: ${electronPlatformName}`);
  }
  const raw = String(archName || '').toLowerCase();
  const arch = ARCH_WILDCARDS.has(raw) ? 'universal' : ARCH_ALIASES.get(raw);
  if (!arch) {
    throw new Error(`Unknown build arch for Image Studio prune: ${archName}`);
  }
  return { platform, arch };
}

function entryBytes(full) {
  const stat = lstatSync(full);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const child of readdirSync(full, { withFileTypes: true })) {
    total += entryBytes(join(full, child.name));
  }
  return total;
}

// Classify one directory's children. Returns the names to drop plus any recorded misses.
// `drop` never includes a sibling that carries no platform/arch token: a `common/` beside
// `darwin/` and `win32/` is shared payload, not a fourth platform.
function classifySiblings(children, { classify, matches, rule }) {
  const tagged = [];
  const distinct = new Set();
  for (const child of children) {
    const value = classify(child.name);
    if (!value) continue;
    tagged.push({ ...child, value });
    if (value !== 'universal') distinct.add(value);
  }
  if (distinct.size < 2) return { drop: [], miss: null };

  const kept = tagged.filter(item => matches(item.value));
  if (kept.length === 0) {
    return {
      drop: [],
      miss: `${rule}: no sibling matches the build target (${[...distinct].sort().join(', ')}); keeping all`,
    };
  }
  return { drop: tagged.filter(item => !matches(item.value)), miss: null };
}

/**
 * Walk `root`'s node_modules and decide what a build for {platform, arch} cannot use.
 * Returns absolute paths (directories are dropped whole, so the walk prunes beneath them).
 */
export function planPlatformPrune(root, { platform, arch }) {
  const nodeModules = join(root, 'node_modules');
  const drops = [];
  const misses = [];
  if (!existsSync(nodeModules)) return { drops, misses, droppedBytes: 0 };

  const dropped = new Set();
  function record(full, rule, reason) {
    if (dropped.has(full)) return;
    dropped.add(full);
    drops.push({
      full,
      rel: relative(root, full).split(sep).join('/'),
      bytes: entryBytes(full),
      rule,
      reason,
    });
  }

  function visit(dir) {
    const children = readdirSync(dir, { withFileTypes: true })
      .map(entry => ({ name: entry.name, full: join(dir, entry.name), isDir: entry.isDirectory() }));
    const dirs = children.filter(child => child.isDir);

    // R1/R2 — sibling directories named for a platform (onnxruntime bin/napi-v3/{darwin,
    // linux,win32}) or for an arch (its {arm64,x64} children one level down).
    const byPlatform = classifySiblings(dirs, {
      classify: platformOf,
      matches: value => value === platform,
      rule: 'platform-dir',
    });
    for (const item of byPlatform.drop) {
      record(item.full, 'platform-dir', `${item.value} directory on a ${platform} build`);
    }
    if (byPlatform.miss) misses.push(`${relative(root, dir).split(sep).join('/')}: ${byPlatform.miss}`);

    const byArch = classifySiblings(dirs, {
      classify: name => (platformOf(name) ? null : archOf(name)),
      matches: value => archMatches(value, arch),
      rule: 'arch-dir',
    });
    for (const item of byArch.drop) {
      record(item.full, 'arch-dir', `${item.value} directory on an ${arch} build`);
    }
    if (byArch.miss) misses.push(`${relative(root, dir).split(sep).join('/')}: ${byArch.miss}`);

    // R3 — native artifacts whose own name carries the platform (webgpu/dist's
    // darwin-universal.dawn.node beside linux-x64.dawn.node and win32-x64.dawn.node).
    const natives = children.filter(child => child.isDir || NATIVE_EXTENSIONS.has(extensionOf(child.name)));
    const byNativeName = classifySiblings(natives, {
      classify: platformOf,
      matches: value => value === platform,
      rule: 'platform-name',
    });
    for (const item of byNativeName.drop) {
      record(item.full, 'platform-name', `${item.value} binary on a ${platform} build`);
    }
    if (byNativeName.miss) misses.push(`${relative(root, dir).split(sep).join('/')}: ${byNativeName.miss}`);

    // Among the natives that DID match the platform, the arch token still decides.
    const platformMatched = natives.filter(child => platformOf(child.name) === platform);
    const byNativeArch = classifySiblings(platformMatched, {
      classify: archOf,
      matches: value => archMatches(value, arch),
      rule: 'arch-name',
    });
    for (const item of byNativeArch.drop) {
      record(item.full, 'arch-name', `${platform}/${item.value} binary on an ${arch} build`);
    }

    // R4 — Windows-only artifacts anywhere in the tree (webgpu's d3dcompiler_47.dll).
    if (platform !== 'win32') {
      for (const child of children) {
        if (child.isDir) continue;
        if (WINDOWS_ONLY_EXTENSIONS.has(extensionOf(child.name))) {
          record(child.full, 'windows-only-ext', `Windows-only ${extensionOf(child.name)} on a ${platform} build`);
        }
      }
    }

    for (const child of dirs) {
      if (dropped.has(child.full)) continue;
      visit(child.full);
    }
  }

  visit(nodeModules);
  drops.sort((a, b) => b.bytes - a.bytes);
  return { drops, misses, droppedBytes: drops.reduce((sum, drop) => sum + drop.bytes, 0) };
}

/**
 * Mirror `source` into `destination`, omitting the planned drops. Files are hardlinked so
 * a per-target staging tree costs inodes rather than another half-gigabyte on disk; a
 * cross-device or permission failure falls back to a real copy.
 */
export function stagePrunedTree(source, destination, plan) {
  // A destination beneath the source makes `mirror` walk into its own output and recurse
  // until the path length gives out. Refuse it rather than fail thousands of files deep.
  if (isInsideOrEqual(source, destination)) {
    throw new Error(
      `Image Studio prune destination is inside its source: source=${source} destination=${destination}. `
      + 'The pack tree must be a sibling of the staged tree.',
    );
  }
  const skip = new Set(plan.drops.map(drop => drop.full));
  let linked = 0;
  let copied = 0;

  function mirror(from, to) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const fromPath = join(from, entry.name);
      if (skip.has(fromPath)) continue;
      const toPath = join(to, entry.name);
      if (entry.isDirectory()) {
        mirror(fromPath, toPath);
      } else if (entry.isFile()) {
        try {
          linkSync(fromPath, toPath);
          linked += 1;
        } catch {
          copyFileSync(fromPath, toPath);
          copied += 1;
        }
      }
      // Symbolic links are already rejected by assertProgramTree; nothing else to mirror.
    }
  }

  mirror(source, destination);
  return { linked, copied };
}

export function treeBytes(root) {
  let total = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) total += treeBytes(full);
    else total += statSync(full).size;
  }
  return total;
}

export function formatMb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Group drops by the package that owns them, for a report that reads at a glance. */
export function summarizeByPackage(drops) {
  const totals = new Map();
  for (const drop of drops) {
    const segments = drop.rel.split('/');
    const index = segments.lastIndexOf('node_modules');
    const owner = segments[index + 1]?.startsWith('@')
      ? `${segments[index + 1]}/${segments[index + 2]}`
      : segments[index + 1] || basename(drop.rel);
    totals.set(owner, (totals.get(owner) || 0) + drop.bytes);
  }
  return [...totals.entries()].sort((a, b) => b[1] - a[1]);
}
