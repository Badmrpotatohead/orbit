// Linux helper release asset + guided install.
// Covers: version matching and refusal by name, the both-or-neither release
// selector, the generated root script (content, checksum, staging, expiry,
// exact failure naming), and the agent CLI auth-status parsers.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  buildHelperReleaseManifest,
  helperAssetNames,
  helperAssetUrls,
  parseHelperAssetName,
  selectLinuxHelperReleaseAssets,
  sha256Hex,
  verifyHelperReleaseAsset,
} from '../src/linux-helper-release-asset.js';
import {
  HELPER_INSTALL_STEPS,
  buildHelperInstallCommand,
  buildHelperInstallScript,
  parseHelperInstallOutput,
  stageHelperInstallScript,
} from '../src/wsl-helper-install-script.js';
import {
  buildPathRepairCommand,
  buildSignInLaunch,
  installAgentCli,
  parseAgentAuthStatus,
  parseCliVersion,
  parseClaudeAuthStatus,
  parseCodexAuthStatus,
  probeAgentClis,
} from '../src/wsl-agent-cli-control.js';
import {
  fetchHelperReleaseArtifact,
  resolveHelperArtifact,
} from '../src/linux-helper-artifact-stage.js';
import {
  ELECTRON_ABI,
  ELECTRON_VERSION,
  RUNTIME_PACKAGES_BY_DISTRO,
} from '../scripts/wsl-node/package-contract.mjs';

const VERSION = '2.163.29';
const artifactStageSource = readFileSync(new URL('../src/linux-helper-artifact-stage.js', import.meta.url), 'utf8');

function packageManifest(overrides = {}) {
  return {
    applicationVersion: VERSION,
    protocolRange: { min: 1, max: 1 },
    supportedDistros: ['Ubuntu 22.04', 'Ubuntu 24.04'],
    requiredRuntimePackages: ['ca-certificates'],
    runtimePackagesByDistro: RUNTIME_PACKAGES_BY_DISTRO,
    files: [{ path: 'app/package.json' }],
    ...overrides,
  };
}

function releaseManifest(overrides = {}) {
  const bytes = Buffer.from('helper-archive');
  return {
    manifest: {
      ...buildHelperReleaseManifest({
        version: VERSION,
        archiveBytes: bytes.length,
        archiveSha256: sha256Hex(bytes),
        packageManifest: packageManifest(),
      }),
      ...overrides,
    },
    bytes,
  };
}

