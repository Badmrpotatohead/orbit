"use strict";

/**
 * beforePack for the Linux smoke config (#8551): stages only PerfWidget's
 * pin-verified sampler, downloaded over plain HTTPS like a release build. The
 * Image Studio artifact and Windows signing scope in scripts/before-pack.cjs
 * stay release-machine only.
 */
exports.default = async function smokeBeforePack(context) {
  const { default: stagePerfwidgetSampler } = await import("./perfwidget-sampler-build.mjs");
  await stagePerfwidgetSampler(context);
};
