"use strict";

const batch = require("./windows-sign-batch.cjs");

/**
 * electron-builder `afterAllArtifactBuild` hook.
 *
 * Safety net for the batched Windows signing path: if a scope opened in
 * beforePack was never flushed by afterSign, files were collected and never
 * handed to signtool. Fail the build loudly rather than emit an installer with
 * unsigned binaries inside it.
 *
 * Returns no additional artifacts.
 */
exports.default = async function afterAllArtifactBuild() {
  batch.assertNoPendingSignatures();
  return [];
};
