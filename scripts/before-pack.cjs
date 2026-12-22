"use strict";

const batch = require("./windows-sign-batch.cjs");

/**
 * electron-builder `beforePack` hook.
 *
 * On Windows, open a signing batch scope rooted at the app output
 *     directory. Every executable electron-builder signs during `signApp`
 *     lives under this root, so the per-file `sign` hook collects them instead
 *     of spawning a signtool process — and a fresh Azure auth handshake — per
 *     file. The scope is closed and flushed by scripts/after-sign.cjs, which
 *     runs immediately after `signApp` and before any NSIS target is built.
 */
exports.default = async function beforePack(context) {
  if (context.electronPlatformName === "win32") {
    const { ensureCloudflared } = await import("./ensure-cloudflared.mjs");
    await ensureCloudflared();
    const fs = require("node:fs");
    const path = require("node:path");
    if (process.platform !== "win32" || path.basename(process.execPath).toLowerCase() !== "node.exe") {
      throw new Error("Windows compute workers must be packaged using a native Windows Node runtime.");
    }
    const runtimeDir = path.join(context.packager.projectDir, "dist", "compute-runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(runtimeDir, "node.exe"));
    const notice = await fetch("https://raw.githubusercontent.com/nodejs/node/v" + process.versions.node + "/LICENSE");
    if (!notice.ok) throw new Error("Could not stage the license for the packaged Node runtime.");
    fs.writeFileSync(path.join(runtimeDir, "LICENSE"), await notice.text());
  }
  if (context.electronPlatformName === "darwin") {
    const { Arch } = require("builder-util");
    const { stageMacComputeRuntime } = await import("./stage-mac-compute-runtime.mjs");
    await stageMacComputeRuntime(require("node:path").join(context.packager.projectDir, "dist", "compute-runtime"), Arch[context.arch]);
  }
  // extraResources reads image-studio-pack, not the downloaded source tree.
  // Recreate the verified, target-specific tree before electron-builder copies it.
  const { default: stageImageStudio } = await import("./verify-image-studio-build-input.mjs");
  await stageImageStudio(context);
  // extraResources reads perfwidget-sampler-pack: exactly this target's
  // pin-verified sampler, or the build stops here (#8548).
  const { default: stagePerfwidgetSampler } = await import("./perfwidget-sampler-build.mjs");
  await stagePerfwidgetSampler(context);
  if (context.electronPlatformName === "win32") {
    batch.openScope(context.appOutDir);
  }
};
