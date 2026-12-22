"use strict";

const batch = require("./windows-sign-batch.cjs");

/**
 * electron-builder `win.signtoolOptions.sign` hook.
 *
 * electron-builder calls this once per artifact. Files that live inside an open
 * batch scope (opened by scripts/before-pack.cjs, flushed by
 * scripts/after-sign.cjs) are collected and signed together in a single
 * signtool invocation. Everything else — the NSIS elevate helper, the
 * uninstaller and the installer, each of which sits behind a hard ordering
 * barrier — is signed immediately, exactly as before.
 *
 * See scripts/windows-sign-batch.cjs for the ordering analysis.
 */
module.exports = async function signWindows(configuration) {
  const artifactPath = configuration && configuration.path;
  await batch.enqueueOrSign(artifactPath);
};