test('helper asset names are version-locked and round-trip', () => {
  const names = helperAssetNames(`v${VERSION}`);
  assert.equal(names.archive, `orbit-linux-helper-${VERSION}-linux-x64.tar.gz`);
  assert.equal(names.manifest, `orbit-linux-helper-${VERSION}-linux-x64.manifest.json`);
  assert.deepEqual(parseHelperAssetName(names.archive), { version: VERSION, kind: 'archive' });
  assert.deepEqual(parseHelperAssetName(names.manifest), { version: VERSION, kind: 'manifest' });
  assert.equal(parseHelperAssetName('Orbit-by-Sivants-Setup-2.163.29.exe'), null);
  assert.match(helperAssetUrls(VERSION).archiveUrl, /^https:\/\/releases\.sivants\.com\/download\/v2\.163\.29\//);
  assert.throws(() => helperAssetNames('not-a-version'), /Not a usable Orbit version/);
});

test('a release manifest may not claim a version its package does not carry', () => {
  assert.throws(
    () => buildHelperReleaseManifest({
      version: '9.9.9',
      archiveBytes: 10,
      archiveSha256: sha256Hex(Buffer.from('x')),
      packageManifest: packageManifest(),
    }),
    /says 2\.163\.29 but the release says 9\.9\.9/,
  );
  assert.throws(
    () => buildHelperReleaseManifest({ version: VERSION, archiveBytes: 0, archiveSha256: sha256Hex(Buffer.from('x')), packageManifest: packageManifest() }),
    /archive size is missing/,
  );
});

test('the desktop accepts only the helper for its own version and names every refusal', () => {
  const { manifest, bytes } = releaseManifest();
  const good = verifyHelperReleaseAsset(manifest, {
    expectedVersion: VERSION,
    archiveBytes: bytes.length,
    archiveSha256: sha256Hex(bytes),
  });
  assert.equal(good.ok, true);
  assert.equal(good.verified, true);
  assert.equal(good.archiveName, helperAssetNames(VERSION).archive);

  const cases = [
    [{}, { expectedVersion: '2.164.0' }, 'helper_asset_version_mismatch', /is for Orbit 2\.163\.29, not Orbit 2\.164\.0/],
    [{ archiveName: 'something-else.tar.gz' }, { expectedVersion: VERSION }, 'helper_asset_name_mismatch', /something-else\.tar\.gz/],
    [{ architecture: 'arm64' }, { expectedVersion: VERSION }, 'helper_asset_architecture_mismatch', /arm64/],
    [{ electronVersion: '30.0.0' }, { expectedVersion: VERSION }, 'helper_asset_runtime_mismatch', /different Orbit runtime/],
    [{ electronAbi: '999' }, { expectedVersion: VERSION }, 'helper_asset_runtime_mismatch', /different Orbit runtime/],
    [{ format: 'something' }, { expectedVersion: VERSION }, 'helper_asset_format_unsupported', /does not understand/],
    [{ archiveSha256: 'nope' }, { expectedVersion: VERSION }, 'helper_asset_manifest_invalid', /no usable checksum/],
  ];
  for (const [overrides, options, code, message] of cases) {
    const verdict = verifyHelperReleaseAsset(releaseManifest(overrides).manifest, options);
    assert.equal(verdict.ok, false, code);
    assert.equal(verdict.code, code);
    assert.match(verdict.error, message);
  }
  assert.equal(verifyHelperReleaseAsset(manifest, { expectedVersion: VERSION, archiveBytes: 1 }).code, 'helper_asset_size_mismatch');
  assert.equal(verifyHelperReleaseAsset(manifest, {
    expectedVersion: VERSION, archiveBytes: bytes.length, archiveSha256: sha256Hex(Buffer.from('tampered')),
  }).code, 'helper_asset_checksum_mismatch');
  assert.equal(verifyHelperReleaseAsset(null, { expectedVersion: VERSION }).code, 'helper_asset_manifest_missing');
  assert.equal(ELECTRON_VERSION, manifest.electronVersion);
  assert.equal(String(ELECTRON_ABI), String(manifest.electronAbi));
  assert.match(artifactStageSource, /createWriteStream/);
  assert.match(artifactStageSource, /onProgress/);
  assert.doesNotMatch(artifactStageSource, /response\.arrayBuffer\(\)/);
});

function streamResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] || null },
    body,
  };
}

