import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { assertPrivateBuildRequest, decodePrivateBuildSource, privateBuildConfig } from '../src/modules/private-build-source.js';
import { createPrivateBuildAssembler, privateBuildFrames } from '../src/modules/private-build-transfer.js';
import { computeBuildSnapshotDigest, packBuildSourceSnapshot } from '../src/modules/build-source-snapshot.js';

const repoRoot = resolve(import.meta.dirname, '..');

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function source(path) {
  return readFileSync(resolve(repoRoot, path), 'utf8');
}

test('build requesters attach routing targets and shared sender identity', () => {
  const client = source('src/modules/remote-build-client.js');
  for (const type of ['build:send', 'build:sync:request', 'build:history:request', 'build:capability:request']) {
    const at = client.indexOf(`type: '${type}'`);
    assert.ok(at >= 0, `missing ${type}`);
    assert.match(client.slice(at, at + 250), /\.\.\._relaySenderIdentity\(\)/, `${type} must include sender identity`);
  }
  assert.match(client.slice(client.indexOf("type: 'build:send'"), client.indexOf("type: 'build:send'") + 400), /target: node\.nodeId/);
  assert.match(client.slice(client.indexOf("type: 'build:send'"), client.indexOf("type: 'build:send'") + 500), /buildTarget: target/);
  for (const type of ['build:sync:request', 'build:history:request', 'build:capability:request']) {
    const at = client.indexOf(`type: '${type}'`);
    assert.match(client.slice(at, at + 400), /target: node\.nodeId|target: targetNodeId/);
  }
  const relay = source('src/relay-client.js');
  const syncAt = relay.indexOf("type: 'build:sync:request'", relay.indexOf('function sendBuildSyncRequest'));
  assert.match(relay.slice(syncAt, syncAt + 250), /\.\.\._relaySenderIdentity\(\)/);
  assert.match(relay.slice(syncAt, syncAt + 300), /target: targetNodeId/);
});

function loadBuildSendResponder(overrides = {}) {
  const server = source('src/server.js');
  const sent = [];
  const logs = [];
  const streamed = [];
  const context = {
    log: value => logs.push(value),
    sendRelayMessage: message => { sent.push(message); return true; },
    _localRelayBuildNodeId: () => 'mac-node-id',
    supportsTypedCommandProtocol: () => true,
    importReleaseIntent: (_db, intent) => ({ ...intent, id: intent.id }),
    claimReleaseIntent: (_db, { id }) => ({ ok: true, leaseToken: `lease-${id}` }),
    updateReleaseIntent: () => ({ ok: true }),
    assertPrivateBuildRequest,
    decodePrivateBuildSource,
    assemblePrivateBuildMessage: createPrivateBuildAssembler(),
    privateBuildConfig,
    redactReleaseIntentText: value => String(value || ''),
    execGitInWorker: async (_root, args) => {
      if (args[0] === 'cat-file') return { code: 0, stdout: 'tag\n' };
      if (args[0] === 'rev-parse') return { code: 0, stdout: `${'a'.repeat(40)}\n` };
      return { code: 0, stdout: '' };
    },
    loadConfig: () => ({}),
    validateReleaseBuildRequest: () => ({ ok: true, project: 'orbit', projectRoot: '/orbit', target: 'mac', releaseConfig: { targets: { mac: { platform: 'mac' } } }, timeoutMs: 1_000 }),
    startReleaseBuild: options => {
      context.startCount += 1;
      context.startOptions = options;
      return { ok: true, buildId: 'build-1', logPath: '/tmp/build.log' };
    },
    getDb: () => ({}),
    getLocalNodeName: () => 'Mac',
    _streamRelayBuildLog: options => streamed.push(options),
    broadcastDeployEvent: () => {},
    listReleaseBuilds: () => [],
    getReleaseLiveBuildStatus: () => ({ running: false }),
    setReleaseVersion: () => {},
    setPackageVersion: () => {},
    _resolveMobileBuildAction: () => ({ ok: true, target: 'mac' }),
    relayBuildRequests: new Map(),
    BUILD_REQUEST_DEDUPE_TTL_MS: 60_000,
    startCount: 0,
    startOptions: null,
  };
  Object.assign(context, overrides);
  const code = [
    extractFunction(server, '_sendBuildMessage'),
    extractFunction(server, '_relayBuildReplyTarget'),
    extractFunction(server, '_handleRelayBuildSend'),
    '({ _handleRelayBuildSend });',
  ].join('\n');
  const api = vm.runInNewContext(code, context);
  return {
    ...api,
    sent,
    logs,
    streamed,
    get startCount() { return context.startCount; },
    get startOptions() { return context.startOptions; },
  };
}

