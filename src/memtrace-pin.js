// Single source of truth for the pinned Memtrace package version.
// Pinned deliberately (not `latest`, not a caret range) so a build is reproducible and an
// unreviewed upstream release never ships straight to testers. This is the exact nightly
// Orbit runs (memtrace JS package and @memtrace/win32-x64 agree on it; the npm lockfile of
// the live runtime resolves both from the public npmjs registry). Bump this when we qualify
// a new version — a stale pin is not harmless: the bundled copy is what
// _seedMemtraceInstallFromBundledPackage() writes, and a seeded install used to be
// terminal — machines ran the pinned version forever while everyone assumed the
// globally-installed newer one was live.
export const MEMTRACE_BUNDLE_VERSION = '1.2.9-nightly.20261001.5048949';
export const MEMTRACE_BUNDLE_PACKAGE = 'memtrace';
export const MEMTRACE_BUNDLE_REGISTRY = 'https://registry.npmjs.org/';
export const MEMTRACE_BUNDLE_SPEC = `${MEMTRACE_BUNDLE_PACKAGE}@${MEMTRACE_BUNDLE_VERSION}`;
// Native platform packages that must match the pinned version when present in the staged tree.
// npm installs only the host's optional platform package, so a Windows build
// stages win32-x64 and a Linux build stages linux-x64 (or arm64/noavx2).
export const MEMTRACE_PLATFORM_PACKAGES = [
  '@memtrace/win32-x64', '@memtrace/win32-x64-noavx2',
  '@memtrace/linux-x64', '@memtrace/linux-x64-noavx2', '@memtrace/linux-arm64',
  '@memtrace/darwin-arm64',
];

// Resolve the spec to install. ORBIT_MEMTRACE_PACKAGE_VERSION may override (a bare version, a
// dist-tag such as `latest`, or a full `memtrace@<version>`); any override is reported via
// `overridden` so the caller can log it loudly.
export function resolveMemtraceBundleSpec(env = process.env) {
  const raw = String(env.ORBIT_MEMTRACE_PACKAGE_VERSION || '').trim();
  if (!raw) return { spec: MEMTRACE_BUNDLE_SPEC, version: MEMTRACE_BUNDLE_VERSION, overridden: false };
  const version = raw.replace(/^memtrace@/, '');
  return { spec: `${MEMTRACE_BUNDLE_PACKAGE}@${version}`, version, overridden: version !== MEMTRACE_BUNDLE_VERSION };
}


/**
 * Argument list (after `npm install`) for the packaged-app background fallback install used when no
 * bundled package exists. Installs the SAME pinned spec/registry as scripts/bundle-memtrace.mjs;
 * ORBIT_MEMTRACE_PACKAGE_VERSION overrides exactly as it does for the bundle script.
 */
export function memtraceFallbackInstallArgs(installDir, env = process.env) {
  const { spec } = resolveMemtraceBundleSpec(env);
  return ['install', '--prefix', installDir, '--registry', MEMTRACE_BUNDLE_REGISTRY, '--no-audit', '--no-fund', spec];
}