function responseWithJson(body, { status = 200 } = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function resetAfter(bytes, count, error) {
  let sent = false;
  let failed = false;
  return new Readable({
    read() {
      if (sent) {
        if (failed) return;
        failed = true;
        setImmediate(() => this.destroy(error));
        return;
      }
      sent = true;
      this.push(bytes.subarray(0, count));
    },
  });
}

test('release archive streams to disk, resumes with Range after a reset, and reports progress', async () => {
  const { manifest, bytes } = releaseManifest();
  const requests = [];
  let archiveAttempts = 0;
  const reset = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' }),
  });
  const progress = [];
  const result = await fetchHelperReleaseArtifact(VERSION, {
    fetchImpl: async (url, options = {}) => {
      requests.push([url, options]);
      if (url.endsWith('.manifest.json')) return responseWithJson(manifest);
      archiveAttempts += 1;
      if (archiveAttempts === 1) return streamResponse(resetAfter(bytes, 5, reset));
      assert.equal(options.headers?.Range, `bytes=5-`);
      return streamResponse(Readable.from([bytes.subarray(5)]), {
        status: 206,
        headers: { 'content-range': `bytes 5-${bytes.length - 1}/${bytes.length}` },
      });
    },
    onProgress: (event) => progress.push(event),
    sleepImpl: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(archiveAttempts, 2);
  assert.equal(requests.filter(([url]) => url.endsWith('.manifest.json')).length, 1);
  assert.ok(progress.some((event) => event.receivedBytes === 5 && event.totalBytes === bytes.length));
  assert.equal(Object.hasOwn(result, 'bytes'), false);
  result.cleanup();
  assert.equal(existsSync(result.archivePath), false);
});

test('download timeout retries and names the URL, cause, bytes, and attempts', async () => {
  const { manifest } = releaseManifest();
  let archiveAttempts = 0;
  const timeout = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('socket timed out'), { code: 'ETIMEDOUT' }),
  });
  const result = await fetchHelperReleaseArtifact(VERSION, {
    fetchImpl: async (url) => url.endsWith('.manifest.json')
      ? responseWithJson(manifest)
      : (() => { archiveAttempts += 1; throw timeout; })(),
    sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'helper_asset_unreachable');
  assert.equal(archiveAttempts, 5);
  assert.match(result.error, /https:\/\/releases\.sivants\.com\/download\/v2\.163\.29\/.*tar\.gz/);
  assert.match(result.error, /cause ETIMEDOUT: socket timed out/);
  assert.match(result.error, /0 bytes arrived after 5 attempts/);
});

test('manifest download retries three times with its underlying cause', async () => {
  let manifestAttempts = 0;
  const failure = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('proxy unavailable'), { code: 'ENETUNREACH' }),
  });
  const result = await fetchHelperReleaseArtifact(VERSION, {
    fetchImpl: async () => { manifestAttempts += 1; throw failure; },
    sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(manifestAttempts, 3);
  assert.match(result.error, /https:\/\/releases\.sivants\.com\/download\/v2\.163\.29\/.*manifest\.json/);
  assert.match(result.error, /cause ENETUNREACH: proxy unavailable/);
  assert.match(result.error, /0 bytes arrived after 3 attempts/);
});

test('a missing manifest keeps the existing user-facing refusal', async () => {
  const result = await fetchHelperReleaseArtifact(VERSION, {
    fetchImpl: async () => ({ ok: false, status: 404 }),
    sleepImpl: async () => {},
  });
  assert.equal(result.code, 'helper_asset_manifest_missing');
  assert.equal(result.error, `Orbit ${VERSION} has no published Ubuntu helper yet.`);
});