test('private relay builds use verified source bytes, never fetch tags, and cannot publish', async () => {
  const entries = [{ path: 'app.js', type: 'file', content: Buffer.from('source').toString('base64') }];
  const snapshot = { schemaVersion: 1, entries, sourceCommit: 'b'.repeat(40), digest: computeBuildSnapshotDigest(entries) };
  const privateSource = { payload: packBuildSourceSnapshot(snapshot), digest: snapshot.digest, sourceCommit: snapshot.sourceCommit };
  const harness = loadBuildSendResponder({
    validateReleaseBuildRequest: () => ({ ok: true, project: 'imagestudio', projectRoot: '/studio', target: 'mac',
      releaseConfig: { publish: { provider: 'github' }, targets: { mac: { platform: 'mac', kind: 'dmg' } } } }),
    execGitInWorker: () => { throw new Error('Private builds must not fetch or publish Git refs'); },
  });
  const request = { requestId: 'private-request-8242', sourceNodeId: 'requester-node-id', project: 'imagestudio', target: 'mac', platform: 'mac',
    intendedAuthority: 'mac-node-id', commandCapabilities: ['typed-command-spec-v1', 'typed-command-result-v1'], privateSource,
    releaseIntent: { id: 'private-intent-8242', project: 'imagestudio', tag: `snapshot:${snapshot.digest}`, target: 'mac', platform: 'mac', assignedNodeId: 'mac-node-id' } };
  const frames = privateBuildFrames(request, Buffer.byteLength(JSON.stringify(request)) - 40);
  assert.ok(frames.length > 1);
  for (const frame of frames) {
    assert.equal(harness.startCount, 0, 'partial source must not start a build');
    await harness._handleRelayBuildSend(frame);
  }
  assert.equal(harness.startCount, 1);
  assert.equal(harness.sent[0].type, 'build:accepted', JSON.stringify(harness.sent));
  assert.equal(harness.startOptions.config.publish, null);
  assert.equal(harness.startOptions.sourceSnapshot.digest, snapshot.digest);
  assert.equal(harness.startOptions.snapshotBuild, true);
  assert.equal(harness.startOptions.isolatedSelfBuild, false);
  const refused = loadBuildSendResponder({
    validateReleaseBuildRequest: () => ({ ok: true, project: 'imagestudio', projectRoot: '/studio', target: 'mac',
      releaseConfig: { targets: { mac: { platform: 'mac', kind: 'dmg' } } } }),
  });
  await refused._handleRelayBuildSend({ ...request, uploadIntent: 'upload' });
  assert.equal(refused.sent[0].type, 'build:rejected');
  assert.equal(refused.startCount, 0);
});

test('build:send routes accepted and log streaming to the stable requester id', async () => {
  const harness = loadBuildSendResponder();
  await harness._handleRelayBuildSend({
    requestId: 'build-request-1', sourceNode: 'requester-label', sourceNodeId: 'requester-node-id', project: 'orbit', target: 'mac', platform: 'mac',
    releaseTag: 'v2.0.0', releaseIntent: { id: 'intent-1', project: 'orbit', tag: 'v2.0.0', target: 'mac', platform: 'mac', assignedNodeId: 'mac-node-id' },
    intendedAuthority: 'mac-node-id', commandCapabilities: ['typed-command-spec-v1', 'typed-command-result-v1'],
  });
  assert.equal(harness.sent[0].type, 'build:accepted');
  assert.equal(harness.sent[0].target, 'requester-node-id');
  assert.equal(harness.sent[0].targetNode, 'requester-node-id');
  assert.equal(harness.sent[0].releaseTag, 'v2.0.0');
  assert.equal(harness.sent[0].intentId, 'intent-1');
  assert.equal(harness.startOptions.sourceRef, 'refs/tags/v2.0.0');
  assert.equal(harness.startOptions.isolatedSelfBuild, true);
  assert.equal(harness.startOptions.snapshotBuild, false);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.streamed[0])), {
    sourceNode: 'requester-node-id', targetNodeId: 'mac-node-id', buildId: 'build-1', logPath: '/tmp/build.log', intentId: 'intent-1', intentLeaseToken: 'lease-intent-1',
  });
});

test('release-intent builds pass the current project config to startReleaseBuild', async () => {
  const projectConfig = {
    path: '/orbit',
    settings: { worktree: { workspace: '/orbit', scheme: 'Orbit' } },
    mobile: { apple_app_id: 'com.example.orbit' },
  };
  const harness = loadBuildSendResponder({
    loadConfig: () => ({ projects: { orbit: projectConfig } }),
  });
  await harness._handleRelayBuildSend({
    requestId: 'build-request-project-config',
    sourceNodeId: 'requester-node-id',
    project: 'orbit',
    target: 'mac',
    platform: 'mac',
    releaseTag: 'v2.0.0',
    releaseIntent: { id: 'intent-project-config', project: 'orbit', tag: 'v2.0.0', target: 'mac', platform: 'mac', assignedNodeId: 'mac-node-id' },
    intendedAuthority: 'mac-node-id',
    commandCapabilities: ['typed-command-spec-v1', 'typed-command-result-v1'],
  });

  assert.strictEqual(harness.startOptions.projectConfig, projectConfig);
});

