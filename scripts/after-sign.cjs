"use strict";

const batch = require("./windows-sign-batch.cjs");

/**
 * electron-builder `afterSign` hook.
 *
 * Runs immediately after `signApp` (see app-builder-lib
 * platformPackager.doSignAfterPack) and before any target — NSIS included — is
 * built. This is the first safe point at which every executable inside the
 * packed app directory has been offered to the `sign` hook, so it is where the
 * collected Windows signing batch is flushed in a single signtool invocation.
 *
 * signApp does not walk extraResources that were copied as a single file
 * (fileMatcher.copyFiles skips the signing transformer for fromStat.isFile()).
 * Those packaged copies are enqueued here, still inside the open batch
 * scope, before the flush.
 *
 * Windows only. scripts/notarize.cjs exists in the tree but has never been
 * wired to `afterSign`, and build.mac.notarize is false, so macOS builds do not
 * notarize today. Calling it from here would silently start notarizing on any
 * machine that happens to have Apple credentials in its environment - a
 * behaviour change nobody asked for, and one that would undo the Mac lane's
 * speed. If notarization is wanted, wire it deliberately.
 */
exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== "win32") return;
  await batch.enqueueExtraResourceExecutables(context);
  await batch.flushScope(context.appOutDir);
};
