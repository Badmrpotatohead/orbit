#!/usr/bin/env node
// Verify the packaged macOS Orbit app catches install-only regressions:
// missing app.asar modules, missing sidecar resources, bad code signing, and
// main-process launch crashes. Run after electron-builder has produced dist/.

import { spawn, spawnSync } from '../src/managed-child-process.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { existsPhysicalFile } from '../src/no-asar-fs.js';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const args = new Set(process.argv.slice(2));
const strictGatekeeper = args.has('--strict-gatekeeper');
const skipLaunch = args.has('--skip-launch');
const launchMsArg = process.argv.find(arg => arg.startsWith('--launch-ms='));
const launchMs = Number(launchMsArg?.split('=')[1] || 12_000);
const releaseBuild = process.env.ORBIT_RELEASE_BUILD === '1';

const appPath = resolve(process.env.ORBIT_MAC_APP || join(ROOT, 'dist', 'mac-arm64', 'Orbit by Sivants.app'));
const resourcesPath = join(appPath, 'Contents', 'Resources');
const asarPath = join(resourcesPath, 'app.asar');
const appBinary = join(appPath, 'Contents', 'MacOS', 'Orbit by Sivants');
const dmgPath = resolve(process.env.ORBIT_MAC_DMG || join(ROOT, 'dist', `Orbit by Sivants-${pkg.version}-arm64.dmg`));

const requiredAsarFiles = [
  '/electron/main.js',
  '/package.json',
  '/node_modules/@sentry/electron/package.json',
  '/node_modules/electron-updater/package.json',
  '/node_modules/proper-lockfile/package.json',
  '/node_modules/@iarna/toml/package.json',
];

const optionalAsarFiles = [
  // Sentry can run behind the non-fatal fallback if this package is absent, but
  // print it so release owners know telemetry is degraded.
  '/node_modules/@sentry/browser-utils/package.json',
];

const forbiddenAsarPrefixes = [
  '/context/',
  '/.codex/',
  '/.memtrace/',
];

const requiredResourceFiles = [
  'image-studio/server.js',
  'memtrace/package/node_modules/memtrace/bin/memtrace.js',
  'sweep/viewer/serve.js',
  'sweep/harness/check.js',
];

const devRequiredResourceFiles = [
  'memtrace/memtrace-oem-key.json',
];

const forbiddenResourcePaths = [
  'image-studio/context',
  'image-studio/COMPLETION_LOG.md',
  'image-studio/COMPLETION_LOG.archive.md',
  'sweep/context',
  'sweep/COMPLETION_LOG.md',
  'sweep/COMPLETION_LOG.archive.md',
];

const fatalLaunchPatterns = [
  /A JavaScript error occurred in the main process/i,
  /Uncaught Exception/i,
  /Cannot find module/i,
  /ERR_MODULE_NOT_FOUND/i,
  /\[main-crash\]/i,
  /TypeError:.*not a function/i,
  /ReferenceError:/i,
  /SyntaxError:/i,
];

const allowedLaunchPatterns = [
  /Cannot find module '@sentry\/browser-utils'/i,
  /\[sentry\] disabled:/i,
  /autoUpdater error:/i,
  /app-update\.yml/i,
  /releases\.atom/i,
];

let failures = 0;
let warnings = 0;

function pass(message) {
  console.log(`PASS ${message}`);
}

function warn(message) {
  warnings += 1;
  console.warn(`WARN ${message}`);
}

function fail(message) {
  failures += 1;
  console.error(`FAIL ${message}`);
}

function existsFile(path) {
  return existsPhysicalFile(path);
}

function assertFile(path, label) {
  if (existsFile(path)) pass(label);
  else fail(`${label} missing: ${path}`);
}

function listAsar() {
  try {
    return new Set(asar.listPackage(asarPath).map(file => {
      const normalized = file.replace(/\\/g, '/');
      return normalized.startsWith('/') ? normalized : `/${normalized}`;
    }));
  } catch (err) {
    fail(`could not read app.asar: ${err.message}`);
    return new Set();
  }
}

function run(command, runArgs, { label, warnOnly = false } = {}) {
  const result = spawnSync(command, runArgs, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.status === 0) {
    pass(label);
    return { ok: true, output };
  }
  const message = `${label} failed${output ? `: ${output}` : ''}`;
  if (warnOnly) warn(message);
  else fail(message);
  return { ok: false, output };
}

