// Windows code-signing batching.
//
// electron-builder calls the `win.signtoolOptions.sign` hook once per artifact.
// With Azure Trusted Signing that meant one process spawn, one auth handshake
// and one timestamp round trip per file — 22 of them in the release build
// recorded at logs/builds/orbit-f63df81f-*.log.
//
// These tests drive the real hook modules with a stubbed signtool executor and
// assert that (a) the invocation count collapses, and (b) the set of files
// handed to signtool across all invocations is exactly the set that would have
// been signed one at a time. No real signing ever happens here.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ORBIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const batch = require('../scripts/windows-sign-batch.cjs');
const signHook = require('../scripts/sign-windows.cjs');
const afterSign = require('../scripts/after-sign.cjs').default;
const afterAllArtifactBuild = require('../scripts/after-all-artifact-build.cjs').default;

const OUT_DIR = 'C:\\build\\dist';
const APP_OUT_DIR = path.join(OUT_DIR, 'win-unpacked');

// Every path electron-builder handed to the sign hook in the recorded release
// build, in the recorded order.
const PACK_STAGE_FILES = [
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64-noavx2\\bin\\memcortex-mcp.exe',
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64-noavx2\\bin\\memcortex-daemon.exe',
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64-noavx2\\bin\\memcore-server.exe',
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64-noavx2\\bin\\memtrace.exe',
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64\\bin\\memcortex-mcp.exe',
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64\\bin\\memcortex-daemon.exe',
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64\\bin\\memcore-server.exe',
  'resources\\memtrace\\package\\node_modules\\@memtrace\\win32-x64\\bin\\memtrace.exe',
  'Orbit by Sivants.exe',
  'resources\\app.asar.unpacked\\node_modules\\node-pty\\third_party\\conpty\\1.23.251008001\\win10-x64\\OpenConsole.exe',
  'resources\\app.asar.unpacked\\node_modules\\node-pty\\prebuilds\\win32-x64\\winpty-agent.exe',
  'resources\\app.asar.unpacked\\node_modules\\node-pty\\prebuilds\\win32-x64\\conpty\\OpenConsole.exe',
  'resources\\app.asar.unpacked\\node_modules\\@esbuild\\win32-x64\\esbuild.exe',
  'resources\\app.asar.unpacked\\node_modules\\clipboardy\\fallbacks\\windows\\clipboard_x86_64.exe',
].map((relative) => path.join(APP_OUT_DIR, relative));

// Signed by the NSIS target, each behind a hard ordering barrier:
//  - elevate.exe and the uninstaller are packed INTO the installer
//  - the installer's blockmap / sha512 for latest.yml is computed right after
//    it is signed
const ELEVATE = path.join(APP_OUT_DIR, 'resources', 'elevate.exe');
const UNINSTALLER = path.join(OUT_DIR, '__uninstaller-nsis-orbit.exe');
const INSTALLER = path.join(OUT_DIR, 'Orbit-by-Sivants-Setup-2.163.31.exe');

const ALL_ARTIFACTS = [...PACK_STAGE_FILES, ELEVATE, UNINSTALLER, INSTALLER];

function winContext() {
  return { electronPlatformName: 'win32', appOutDir: APP_OUT_DIR, outDir: OUT_DIR };
}

/** Stubbed signtool. Records each invocation; never touches the network. */
function installStub() {
  const invocations = [];
  batch.__setExecutor(async (files) => {
    invocations.push(files.slice());
    return { stdout: `Number of files successfully Signed: ${files.length}\nNumber of errors: 0\n` };
  });
  return invocations;
}

function withCredentials(fn) {
  const saved = {
    AZURE_TENANT_ID: process.env.AZURE_TENANT_ID,
    AZURE_CLIENT_ID: process.env.AZURE_CLIENT_ID,
    AZURE_CLIENT_SECRET: process.env.AZURE_CLIENT_SECRET,
    CI: process.env.CI,
    GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
  };
  process.env.AZURE_TENANT_ID = 'test-tenant';
  process.env.AZURE_CLIENT_ID = 'test-client';
  process.env.AZURE_CLIENT_SECRET = 'test-secret';
  return (async () => {
    try {
      return await fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      batch.__reset();
    }
  })();
}

/**
 * Replay the exact hook sequence electron-builder performs for a win32 NSIS
 * build. Returns the recorded signtool invocations.
 */
