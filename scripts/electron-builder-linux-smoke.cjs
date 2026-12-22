"use strict";

// electron-builder config for the Linux SMOKE build (CI and local checks).
//
// Identical to package.json "build" except for the inputs only a release
// machine has: the published Image Studio artifact and the Sweep sibling
// checkout. PerfWidget's sampler is NOT skipped (#8551): the public repo needs
// no token, so beforePack fetches it over HTTPS and verifies it against the
// pins, exactly like a release build, and the build fails if it cannot. Everything Linux-specific — the sandbox launcher, native module
// packing, foreign-binary pruning, desktop metadata — is exercised unchanged.
// Never publish from this config: releases use `npm run release:linux`.
//
// Usage:
//   npx electron-builder --linux dir --x64 --config scripts/electron-builder-linux-smoke.cjs
//   ORBIT_ELECTRON_DIST=node_modules/electron/dist  (optional: reuse the installed Electron)

const path = require("node:path");
const pkg = require("../package.json");

const config = JSON.parse(JSON.stringify(pkg.build));
const releaseOnlyInputs = new Set(["resources/image-studio-pack", "resources/sweep"]);
config.extraResources = config.extraResources.filter((entry) => !releaseOnlyInputs.has(entry.from));
// package.json's beforePack also stages the Image Studio artifact; the smoke
// hook stages only PerfWidget's sampler.
config.beforePack = path.resolve(__dirname, "electron-builder-linux-smoke-before-pack.cjs");
config.publish = null;
if (process.env.ORBIT_ELECTRON_DIST) config.electronDist = path.resolve(process.env.ORBIT_ELECTRON_DIST);

module.exports = config;
