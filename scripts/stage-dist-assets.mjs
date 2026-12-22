// Shared dist-asset staging step run by prebuild, predist, and predist:mac.
// Runs: consume-image-studio-artifact → consume-perfwidget-sampler → bundle-sweep → bundle-memtrace → bake-memtrace-license → bake-sentry-dsn → build:css
import { execSync } from '../src/managed-child-process.js';

const steps = [
  'node scripts/consume-image-studio-artifact.mjs',
  'node scripts/consume-perfwidget-sampler.mjs',
  'node scripts/bundle-sweep.mjs',
  'node scripts/bundle-memtrace.mjs',
  'node scripts/bake-memtrace-license.mjs',
  'node scripts/bake-sentry-dsn.mjs',
  'npm run build:css',
];

for (const cmd of steps) {
  console.log(`[stage-dist-assets] ${cmd}`);
  execSync(cmd, { stdio: 'inherit' });
}
