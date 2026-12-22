#!/usr/bin/env node
// Fetch and verify PerfWidget's sampler for this build's target(s) into the
// gitignored cache before electron-builder runs (#8548). The beforePack hook
// stages the verified binary from there. Fails the build when the HTTPS
// download cannot provide a verified sampler; there is no skip.
//
// Targets: ORBIT_PERFWIDGET_SAMPLER_TARGETS (e.g. "win32-x64,darwin-arm64"),
// else the npm pre-script (predist:win → win32-x64, predist:mac → darwin-arm64,
// predist:linux → linux-x64, predist:all → both), else this host.

import { ensureCachedSampler, samplerBuildTargets, samplerCacheDir } from './perfwidget-sampler-build.mjs';

try {
  const cacheDir = samplerCacheDir();
  for (const target of samplerBuildTargets()) {
    const binary = await ensureCachedSampler(target, { cacheDir });
    console.log(`[consume-perfwidget-sampler] ${target}: ${binary}`);
  }
} catch (error) {
  console.error(`[consume-perfwidget-sampler] ERROR: ${error.message}`);
  process.exitCode = 1;
}