async function replayWindowsBuild() {
  const invocations = installStub();

  // beforePack -> opens the batch scope. (The real scripts/before-pack.cjs also
  // runs the Image Studio verifier; that is exercised by its own test. Here we
  // call the same API it calls, asserted separately below.)
  batch.openScope(APP_OUT_DIR);

  // signApp: every in-tree executable goes through the sign hook.
  for (const file of PACK_STAGE_FILES) {
    await signHook({ path: file });
  }

  // afterSign: flush.
  await afterSign(winContext());

  // NSIS target: each of these must be signed before the next step consumes it.
  await signHook({ path: ELEVATE });
  await signHook({ path: UNINSTALLER });
  await signHook({ path: INSTALLER });

  await afterAllArtifactBuild();

  return invocations;
}

test('the pack stage collapses to a single signtool invocation', async () => {
  await withCredentials(async () => {
    const invocations = await replayWindowsBuild();

    assert.equal(invocations.length, 4, 'expected 4 signtool invocations total');
    assert.deepEqual(
      invocations[0],
      PACK_STAGE_FILES,
      'the first invocation must carry the whole packed tree, in order'
    );
    assert.deepEqual(invocations[1], [ELEVATE]);
    assert.deepEqual(invocations[2], [UNINSTALLER]);
    assert.deepEqual(invocations[3], [INSTALLER]);
  });
});

test('batched signing covers exactly the files the per-file path would have signed', async () => {
  await withCredentials(async () => {
    const invocations = await replayWindowsBuild();
    const batched = invocations.flat();

    // The unbatched baseline: one invocation per artifact, same artifact list.
    const baseline = ALL_ARTIFACTS.slice();

    assert.equal(batched.length, baseline.length, 'no file signed twice, none dropped');
    assert.deepEqual(
      new Set(batched),
      new Set(baseline),
      'the batched file set must equal the one-at-a-time file set'
    );
    assert.equal(
      baseline.length - invocations.length,
      13,
      '17 per-file invocations collapse to 4'
    );
  });
});

test('ordering barriers are respected: uninstaller and installer sign after the tree', async () => {
  await withCredentials(async () => {
    const invocations = await replayWindowsBuild();
    const order = invocations.map((files) => files[files.length - 1]);

    assert.ok(
      order.indexOf(ELEVATE) < order.indexOf(UNINSTALLER),
      'elevate.exe is packed into the installer, so it signs before the uninstaller step'
    );
    assert.ok(
      order.indexOf(UNINSTALLER) < order.indexOf(INSTALLER),
      'the uninstaller is packed into the installer, so it must be signed first'
    );
    assert.equal(order[order.length - 1], INSTALLER, 'the installer signs last, before its blockmap');
  });
});

test('files outside an open scope are signed immediately, never deferred', async () => {
  await withCredentials(async () => {
    const invocations = installStub();
    batch.openScope(APP_OUT_DIR);

    const outside = path.join(OUT_DIR, 'something-else.exe');
    await signHook({ path: outside });

    assert.deepEqual(invocations, [[outside]], 'out-of-scope files sign right away');
  });
});

test('a scope that is never flushed fails the build instead of shipping unsigned files', async () => {
  await withCredentials(async () => {
    installStub();
    batch.openScope(APP_OUT_DIR);
    await signHook({ path: PACK_STAGE_FILES[0] });

    await assert.rejects(
      async () => afterAllArtifactBuild(),
      /never flushed/i,
      'a stranded batch must be a hard error'
    );
  });
});

test('signtool arguments are unchanged: SHA256 digest, RFC3161 timestamp, Azure dlib', () => {
  const args = batch.buildSignToolArgs(['a.exe', 'b.exe']);
  const joined = args.join(' ');

  assert.equal(args[0], 'sign');
  assert.match(joined, /\/fd SHA256/, 'file digest stays SHA256');
  assert.match(joined, /\/tr http:\/\/timestamp\.acs\.microsoft\.com/, 'timestamp is not dropped');
  assert.match(joined, /\/td SHA256/, 'timestamp digest stays SHA256');
  assert.match(joined, /Azure\.CodeSigning\.Dlib\.dll/);
  assert.match(joined, /artifact-signing-metadata\.json/);
  assert.deepEqual(args.slice(-2), ['a.exe', 'b.exe'], 'files are appended last');
});