function verifyStaticFiles() {
  assertFile(appBinary, 'packaged app binary exists');
  assertFile(asarPath, 'app.asar exists');
  assertFile(dmgPath, 'DMG exists');

  const files = listAsar();
  for (const file of requiredAsarFiles) {
    if (files.has(file)) pass(`asar contains ${file}`);
    else fail(`asar missing ${file}`);
  }
  for (const file of optionalAsarFiles) {
    if (files.has(file)) pass(`asar contains optional ${file}`);
    else warn(`asar missing optional ${file}`);
  }
  for (const prefix of forbiddenAsarPrefixes) {
    const found = [...files].find(file => file === prefix.slice(0, -1) || file.startsWith(prefix));
    if (found) fail(`asar contains forbidden packaged context path: ${found}`);
    else pass(`asar excludes ${prefix}`);
  }

  for (const rel of requiredResourceFiles) {
    assertFile(join(resourcesPath, rel), `resource ${rel}`);
  }
  for (const rel of devRequiredResourceFiles) {
    const path = join(resourcesPath, rel);
    if (releaseBuild) {
      if (existsFile(path)) fail(`release build contains forbidden baked Memtrace OEM key: ${rel}`);
      else pass(`release build excludes ${rel}`);
    } else {
      assertFile(path, `resource ${rel}`);
    }
  }
  for (const rel of forbiddenResourcePaths) {
    const path = join(resourcesPath, rel);
    if (existsSync(path)) fail(`forbidden resource is bundled: ${rel}`);
    else pass(`resource excludes ${rel}`);
  }
}

function verifyCodesign() {
  if (process.platform !== 'darwin') {
    warn('codesign/spctl skipped outside macOS');
    return;
  }
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=1', appPath], { label: 'codesign verify' });
  run('spctl', ['--assess', '--type', 'execute', '--verbose=2', appPath], {
    label: 'Gatekeeper assess',
    warnOnly: !strictGatekeeper,
  });
}

function lineAllowed(line) {
  return allowedLaunchPatterns.some(re => re.test(line));
}

function verifyLaunchSmoke() {
  if (skipLaunch) {
    warn('launch smoke skipped by --skip-launch');
    return;
  }
  if (!existsFile(appBinary)) {
    fail('launch smoke skipped because app binary is missing');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'orbit-mac-smoke-'));
  const logPath = join(dir, 'launch.log');
  const out = [];
  const child = spawn(appBinary, [], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ORBIT_VERIFY_MAC_BUILD: '1',
    },
  });

  const append = (chunk) => {
    const text = String(chunk || '');
    out.push(text);
    try { writeFileSync(logPath, out.join(''), 'utf8'); } catch {}
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const started = Date.now();
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  child.on('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });

  const deadline = Date.now() + Math.max(3_000, launchMs);
  const wait = () => new Promise(resolveWait => setTimeout(resolveWait, 250));
  const finish = async () => {
    while (Date.now() < deadline && !exited) await wait();
    if (!exited) {
      try { child.kill('SIGTERM'); } catch {}
      await wait();
      if (!exited) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    const text = out.join('');
    const badLines = text
      .split(/\r?\n/)
      .filter(line => fatalLaunchPatterns.some(re => re.test(line)) && !lineAllowed(line));

    if (badLines.length) {
      fail(`launch smoke found fatal output in ${logPath}:\n${badLines.slice(0, 12).join('\n')}`);
    } else if (exited && exitCode !== 0) {
      fail(`launch smoke exited with code ${exitCode ?? 'null'} signal ${exitSignal || 'null'}; log: ${logPath}`);
    } else if (exited && Date.now() - started < 3_000) {
      pass(`launch smoke exited cleanly in ${Math.round((Date.now() - started) / 1000)}s (${logPath})`);
    } else {
      pass(`launch smoke ${Math.round((Date.now() - started) / 1000)}s (${logPath})`);
    }
    rmSync(dir, { recursive: true, force: true });
  };

  return finish();
}

verifyStaticFiles();
verifyCodesign();
await verifyLaunchSmoke();

if (failures > 0) {
  console.error(`\nMac build verification failed: ${failures} failure(s), ${warnings} warning(s).`);
  process.exit(1);
}

console.log(`\nMac build verification passed with ${warnings} warning(s).`);
