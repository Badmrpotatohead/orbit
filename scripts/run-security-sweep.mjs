// Run the installed Sweep harness against an explicitly supplied isolated Security
// server. The temporary registry never changes the operator's Sweep target registry.
import { spawn } from '../src/managed-child-process.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkSecurityVisualSummary } from './check-security-sweep-visual.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const options = {};
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!['--sweep-root', '--url', '--check', '--surface'].includes(key) || !value || value.startsWith('--')) {
    throw new Error('Usage: node scripts/run-security-sweep.mjs --sweep-root <installed Sweep> --url <isolated localhost URL> --check smoke|functional|a11y|visual [--surface <id,id>]');
  }
  options[key.slice(2)] = value;
}
if (!options['sweep-root'] || !options.url || !options.check) throw new Error('Supply --sweep-root, --url, and --check explicitly.');
const url = new URL(options.url);
if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || url.username || url.password) {
  throw new Error('Security Sweep requires an explicitly supplied isolated HTTP loopback server and port.');
}
if (!['smoke', 'functional', 'a11y', 'visual'].includes(options.check)) throw new Error('Unsupported check lane.');
const sweepRoot = resolve(options['sweep-root']);
const harness = join(sweepRoot, 'harness', 'check.js');
if (!existsSync(harness) || !existsSync(join(sweepRoot, 'node_modules', 'playwright'))) throw new Error('The supplied Sweep installation needs its real harness and Playwright dependencies.');
const temporaryRoot = join(root, '.orbit', 'tmp', 'security-sweep');
mkdirSync(temporaryRoot, { recursive: true });
const runDirectory = mkdtempSync(join(temporaryRoot, 'registry-'));
const registry = join(runDirectory, 'targets.json');
const target = 'orbit-security-20260912';
writeFileSync(registry, JSON.stringify({ [target]: { repoPath: root, mapPath: '.sweep/security.surfaces.cjs' } }));
const args = [harness, '--target', target, '--check', options.check,
  '--out', join(sweepRoot, 'out', target, `${options.check}-envelope.json`)];
if (options.surface) args.push('--surface', options.surface);
try {
  const child = spawn(process.execPath, args, {
    cwd: sweepRoot,
    env: { ...process.env, TMPDIR: temporaryRoot, SWEEP_TARGETS_GENERATED_FILE: registry, ORBIT_SECURITY_SWEEP_URL: url.href },
    stdio: 'inherit',
    shell: false,
  });
  const forward = signal => child.kill(signal);
  const onInterrupt = () => forward('SIGINT');
  const onTerminate = () => forward('SIGTERM');
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  const code = await new Promise((resolveCode, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolveCode(signal ? 1 : exitCode ?? 1));
  });
  process.removeListener('SIGINT', onInterrupt);
  process.removeListener('SIGTERM', onTerminate);
  let finalCode = code;
  if (options.check === 'visual' && code === 0) {
    const summaryPath = join(sweepRoot, 'out', target, 'diff', '_summary.json');
    let summary;
    try {
      summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    } catch (error) {
      finalCode = 1;
      console.error(`[security-sweep] visual gate failed: could not read ${summaryPath}: ${error.message}`);
    }
    if (summary) {
      // Load the map only after the child has run. It requires the isolated URL
      // env var, so keep that requirement local to the real Sweep invocation.
      const previousSweepUrl = process.env.ORBIT_SECURITY_SWEEP_URL;
      process.env.ORBIT_SECURITY_SWEEP_URL = url.href;
      let authoredSurfaceIds;
      let mapLoadError;
      try {
        const map = (await import(pathToFileURL(join(root, '.sweep/security.surfaces.cjs')).href)).default;
        authoredSurfaceIds = (map?.SURFACES || []).filter(surface => surface.reference !== false).map(surface => surface.id);
      } catch (error) {
        mapLoadError = error;
      } finally {
        if (previousSweepUrl === undefined) delete process.env.ORBIT_SECURITY_SWEEP_URL;
        else process.env.ORBIT_SECURITY_SWEEP_URL = previousSweepUrl;
      }
      if (mapLoadError) {
        finalCode = 1;
        console.error(`[security-sweep] visual gate failed: could not load surface map: ${mapLoadError.message}`);
      } else {
        const selectedSurfaceIds = options.surface
          ? options.surface.split(',').map(id => id.trim()).filter(Boolean)
          : null;
        const surfaceReports = {};
        for (const surface of summary.surfaces || []) {
          if (surface.status !== 'diff' || !surface.runEvidence?.record) continue;
          try {
            surfaceReports[surface.id] = JSON.parse(readFileSync(join(sweepRoot, surface.runEvidence.record), 'utf8'));
          } catch {
            // The gate reports missing detailed evidence with the surface id.
          }
        }
        const gate = checkSecurityVisualSummary(summary, authoredSurfaceIds, selectedSurfaceIds, surfaceReports);
        if (!gate.ok) {
          finalCode = 1;
          console.error('[security-sweep] visual gate failed:');
          for (const failure of gate.failures) console.error(`  - ${failure}`);
        } else {
          console.log(`[security-sweep] visual gate passed for ${authoredSurfaceIds.length} authored reference surface(s).`);
        }
      }
    }
  }
  process.exitCode = finalCode;
} finally {
  rmSync(runDirectory, { recursive: true, force: true });
}
