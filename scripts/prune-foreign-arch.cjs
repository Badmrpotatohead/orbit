"use strict";

const fs = require("fs");
const path = require("path");

/**
 * electron-builder `afterPack` hook — drop binaries for CPU architectures the
 * packed app can never run.
 *
 * WHY A HOOK AND NOT `files`
 * --------------------------
 * The obvious fix is four `!` patterns in `build.win.files`. Do not do that.
 * app-builder-lib builds a SEPARATE matcher for node_modules
 * (fileMatcher.js -> getNodeModuleFileMatcher), collecting only the
 * `'!'`-prefixed patterns from `config.files` and the platform files, and then:
 *
 *     if (!matcher.isEmpty()) matcher.prependPattern("**\/*")
 *
 * This project's root `files` is a pure allowlist with no negations, so that
 * matcher is empty and node_modules uses electron-builder's restrained default.
 * Adding ANY exclusion makes it non-empty, prepends "include everything", and
 * flips node_modules to copy-everything-then-subtract. That took the Windows
 * installer from 683 MB to 1738 MB (commit b4a1c56ea, reverted in 0fbeade30).
 * Pruning the packed output sidesteps the matcher entirely.
 *
 * WHY afterPack
 * -------------
 * Order is beforePack -> copy + asar -> afterPack -> signApp -> afterSign.
 * Running here means the removed files are gone before signApp walks the tree,
 * so they cost neither a signature nor installer bytes. It also only ever
 * touches `context.appOutDir`, which is build output. Never prune in
 * `beforePack`: that would reach the source node_modules, which on this machine
 * can be a junction into a shared dependency pool.
 *
 * asar integrity is unaffected — these files live in app.asar.unpacked (node-pty
 * is fully unpacked by `asarUnpack`, and electron-builder unpacks stray .exe
 * files automatically), not inside app.asar itself.
 */

const ARCH_NAMES = { 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64", 4: "universal" };

function archName(arch) {
  try {
    const { Arch } = require("builder-util");
    if (Arch && Arch[arch]) return Arch[arch];
  } catch {}
  return ARCH_NAMES[arch] || null;
}

function removePath(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return 0;
  }
  let bytes = 0;
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) bytes += removePath(path.join(target, entry));
    fs.rmSync(target, { recursive: true, force: true });
  } else {
    bytes = stat.size;
    fs.rmSync(target, { force: true });
  }
  return bytes;
}

/**
 * Returns the absolute paths under `appOutDir` that do not belong in a build for
 * `arch`. Pure enough to test: it only reads the directory listing.
 */
function foreignArchPaths(appOutDir, arch, platform = "win32") {
  const unpacked = path.join(appOutDir, "resources", "app.asar.unpacked", "node_modules");
  const doomed = [];

  // node-pty resolves natives from prebuilds/${platform}-${arch} and nothing
  // else, so every sibling directory is unreachable at runtime.
  const prebuilds = path.join(unpacked, "node-pty", "prebuilds");
  const keepPrebuild = `${platform}-${arch}`;
  for (const entry of safeReaddir(prebuilds)) {
    if (entry !== keepPrebuild) doomed.push(path.join(prebuilds, entry));
  }

  if (platform === "linux") {
    // ConPTY and clipboardy's Windows helpers are Windows executables; a Linux
    // build loads node-pty's own build/Release/pty.node and xsel/wl-clipboard.
    const conpty = path.join(unpacked, "node-pty", "third_party", "conpty");
    if (safeReaddir(conpty).length) doomed.push(conpty);
    const clipboardyWindows = path.join(unpacked, "clipboardy", "fallbacks", "windows");
    if (safeReaddir(clipboardyWindows).length) doomed.push(clipboardyWindows);
    // sharp ships glibc and musl builds of itself and libvips side by side.
    const img = path.join(unpacked, "@img");
    for (const entry of safeReaddir(img)) {
      if (/^sharp-(libvips-)?(linuxmusl|darwin|win32|wasm)/.test(entry)) doomed.push(path.join(img, entry));
    }
    // The Agent SDK installs its native CLI per libc. Electron itself needs
    // glibc, so the musl build (~250 MB) can never run inside this package.
    const keepSdk = `claude-agent-sdk-linux-${arch}`;
    for (const scope of [
      path.join(unpacked, "@anthropic-ai"),
      path.join(unpacked, "@anthropic-ai", "claude-agent-sdk", "node_modules", "@anthropic-ai"),
    ]) {
      for (const entry of safeReaddir(scope)) {
        if (/^claude-agent-sdk-(linux|darwin|win32)-/.test(entry) && entry !== keepSdk) {
          doomed.push(path.join(scope, entry));
        }
      }
    }
    return doomed;
  }

  // third_party/conpty/<version>/win10-<arch>
  const conptyRoot = path.join(unpacked, "node-pty", "third_party", "conpty");
  const keepConpty = `win10-${arch}`;
  for (const version of safeReaddir(conptyRoot)) {
    const versionDir = path.join(conptyRoot, version);
    for (const entry of safeReaddir(versionDir)) {
      if (entry !== keepConpty) doomed.push(path.join(versionDir, entry));
    }
  }

  // clipboardy names architectures its own way and picks by process.arch.
  const clipboardy = path.join(unpacked, "clipboardy", "fallbacks", "windows");
  const keepClipboard = { x64: "clipboard_x86_64.exe", arm64: "clipboard_aarch64.exe", ia32: "clipboard_i686.exe" }[arch];
  if (keepClipboard) {
    for (const entry of safeReaddir(clipboardy)) {
      if (/^clipboard_.*\.exe$/i.test(entry) && entry !== keepClipboard) doomed.push(path.join(clipboardy, entry));
    }
  }

  return doomed;
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

exports.foreignArchPaths = foreignArchPaths;

exports.default = async function afterPack(context) {
  if (context.electronPlatformName === "win32" || context.electronPlatformName === "linux") {
    const arch = archName(context.arch);
    if (!arch) {
      console.warn(`[prune-foreign-arch] unknown arch ${context.arch}; pruning nothing.`);
    } else {
      const targets = foreignArchPaths(context.appOutDir, arch, context.electronPlatformName);
      let bytes = 0;
      for (const target of targets) bytes += removePath(target);
      const count = targets.length;
      console.log(`[prune-foreign-arch] ${arch}: removed ${count} path(s), ${(bytes / 1048576).toFixed(1)} MB`);
    }
  }

  if (context.electronPlatformName === "linux") {
    const executableName = context.packager?.executableName
      || context.packager?.platformSpecificBuildOptions?.executableName
      || context.packager?.config?.linux?.executableName;
    if (!executableName) throw new Error("[linux-launcher] could not resolve the Linux executable name");
    const { wrapper, real } = require("./linux-sandbox-launcher.cjs").installLinuxLauncher(context.appOutDir, executableName);
    console.log(`[linux-launcher] ${path.basename(wrapper)} -> ${path.basename(real)} (sandbox-aware wrapper)`);
  }

  // This runs after electron-builder has written app.asar and app.asar.unpacked,
  // so it validates emitted bytes rather than merely trusting build.files. Throwing
  // here fails local packaging and release CI before signing or artifact upload.
  const verifier = context.runtimeImportVerifier
    || require("./verify-packaged-runtime-imports.cjs").verifyPackagedRuntimeImports;
  verifier({
    appOutDir: context.appOutDir,
    sourceRoot: context.packager?.projectDir || path.resolve(__dirname, ".."),
  });
};