test('relay-dispatched tag builds leave version stamping to the published tag', async () => {
  const scratchRoot = resolve('.orbit', 'tmp', `relay-version-6610-${process.pid}`);
  const primaryRoot = join(scratchRoot, 'primary');
  const git = args => String(execFileSync('git', ['-C', primaryRoot, ...args], { encoding: 'utf8' }) || '').trim();
  try {
    mkdirSync(primaryRoot, { recursive: true });
    const initialPackage = '{\n  "name": "relay-version-fixture",\n  "version": "1.0.0"\n}\n';
    writeFileSync(join(primaryRoot, 'package.json'), initialPackage, 'utf8');
    git(['init']);
    git(['config', 'user.email', 'orbit-test@example.invalid']);
    git(['config', 'user.name', 'Orbit Test']);
    git(['add', '--', 'package.json']);
    git(['commit', '-m', 'initial source']);
    const statusBefore = git(['status', '--porcelain']);
    let stamped = false;

    const harness = loadBuildSendResponder({
      validateReleaseBuildRequest: () => ({
        ok: true,
        project: 'fixture',
        projectRoot: primaryRoot,
        target: 'win',
        releaseConfig: { targets: { win: { platform: 'win' } }, commandRecords: { version: { migration: { state: 'active' } } } },
        timeoutMs: 1_000,
      }),
      setReleaseVersion: () => { stamped = true; },
      setPackageVersion: () => { stamped = true; },
      startReleaseBuild: options => {
        assert.equal(options.sourceRef, 'refs/tags/v2.0.0');
        return { ok: true, buildId: 'build-version', logPath: join(scratchRoot, 'build.log') };
      },
    });
    await harness._handleRelayBuildSend({
      requestId: 'build-request-version',
      sourceNodeId: 'requester-node-id',
      project: 'fixture',
      target: 'win',
      platform: 'win',
      releaseTag: 'v2.0.0',
      releaseIntent: { id: 'intent-version', project: 'fixture', tag: 'v2.0.0', target: 'win', platform: 'win', assignedNodeId: 'mac-node-id' },
      intendedAuthority: 'mac-node-id',
      commandCapabilities: ['typed-command-spec-v1', 'typed-command-result-v1'],
    });

    assert.equal(git(['status', '--porcelain']), statusBefore);
    assert.equal(readFileSync(join(primaryRoot, 'package.json'), 'utf8'), initialPackage);
    assert.equal(stamped, false);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('build responder warns and drops a request without sender identity', async () => {
  const harness = loadBuildSendResponder();
  await harness._handleRelayBuildSend({ requestId: 'build-request-2', project: 'orbit', target: 'mac' });
  assert.deepEqual(harness.sent, []);
  assert.match(harness.logs[0], /WARN: build:send ignored — missing sender identity requestId=build-request-2/);
});

test('build responder replays the accepted acknowledgement for an idempotent requestId', async () => {
  const harness = loadBuildSendResponder();
  const request = {
    requestId: 'build-request-dedupe',
    sourceNodeId: 'requester-node-id',
    project: 'orbit',
    target: 'mac',
    platform: 'mac',
    releaseTag: 'v2.0.0',
    releaseIntent: { id: 'intent-dedupe', project: 'orbit', tag: 'v2.0.0', target: 'mac', platform: 'mac', assignedNodeId: 'mac-node-id' },
    intendedAuthority: 'mac-node-id',
    commandCapabilities: ['typed-command-spec-v1', 'typed-command-result-v1'],
  };
  await harness._handleRelayBuildSend(request);
  await harness._handleRelayBuildSend(request);
  assert.equal(harness.startCount, 1);
  assert.equal(harness.sent.length, 2);
  assert.equal(harness.sent[1].buildId, 'build-1');
});

test('#8454 a tag the node cannot fetch is rejected naming the ref and the git error', async () => {
  const harness = loadBuildSendResponder({
    execGitInWorker: async () => { throw new Error("fatal: couldn't find remote ref refs/tags/v2.0.0"); },
  });
  await harness._handleRelayBuildSend({
    requestId: 'build-request-8454', sourceNodeId: 'requester-node-id', project: 'orbit', target: 'mac', platform: 'mac',
    releaseTag: 'v2.0.0', releaseIntent: { id: 'intent-8454', project: 'orbit', tag: 'v2.0.0', target: 'mac', platform: 'mac', assignedNodeId: 'mac-node-id' },
    intendedAuthority: 'mac-node-id', commandCapabilities: ['typed-command-spec-v1', 'typed-command-result-v1'],
  });
  assert.equal(harness.startCount, 0);
  assert.equal(harness.sent[0].type, 'build:rejected');
  assert.equal(harness.sent[0].errorCode, 'release_tag_fetch_failed');
  assert.match(harness.sent[0].error, /refs\/tags\/v2\.0\.0: fatal: couldn't find remote ref refs\/tags\/v2\.0\.0/);
});