test('a picked helper file is refused on a wrong hash and staged when its hash is right', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-helper-picker-'));
  try {
    const names = helperAssetNames(VERSION);
    const { manifest, bytes } = releaseManifest();
    const manifestPath = join(directory, names.manifest);
    const archivePath = join(directory, names.archive);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const wrongBytes = Buffer.from(bytes);
    wrongBytes[0] ^= 0xff;
    writeFileSync(archivePath, wrongBytes);
    let runCalls = 0;
    const refused = await resolveHelperArtifact({
      distro: 'Ubuntu-24.04',
      version: VERSION,
      archivePath,
      manifestPath,
      run: async () => { runCalls += 1; return { status: 1, stdout: '', stderr: 'must not stage' }; },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'helper_asset_checksum_mismatch');
    assert.equal(runCalls, 0);

    writeFileSync(archivePath, bytes);
    const stagedCalls = [];
    const staged = await resolveHelperArtifact({
      distro: 'Ubuntu-24.04',
      version: VERSION,
      archivePath,
      manifestPath,
      run: async (args) => {
        stagedCalls.push(args);
        return args.includes('sha256sum')
          ? { status: 0, stdout: `${sha256Hex(bytes)}  /var/tmp/orbit-helper-artifact/${names.archive}`, stderr: '' }
          : { status: 0, stdout: `/var/tmp/orbit-helper-artifact/${names.archive}`, stderr: '' };
      },
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.source, 'file');
    assert.equal(stagedCalls.length, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the release selector publishes both helper files, or refuses', () => {
  const dist = mkdtempSync(join(tmpdir(), 'orbit-helper-dist-'));
  try {
    const names = helperAssetNames(VERSION);
    assert.deepEqual(selectLinuxHelperReleaseAssets(VERSION, dist), []);

    const bytes = Buffer.from('helper-archive-payload');
    writeFileSync(join(dist, names.archive), bytes);
    assert.throws(() => selectLinuxHelperReleaseAssets(VERSION, dist), /needs both/);

    const manifest = buildHelperReleaseManifest({
      version: VERSION,
      archiveBytes: bytes.length,
      archiveSha256: sha256Hex(bytes),
      packageManifest: packageManifest(),
    });
    writeFileSync(join(dist, names.manifest), JSON.stringify(manifest));
    assert.deepEqual(
      selectLinuxHelperReleaseAssets(VERSION, dist).map((file) => file.split(/[\\/]/).pop()),
      [names.archive, names.manifest],
    );

    writeFileSync(join(dist, names.archive), Buffer.from('a different archive entirely'));
    assert.throws(() => selectLinuxHelperReleaseAssets(VERSION, dist), /helper_asset_(?:size|checksum)_mismatch/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('the generated root step installs no compiler, is checksummed, and covers every named step', () => {
  const generated = buildHelperInstallScript({
    archivePath: '/var/tmp/orbit-helper-artifact/helper.tar.gz',
    distroVersion: '24.04',
    action: 'install',
    agentSessions: true,
  });
  assert.match(generated.sha256, /^[0-9a-f]{64}$/);
  assert.equal(generated.sha256, sha256Hex(Buffer.from(generated.script)));
  for (const step of HELPER_INSTALL_STEPS) assert.match(generated.script, new RegExp(`step ${step.id}\\b`));
  assert.match(generated.script, /systemd=true/);
  assert.match(generated.script, /ORBIT_HELPER_AGENT_SESSIONS=1/);
  for (const pkg of RUNTIME_PACKAGES_BY_DISTRO['Ubuntu 24.04']) {
    assert.ok(generated.script.includes(pkg), pkg);
  }
  assert.doesNotMatch(generated.script, /build-essential|gcc|g\+\+|make\b|node-gyp|electron-rebuild/);
  assert.doesNotMatch(generated.script, /curl|wget|apt-get install .*git\b/);
  // 22.04 gets its own package names, not the 24.04 t64 ones.
  const jammy = buildHelperInstallScript({ archivePath: '/var/tmp/a.tar.gz', distroVersion: '22.04' });
  assert.ok(jammy.script.includes('libasound2 '));
  assert.doesNotMatch(jammy.script, /libasound2t64/);
  assert.notEqual(jammy.sha256, generated.sha256);
  assert.throws(() => buildHelperInstallScript({ archivePath: '/a.tar.gz', distroVersion: '20.04' }), /supports Ubuntu 22\.04 and 24\.04/);
  assert.throws(() => buildHelperInstallScript({ archivePath: '/mnt/c/a.tar.gz', distroVersion: '24.04' }), /not a Windows drive/);
  assert.throws(() => buildHelperInstallScript({ archivePath: "/tmp/a'; rm -rf /", distroVersion: '24.04' }), /characters Orbit will not put/);
  assert.throws(() => buildHelperInstallScript({ archivePath: '/a.tar.gz', distroVersion: '24.04', action: 'reinstall' }), /install or upgrade/);
});

test('the staged root script is private, expires on its own, and its command verifies the checksum first', () => {
  const generated = buildHelperInstallScript({ archivePath: '/var/tmp/a.tar.gz', distroVersion: '24.04' });
  const now = 1_700_000_000_000;
  const staged = stageHelperInstallScript(generated.script, { ttlMs: 50, now });
  try {
    assert.ok(existsSync(staged.windowsPath));
    assert.equal(staged.expiresAt, now + 50);
    if (process.platform !== 'win32') {
      assert.equal(statSync(staged.windowsPath).mode & 0o777, 0o600);
    }
    const command = buildHelperInstallCommand('/mnt/c/Temp/orbit-helper-install.sh', generated.sha256);
    assert.equal(
      command,
      `sudo bash -c 'echo "${generated.sha256}  /mnt/c/Temp/orbit-helper-install.sh" | sha256sum -c - && bash /mnt/c/Temp/orbit-helper-install.sh'`,
    );
    assert.throws(() => buildHelperInstallCommand('/tmp/x.sh', 'short'), /checksum is malformed/);
    assert.throws(() => buildHelperInstallCommand("/tmp/x'.sh", generated.sha256), /characters Orbit will not put/);
  } finally {
    staged.cleanup();
  }
  assert.equal(existsSync(staged.windowsPath), false);
});

test('the staged root script removes itself when its window closes even if nothing calls cleanup', async () => {
  const staged = stageHelperInstallScript('#!/bin/bash\ntrue\n', { ttlMs: 20 });
  assert.ok(existsSync(staged.windowsPath));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(existsSync(staged.windowsPath), false);
});

test('install progress names the failed step and the exact command that failed', () => {
  const ok = parseHelperInstallOutput('ORBIT_STEP systemd\nORBIT_STEP packages\nORBIT_STEP unpack\nORBIT_STEP install\nORBIT_DONE\n');
  assert.equal(ok.done, true);
  assert.equal(ok.failedStep, null);
  assert.deepEqual([...ok.completedSteps], ['systemd', 'packages', 'unpack', 'install']);

  const failed = parseHelperInstallOutput([
    'ORBIT_STEP systemd',
    'ORBIT_STEP packages',
    'E: Unable to locate package libnss3',
    'ORBIT_FAILED packages apt-get install -y libnss3 libdrm2',
  ].join('\n'));
  assert.equal(failed.done, false);
  assert.equal(failed.failedStep, 'packages');
  assert.equal(failed.failedStepLabel, 'Install the supporting Ubuntu packages');
  assert.equal(failed.failedCommand, 'apt-get install -y libnss3 libdrm2');
  assert.match(failed.error, /The command that failed was: apt-get install -y libnss3 libdrm2/);
  assert.deepEqual([...failed.completedSteps], ['systemd']);

  const restart = parseHelperInstallOutput('ORBIT_STEP systemd\nORBIT_RESTART_REQUIRED\nORBIT_DONE\n');
  assert.equal(restart.restartRequired, true);
  assert.equal(restart.done, true);
});

test('agent sign-in status is read from the tools own answer and never guessed optimistically', () => {
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":true,"authMethod":"claude.ai"}'), { state: 'ready', signedIn: true });
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":false}'), { state: 'sign_in_required', signedIn: false });
  assert.deepEqual(parseClaudeAuthStatus('You are not logged in. Run /login.'), { state: 'sign_in_required', signedIn: false });
  assert.deepEqual(parseClaudeAuthStatus('Logged in as someone'), { state: 'ready', signedIn: true });
  assert.deepEqual(parseClaudeAuthStatus('bash: claude: command not found', '', 127), { state: 'not_installed', signedIn: false });
  assert.deepEqual(parseClaudeAuthStatus('surprising output'), { state: 'unknown', signedIn: false });

  assert.deepEqual(parseCodexAuthStatus('Logged in using ChatGPT'), { state: 'ready', signedIn: true });
  assert.deepEqual(parseCodexAuthStatus('Not logged in'), { state: 'sign_in_required', signedIn: false });
  assert.deepEqual(parseCodexAuthStatus('', 'bash: codex: command not found', 127), { state: 'not_installed', signedIn: false });
  assert.deepEqual(parseAgentAuthStatus('antigravity', 'anything'), { state: 'unknown', signedIn: false });

  assert.equal(parseCliVersion('2.1.263 (Claude Code)'), '2.1.263');
  assert.equal(parseCliVersion('codex-cli 0.153.4'), '0.153.4');
  assert.equal(parseCliVersion('no version here'), null);
});

test('CLI probe, install, and sign-in run as the operator with a login shell and never with sudo', async () => {
  const commands = [];
  const run = async (args) => {
    commands.push(args.join(' '));
    const command = args[args.length - 1];
    if (/command -v claude/.test(command)) return { status: 0, stdout: '2.1.263 (Claude Code)', stderr: '' };
    if (/command -v codex/.test(command)) return { status: 0, stdout: 'codex-cli 0.153.4', stderr: '' };
    if (/command -v agy/.test(command)) return { status: 0, stdout: 'ORBIT_NOT_INSTALLED', stderr: '' };
    if (/claude auth status/.test(command)) return { status: 0, stdout: '{"loggedIn":true}', stderr: '' };
    if (/codex login status/.test(command)) return { status: 0, stdout: 'Not logged in', stderr: '' };
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  const states = await probeAgentClis('Ubuntu-24.04', { run });
  assert.deepEqual(states.map((entry) => [entry.id, entry.state, entry.version]), [
    ['claude', 'ready', '2.1.263'],
    ['codex', 'sign_in_required', '0.153.4'],
    ['antigravity', 'not_installed', null],
  ]);
  assert.ok(commands.every((command) => command.includes('bash -lc')), 'login shell so ~/.profile PATH applies');
  assert.ok(commands.every((command) => !/\bsudo\b/.test(command)), 'agent tools are never installed as root');

  const failing = await installAgentCli('Ubuntu-24.04', 'codex', { run: async () => ({ status: 1, stdout: '', stderr: 'EACCES' }) });
  assert.equal(failing.ok, false);
  assert.equal(failing.code, 'agent_cli_install_failed');
  assert.equal(failing.failedCommand, 'npm install -g @openai/codex');
  assert.match(failing.error, /The command that failed was: npm install -g @openai\/codex/);

  const manual = await installAgentCli('Ubuntu-24.04', 'antigravity', { run });
  assert.equal(manual.code, 'agent_cli_manual_install');
  assert.match(manual.href, /antigravity\.google\.com/);

  assert.match(buildPathRepairCommand(), /\$HOME\/\.profile/);
  assert.match(buildPathRepairCommand(), /\.local\/bin/);

  const launch = buildSignInLaunch('Ubuntu-24.04', 'claude');
  assert.equal(launch.ok, true);
  assert.equal(launch.file, 'cmd.exe');
  assert.deepEqual([...launch.args], ['/c', 'start', '', 'wsl.exe', '-d', 'Ubuntu-24.04', '--', 'bash', '-lc', 'claude /login']);
  assert.equal(buildSignInLaunch('Ubuntu-24.04', 'antigravity').code, 'agent_cli_manual_sign_in');
  assert.throws(() => buildSignInLaunch('', 'claude'), /Choose an Ubuntu installation first/);
});

test('the packaging step reuses the one artifact builder and refuses a 24.04-only build host', () => {
  const source = readFileSyncUtf8('../scripts/wsl-node/package-release-asset.mjs');
  assert.match(source, /build-artifact\.mjs/);
  assert.match(source, /verify-package\.py/);
  assert.match(source, /build_host_glibc_floor/);
  assert.match(source, /build_distro_missing/);
  // No second package contract: the constants come from the existing one.
  assert.match(source, /from '\.\/package-contract\.mjs'/);
});

function readFileSyncUtf8(relative) {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

// Keep the artifact-staging directory constant honest about native storage.
test('the staged artifact directory is native Linux storage', async () => {
  const { HELPER_STAGE_DIR } = await import('../src/linux-helper-artifact-stage.js');
  assert.ok(HELPER_STAGE_DIR.startsWith('/'));
  assert.doesNotMatch(HELPER_STAGE_DIR, /^\/mnt\//);
  mkdirSync(join(tmpdir(), 'orbit-helper-noop'), { recursive: true });
});