test('a partial signtool result is treated as a failure', () => {
  assert.throws(
    () => batch.assertAllFilesSigned('Number of files successfully Signed: 2\n', ['a', 'b', 'c']),
    /signed 2 of 3/
  );
  assert.doesNotThrow(() =>
    batch.assertAllFilesSigned('Number of files successfully Signed: 3\n', ['a', 'b', 'c'])
  );
});

test('batches are chunked to fit a Windows command line, losing no files', () => {
  const files = Array.from({ length: 400 }, (_, i) => `C:\\build\\dist\\win-unpacked\\${'d'.repeat(60)}\\file-${i}.exe`);
  const chunks = batch.chunkFiles(files);

  assert.ok(chunks.length > 1, 'a 400-file list must split');
  assert.deepEqual(chunks.flat(), files, 'chunking preserves every file and its order');

  for (const chunk of chunks) {
    const commandLine = batch.buildSignToolArgs(chunk).map((a) => `"${a}"`).join(' ');
    assert.ok(commandLine.length < 32767, 'each chunk fits inside CreateProcess limits');
    assert.ok(chunk.length <= 100, 'each chunk stays diagnosable');
  }
});

test('a deferred batch retries a transient signtool failure', async () => {
  await withCredentials(async () => {
    let attempts = 0;
    batch.__setExecutor(async (files) => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient Azure failure');
      return { stdout: `Number of files successfully Signed: ${files.length}\n` };
    });

    batch.openScope(APP_OUT_DIR);
    await signHook({ path: PACK_STAGE_FILES[0] });
    await afterSign(winContext());

    assert.equal(attempts, 2, 'the batch retries like electron-builder`s own per-file retry');
    assert.deepEqual(batch.__getStats().signed, [PACK_STAGE_FILES[0]]);
  });
});

test('a persistently failing batch fails the build', async () => {
  await withCredentials(async () => {
    let attempts = 0;
    batch.__setExecutor(async () => {
      attempts += 1;
      throw new Error('Azure Artifact Signing failed');
    });

    batch.openScope(APP_OUT_DIR);
    await signHook({ path: PACK_STAGE_FILES[0] });

    await assert.rejects(async () => afterSign(winContext()), /Azure Artifact Signing failed/);
    assert.equal(attempts, 3, 'three attempts, then give up');
  });
});

test('missing Azure credentials write a per-file unsigned report without dumping secrets', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orbit-signing-report-'));
  const reportPath = path.join(dir, 'signing.json');
  const saved = {
    ORBIT_SIGNING_REPORT_PATH: process.env.ORBIT_SIGNING_REPORT_PATH,
    AZURE_TENANT_ID: process.env.AZURE_TENANT_ID,
    AZURE_CLIENT_ID: process.env.AZURE_CLIENT_ID,
    AZURE_CLIENT_SECRET: process.env.AZURE_CLIENT_SECRET,
    CI: process.env.CI,
    GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
  };
  process.env.ORBIT_SIGNING_REPORT_PATH = reportPath;
  delete process.env.AZURE_TENANT_ID;
  delete process.env.AZURE_CLIENT_ID;
  delete process.env.AZURE_CLIENT_SECRET;
  delete process.env.CI;
  delete process.env.GITHUB_ACTIONS;
  try {
    batch.__reset();
    await signHook({ path: INSTALLER });
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.files.length, 1);
    assert.equal(report.files[0].outcome, 'unsigned_credentials_unavailable');
    assert.equal(report.signer.kind, 'label');
    assert.match(String(report.signer.value), /SivantsLLCCodeSigning|Azure Trusted Signing/);
    assert.doesNotMatch(JSON.stringify(report), /BEGIN CERTIFICATE|vault:|unsigned-degraded|AZURE_CLIENT_SECRET=/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    batch.__reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('successful batched signing records signed per file with the configured signer label', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orbit-signing-report-'));
  const reportPath = path.join(dir, 'signing.json');
  await withCredentials(async () => {
    process.env.ORBIT_SIGNING_REPORT_PATH = reportPath;
    installStub();
    await signHook({ path: INSTALLER });
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.files[0].outcome, 'signed');
    assert.equal(report.signer.value, 'SivantsLLCCodeSigning');
    assert.doesNotMatch(JSON.stringify(report), /BEGIN CERTIFICATE|vault:/);
  });
  delete process.env.ORBIT_SIGNING_REPORT_PATH;
  rmSync(dir, { recursive: true, force: true });
});

test('package.json wires the batching hooks', () => {
  const pkg = JSON.parse(readFileSync(path.join(ORBIT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build.beforePack, 'scripts/before-pack.cjs');
  assert.equal(pkg.build.afterSign, 'scripts/after-sign.cjs');
  assert.equal(pkg.build.afterAllArtifactBuild, 'scripts/after-all-artifact-build.cjs');
  assert.equal(pkg.build.win.signtoolOptions.sign, './scripts/sign-windows.cjs');
  assert.deepEqual(pkg.build.win.signtoolOptions.signingHashAlgorithms, ['sha256']);
  const wake = pkg.build.win.extraResources.find((entry) => entry && entry.to === 'wake-receiver.exe');
  assert.equal(wake.from, 'dist/wake-receiver.exe', 'wake-receiver remains a single-file extraResource; the batch must pick it up rather than converting it to a directory copy');
});

test('beforePack stages Image Studio before opening the Windows signing scope', () => {
  const source = readFileSync(path.join(ORBIT_ROOT, 'scripts', 'before-pack.cjs'), 'utf8');
  assert.match(source, /openScope\(context\.appOutDir\)/);
  assert.match(source, /win32/);
  assert.match(source, /verify-image-studio-build-input/);
  assert.ok(source.indexOf('await stageImageStudio(context)') < source.indexOf('batch.openScope('));
});

test('afterSign only flushes the Windows batch and never starts notarizing', () => {
  const source = readFileSync(path.join(ORBIT_ROOT, 'scripts', 'after-sign.cjs'), 'utf8');
  assert.match(source, /enqueueExtraResourceExecutables\(context\)/);
  assert.match(source, /flushScope\(context\.appOutDir\)/);
  assert.ok(
    source.indexOf('enqueueExtraResourceExecutables') < source.indexOf('flushScope'),
    'single-file extraResources copies must join the open batch before it flushes',
  );
  assert.match(source, /electronPlatformName !== "win32"/);
  // notarize.cjs has never been wired to afterSign and build.mac.notarize is
  // false. Calling it would silently notarize on any machine holding Apple
  // credentials, which is both a behaviour change and a large slowdown.
  assert.doesNotMatch(source, /require\(["'].\/notarize\.cjs["']\)/);
  const pkg = JSON.parse(readFileSync(path.join(ORBIT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build.mac.notarize, false);
});

test('an extraResources exe is signed in the pack-stage batch and appears in the signing report', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orbit-extra-resources-sign-'));
  const appOutDir = path.join(dir, 'win-unpacked');
  const wake = path.join(appOutDir, 'resources', 'wake-receiver.exe');
  const appExe = path.join(appOutDir, 'Orbit by Sivants.exe');
  mkdirSync(path.dirname(wake), { recursive: true });
  writeFileSync(wake, 'MZ');
  writeFileSync(appExe, 'MZ');
  const reportPath = path.join(dir, 'signing.json');
  await withCredentials(async () => {
    process.env.ORBIT_SIGNING_REPORT_PATH = reportPath;
    const invocations = installStub();
    batch.openScope(appOutDir);
    // signApp offers in-tree executables; single-file extraResources copies
    // are invisible to it (copyFiles skips the transformer when from is a file).
    await signHook({ path: appExe });
    await afterSign({
      electronPlatformName: 'win32',
      appOutDir,
      packager: {
        config: { extraResources: [] },
        platformSpecificBuildOptions: {
          extraResources: [{ from: 'dist/wake-receiver.exe', to: 'wake-receiver.exe' }],
        },
      },
    });
    assert.equal(invocations.length, 1, 'extraResources exe must share the packed-tree batch');
    assert.deepEqual(invocations[0], [appExe, wake]);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const entry = report.files.find((file) => String(file.path).replace(/\\/g, '/').endsWith('/wake-receiver.exe'));
    assert.ok(entry, `signing report must name the extraResources exe; got ${JSON.stringify(report.files)}`);
    assert.equal(entry.outcome, 'signed');
  });
  delete process.env.ORBIT_SIGNING_REPORT_PATH;
  rmSync(dir, { recursive: true, force: true });
});
