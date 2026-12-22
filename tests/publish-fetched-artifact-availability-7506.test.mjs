// Prompt #7506 — verified local artifact availability as a publish predicate.
//
// The property under test is a separation, not a feature: `builds.node` records
// who built a release and must survive a fetch untouched, while a second,
// independent fact — "every declared artifact is on this disk and matches its
// recorded checksum" — is what actually gates publishing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ARTIFACT_FETCH_CODES,
  FETCH_COMPLETE_NAME,
  authorizeArtifactTransfer,
  describeArtifactFetchOutcome,
  describeLocalArtifactAvailability,
  fetchAndVerifyArtifacts,
  fetchedArtifactDir,
  normalizeArtifactRelativePath,
} from '../src/modules/fetched-artifact-availability.js';
import {
  ARTIFACT_SOURCE_ERRORS,
  createArtifactSourceHandler,
  resolveAuthorizedArtifact,
} from '../src/modules/remote-artifact-source.js';
import { resolvePublishLocality } from '../src/modules/publish-runner.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_NODE = 'MAC-STUDIO';
const LOCAL_NODE = 'CHRIS-PC';

const sha512Of = buffer => createHash('sha512').update(buffer).digest('hex');

/** A source machine holding one build's artifacts, plus the row that describes them. */
function makeSourceBuild(sourceDir, { id = '4242', version = '2.170.0', files = null } = {}) {
  const contents = files || {
    'dist/Orbit-Setup.exe': Buffer.from(`installer bytes for ${version}`),
    'dist/latest.yml': Buffer.from(`version: ${version}\n`),
  };
  const manifest = [];
  for (const [relativePath, buffer] of Object.entries(contents)) {
    const absolute = join(sourceDir, relativePath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, buffer);
    manifest.push({ path: absolute, relativePath, size: buffer.length, sha512: sha512Of(buffer) });
  }
  return {
    row: {
      id,
      project: 'orbit',
      version,
      target: 'win',
      platform: 'win',
      node: SOURCE_NODE,
      status: 'succeeded',
      verify_result: 'passed',
      artifact_manifest: JSON.stringify(manifest),
    },
    manifest,
    contents,
  };
}

/** An honest transfer that serves the source machine's real bytes. */
function goodTransfer(manifest, { onFetch = null } = {}) {
  return {
    describeSource: () => ({ online: true }),
    fetchArtifact({ index, entry }) {
      onFetch?.({ index, entry });
      return Readable.from([readFileSync(manifest[index].path)]);
    },
  };
}

async function withTempRoots(run) {
  const base = await mkdtemp(join(tmpdir(), 'orbit-7506-'));
  const sourceDir = join(base, 'source');
  const cacheRoot = join(base, 'fetched');
  mkdirSync(sourceDir, { recursive: true });
  try {
    return await run({ base, sourceDir, cacheRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test('a fetched remote build becomes publishable here while row.node still names the machine that built it', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const nodeBefore = row.node;
    const manifestBefore = row.artifact_manifest;

    const blocked = await resolvePublishLocality({ row, localNode: LOCAL_NODE, fetchedArtifactRoot: cacheRoot });
    assert.equal(blocked.ok, false, 'an un-fetched remote build must not be publishable here');
    assert.equal(blocked.check.pass, false);
    assert.equal(blocked.check.fetchable, true);
    assert.equal(blocked.check.fetchSourceNode, SOURCE_NODE);

    const fetched = await fetchAndVerifyArtifacts({ row, transfer: goodTransfer(manifest), root: cacheRoot });
    assert.equal(fetched.ok, true, fetched.reason || '');
    assert.equal(fetched.code, ARTIFACT_FETCH_CODES.VERIFIED);

    const allowed = await resolvePublishLocality({ row, localNode: LOCAL_NODE, fetchedArtifactRoot: cacheRoot });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.check.pass, true);
    assert.equal(allowed.origin, 'fetched_artifacts');
    assert.match(allowed.check.reason, /still belongs to MAC-STUDIO/);
    assert.equal(allowed.availability.artifacts.length, 2);

    // The whole point: provenance is not rewritten to make the gate pass.
    assert.equal(row.node, nodeBefore, 'row.node must not be mutated by fetching artifacts');
    assert.equal(row.artifact_manifest, manifestBefore, 'the build manifest must not be rewritten by fetching artifacts');
    assert.equal(allowed.buildNode, SOURCE_NODE);
  });
});

test('a build made on this machine is unaffected: it publishes without any transfer', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row } = makeSourceBuild(sourceDir);
    const local = { ...row, node: LOCAL_NODE };
    const locality = await resolvePublishLocality({ row: local, localNode: LOCAL_NODE, fetchedArtifactRoot: cacheRoot });
    assert.equal(locality.ok, true);
    assert.equal(locality.origin, 'local_build');
    assert.equal(locality.availability, null);
  });
});

test('a corrupted transfer is caught before promotion and nothing becomes publish-visible', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const corrupting = {
      describeSource: () => ({ online: true }),
      fetchArtifact({ index }) {
        const bytes = readFileSync(manifest[index].path);
        // Same length, one byte flipped: only a checksum can catch this.
        if (index === 1) {
          const tampered = Buffer.from(bytes);
          tampered[0] = tampered[0] ^ 0xff;
          return Readable.from([tampered]);
        }
        return Readable.from([bytes]);
      },
    };
    const result = await fetchAndVerifyArtifacts({ row, transfer: corrupting, root: cacheRoot });
    assert.equal(result.ok, false);
    assert.equal(result.code, ARTIFACT_FETCH_CODES.CHECKSUM_MISMATCH);
    assert.equal(
      describeArtifactFetchOutcome(result.code),
      'Couldn\u2019t verify the transferred build files. Publishing was stopped. The original build is unchanged.',
    );

    const authorization = authorizeArtifactTransfer({ row }).authorization;
    const finalDir = fetchedArtifactDir(authorization, cacheRoot);
    assert.equal(existsSync(finalDir), false, 'a failed transfer must leave no publish-visible directory');
    // Not even the file that arrived intact before the bad one.
    const projectDir = resolve(finalDir, '..');
    const leftovers = existsSync(projectDir) ? readdirSync(projectDir) : [];
    assert.deepEqual(leftovers, [], `staging leftovers were not cleaned: ${leftovers.join(', ')}`);

    const locality = await resolvePublishLocality({ row, localNode: LOCAL_NODE, fetchedArtifactRoot: cacheRoot });
    assert.equal(locality.ok, false, 'publishing must not proceed after a failed verification');
    assert.equal(row.node, SOURCE_NODE);
  });
});

test('no single artifact is publish-visible while the rest of the set is still arriving', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const authorization = authorizeArtifactTransfer({ row }).authorization;
    const finalDir = fetchedArtifactDir(authorization, cacheRoot);
    const observed = [];
    const transfer = goodTransfer(manifest, {
      onFetch: () => { observed.push(existsSync(finalDir)); },
    });
    const result = await fetchAndVerifyArtifacts({ row, transfer, root: cacheRoot });
    assert.equal(result.ok, true);
    assert.deepEqual(observed, [false, false], 'the final directory must not exist while files are arriving');
    assert.equal(existsSync(join(finalDir, FETCH_COMPLETE_NAME)), true);
  });
});

test('failure mode: the source node is offline', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row } = makeSourceBuild(sourceDir);
    const result = await fetchAndVerifyArtifacts({
      row,
      root: cacheRoot,
      transfer: {
        describeSource: () => ({ online: false, reason: 'MAC-STUDIO is offline.' }),
        fetchArtifact() { throw new Error('must not be called'); },
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, ARTIFACT_FETCH_CODES.SOURCE_OFFLINE);
    assert.match(describeArtifactFetchOutcome(result.code, { sourceLabel: SOURCE_NODE }), /not connected/);
  });
});

test('failure mode: a partial response from the source node', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const result = await fetchAndVerifyArtifacts({
      row,
      root: cacheRoot,
      transfer: {
        describeSource: () => ({ online: true }),
        fetchArtifact({ index }) {
          return index === 0 ? Readable.from([readFileSync(manifest[0].path)]) : null;
        },
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, ARTIFACT_FETCH_CODES.PARTIAL_SOURCE_RESPONSE);
  });
});

test('failure mode: the manifest exists on the source but one artifact is actually gone', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const result = await fetchAndVerifyArtifacts({
      row,
      root: cacheRoot,
      transfer: {
        describeSource: () => ({ online: true }),
        fetchArtifact({ index }) {
          if (index === 1) {
            const error = new Error('dist/latest.yml is no longer on this machine.');
            error.code = ARTIFACT_FETCH_CODES.ARTIFACT_MISSING_ON_SOURCE;
            throw error;
          }
          return Readable.from([readFileSync(manifest[index].path)]);
        },
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, ARTIFACT_FETCH_CODES.ARTIFACT_MISSING_ON_SOURCE);
    assert.match(describeArtifactFetchOutcome(result.code, { sourceLabel: SOURCE_NODE }), /one of its files is gone/);
  });
});

test('already-cached artifacts are skipped, not re-fetched and not an error', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const first = await fetchAndVerifyArtifacts({ row, transfer: goodTransfer(manifest), root: cacheRoot });
    assert.equal(first.code, ARTIFACT_FETCH_CODES.VERIFIED);

    let refetched = 0;
    const second = await fetchAndVerifyArtifacts({
      row,
      root: cacheRoot,
      transfer: goodTransfer(manifest, { onFetch: () => { refetched += 1; } }),
    });
    assert.equal(second.ok, true);
    assert.equal(second.code, ARTIFACT_FETCH_CODES.ALREADY_CACHED);
    assert.equal(refetched, 0, 'a verified local copy must not be transferred again');
    assert.match(describeArtifactFetchOutcome(second.code), /already on this machine/);
  });
});

test('a local build with the same version but a different build id is never mistaken for the remote one', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const remote = makeSourceBuild(join(sourceDir, 'remote'), { id: '4242', version: '2.170.0' });
    await fetchAndVerifyArtifacts({ row: remote.row, transfer: goodTransfer(remote.manifest), root: cacheRoot });

    // Same project, same version, different build id and different bytes.
    const other = makeSourceBuild(join(sourceDir, 'other'), {
      id: '9999',
      version: '2.170.0',
      files: { 'dist/Orbit-Setup.exe': Buffer.from('a different build of the same version') },
    });
    const availability = await describeLocalArtifactAvailability({ row: other.row, root: cacheRoot });
    assert.equal(availability.available, false);
    assert.equal(availability.code, ARTIFACT_FETCH_CODES.NOT_FETCHED, 'a different build id must not resolve to another build\u2019s cache');

    // And when the cache directory for an id holds a different build's manifest,
    // that is reported as an identity mismatch rather than silently accepted.
    const impostor = { ...other.row, id: '4242' };
    const mismatch = await describeLocalArtifactAvailability({ row: impostor, root: cacheRoot });
    assert.equal(mismatch.available, false);
    assert.equal(mismatch.code, ARTIFACT_FETCH_CODES.BUILD_IDENTITY_MISMATCH);
    assert.match(describeArtifactFetchOutcome(mismatch.code), /different build of the same version/);

    const locality = await resolvePublishLocality({ row: impostor, localNode: LOCAL_NODE, fetchedArtifactRoot: cacheRoot });
    assert.equal(locality.ok, false);
    assert.equal(locality.check.fetchable, false, 'an identity mismatch is not fixed by fetching again');
  });
});

test('transfer authority is refused without exact identity, size and checksum', async () => {
  const base = {
    id: '7', project: 'orbit', version: '2.170.0', node: SOURCE_NODE,
    artifact_manifest: JSON.stringify([{ relativePath: 'dist/a.exe', size: 4, sha512: 'a'.repeat(128) }]),
  };
  assert.equal(authorizeArtifactTransfer({ row: base }).ok, true);

  const cases = [
    ['no build id', { ...base, id: '' }],
    ['no originating node', { ...base, node: '' }],
    ['no project', { ...base, project: '' }],
    ['empty manifest', { ...base, artifact_manifest: '[]' }],
    ['no checksum', { ...base, artifact_manifest: JSON.stringify([{ relativePath: 'dist/a.exe', size: 4 }]) }],
    ['no size', { ...base, artifact_manifest: JSON.stringify([{ relativePath: 'dist/a.exe', sha512: 'a'.repeat(128) }]) }],
    ['traversal path', { ...base, artifact_manifest: JSON.stringify([{ relativePath: '../../vault.json', size: 4, sha512: 'a'.repeat(128) }]) }],
    ['absolute path', { ...base, artifact_manifest: JSON.stringify([{ relativePath: 'C:/Windows/system32/cmd.exe', size: 4, sha512: 'a'.repeat(128) }]) }],
    ['duplicate entry', {
      ...base,
      artifact_manifest: JSON.stringify([
        { relativePath: 'dist/a.exe', size: 4, sha512: 'a'.repeat(128) },
        { relativePath: 'dist/a.exe', size: 4, sha512: 'a'.repeat(128) },
      ]),
    }],
  ];
  for (const [label, row] of cases) {
    const result = authorizeArtifactTransfer({ row });
    assert.equal(result.ok, false, `${label} must not authorize a transfer`);
    assert.equal(result.code, ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, label);
  }

  for (const unsafe of ['../x', '/etc/passwd', 'C:/x', 'a/../../b', '', 'a//b', 'a/./b']) {
    assert.equal(normalizeArtifactRelativePath(unsafe), '', `${unsafe} must be refused`);
  }
  assert.equal(normalizeArtifactRelativePath('dist\\latest.yml'), 'dist/latest.yml');
});

test('the serving node resolves files from its own record and refuses anything else', async () => {
  await withTempRoots(async ({ sourceDir }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const valid = {
      buildId: '4242',
      project: 'orbit',
      intendedAuthority: SOURCE_NODE,
      index: 0,
      relativePath: 'dist/Orbit-Setup.exe',
      expectedSize: manifest[0].size,
      expectedSha512: manifest[0].sha512,
    };
    const ok = resolveAuthorizedArtifact({ msg: valid, row, localNodeId: SOURCE_NODE });
    assert.equal(ok.ok, true);
    assert.equal(ok.path, manifest[0].path, 'the served path comes from this node\u2019s own manifest');

    const refusals = [
      ['wrong authority', { ...valid, intendedAuthority: 'SOMEONE-ELSE' }, ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER],
      ['unknown build', { ...valid, buildId: '1' }, ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER],
      ['other project', { ...valid, project: 'something-else' }, ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER],
      ['wrong checksum', { ...valid, expectedSha512: 'b'.repeat(128) }, ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER],
      ['wrong size', { ...valid, expectedSize: manifest[0].size + 1 }, ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER],
      ['index out of range', { ...valid, index: 9 }, ARTIFACT_SOURCE_ERRORS.PARTIAL_SOURCE_RESPONSE],
      ['path does not match the indexed entry', { ...valid, relativePath: 'dist/latest.yml' }, ARTIFACT_SOURCE_ERRORS.PARTIAL_SOURCE_RESPONSE],
    ];
    for (const [label, msg, code] of refusals) {
      const result = resolveAuthorizedArtifact({ msg, row, localNodeId: SOURCE_NODE });
      assert.equal(result.ok, false, `${label} must be refused`);
      assert.equal(result.code, code, label);
    }

    // A request can never name a path of its own choosing: even a perfectly
    // formed message pointing somewhere else resolves to the recorded file.
    const injected = resolveAuthorizedArtifact({
      msg: { ...valid, path: join(sourceDir, 'secret.txt'), absolutePath: 'C:/Windows/system32/config/SAM' },
      row,
      localNodeId: SOURCE_NODE,
    });
    assert.equal(injected.path, manifest[0].path);
  });
});

test('the serving node reports a deleted artifact distinctly from an unauthorized one', async () => {
  await withTempRoots(async ({ sourceDir }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const gone = { ...JSON.parse(row.artifact_manifest)[0], path: join(sourceDir, 'dist', 'deleted.exe') };
    const rowWithGoneFile = { ...row, artifact_manifest: JSON.stringify([gone]) };
    const result = resolveAuthorizedArtifact({
      msg: {
        buildId: '4242', project: 'orbit', intendedAuthority: SOURCE_NODE, index: 0,
        relativePath: 'dist/Orbit-Setup.exe', expectedSize: manifest[0].size, expectedSha512: manifest[0].sha512,
      },
      row: rowWithGoneFile,
      localNodeId: SOURCE_NODE,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, ARTIFACT_SOURCE_ERRORS.ARTIFACT_MISSING_ON_SOURCE);
  });
});

test('the source handler streams a whole artifact and replies to the node that asked', async () => {
  await withTempRoots(async ({ sourceDir }) => {
    const { row, manifest, contents } = makeSourceBuild(sourceDir);
    const sent = [];
    const handler = createArtifactSourceHandler({
      localNodeId: SOURCE_NODE,
      getBuildRow: id => (String(id) === '4242' ? row : null),
      send: (replyNodeId, payload) => { sent.push({ replyNodeId, payload }); return true; },
      chunkBytes: 8,
      ackWindow: 1024,
    });
    handler.handleRequest({
      requestId: 'build-artifact-000001',
      sourceNodeId: LOCAL_NODE,
      buildId: '4242',
      project: 'orbit',
      intendedAuthority: SOURCE_NODE,
      index: 0,
      relativePath: 'dist/Orbit-Setup.exe',
      expectedSize: manifest[0].size,
      expectedSha512: manifest[0].sha512,
    });
    await new Promise(done => setTimeout(done, 100));

    assert.ok(sent.length >= 2, 'expected chunks and a completion');
    assert.ok(sent.every(entry => entry.replyNodeId === LOCAL_NODE), 'replies must go to the requesting node');
    const chunks = sent.filter(entry => entry.payload.type === 'build:artifact:chunk');
    const complete = sent.find(entry => entry.payload.type === 'build:artifact:complete');
    assert.ok(complete, 'the transfer must be terminated by a completion message');
    assert.equal(complete.payload.chunks, chunks.length);
    const reassembled = Buffer.concat(chunks.map(entry => Buffer.from(entry.payload.data, 'base64')));
    assert.deepEqual(reassembled, contents['dist/Orbit-Setup.exe']);
    assert.equal(handler.activeTransfers(), 0);
  });
});

test('the source handler answers an unauthorized request with an error and sends no bytes', async () => {
  await withTempRoots(async ({ sourceDir }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const sent = [];
    const handler = createArtifactSourceHandler({
      localNodeId: SOURCE_NODE,
      getBuildRow: () => row,
      send: (replyNodeId, payload) => { sent.push(payload); return true; },
    });
    handler.handleRequest({
      requestId: 'build-artifact-000002',
      sourceNodeId: LOCAL_NODE,
      buildId: '4242',
      intendedAuthority: 'A-DIFFERENT-NODE',
      index: 0,
      relativePath: 'dist/Orbit-Setup.exe',
      expectedSize: manifest[0].size,
      expectedSha512: manifest[0].sha512,
    });
    await new Promise(done => setTimeout(done, 50));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'build:artifact:error');
    assert.equal(sent[0].errorCode, ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER);
  });
});

test('the acting publish paths re-hash in full; the panel poll checks presence and size', async () => {
  await withTempRoots(async ({ sourceDir, cacheRoot }) => {
    const { row, manifest } = makeSourceBuild(sourceDir);
    const fetched = await fetchAndVerifyArtifacts({ row, transfer: goodTransfer(manifest), root: cacheRoot });
    assert.equal(fetched.ok, true);

    // Corrupt a promoted file in place, keeping its length. Only a checksum sees it.
    const installer = fetched.artifacts[0];
    const bytes = Buffer.from(readFileSync(installer));
    bytes[0] = bytes[0] ^ 0xff;
    writeFileSync(installer, bytes);

    const quick = await describeLocalArtifactAvailability({ row, root: cacheRoot, mode: 'quick' });
    assert.equal(quick.available, true, 'the cheap poll only claims presence and size');

    const full = await describeLocalArtifactAvailability({ row, root: cacheRoot, mode: 'full' });
    assert.equal(full.available, false);
    assert.equal(full.code, ARTIFACT_FETCH_CODES.CHECKSUM_MISMATCH);

    // Both publish paths take the full answer, so publishing is refused.
    const locality = await resolvePublishLocality({ row, localNode: LOCAL_NODE, fetchedArtifactRoot: cacheRoot, mode: 'full' });
    assert.equal(locality.ok, false);
    assert.equal(locality.check.fetchCode, ARTIFACT_FETCH_CODES.CHECKSUM_MISMATCH);
  });
});

test('no part of this feature writes build provenance', () => {
  const owned = [
    'src/modules/fetched-artifact-availability.js',
    'src/modules/remote-artifact-source.js',
  ];
  for (const relativePath of owned) {
    const source = readFileSync(join(repoRoot, relativePath), 'utf8');
    assert.ok(!/UPDATE\s+builds/i.test(source), `${relativePath} must not update the builds table`);
    assert.ok(!/\brow\.node\s*=[^=]/.test(source), `${relativePath} must not assign row.node`);
    assert.ok(!/\bnode\s*:\s*localNode/.test(source), `${relativePath} must not restamp a build's node`);
  }
  // The publish gate consults the new predicate; it no longer equates locality
  // with provenance, and it still never writes `node`.
  const runner = readFileSync(join(repoRoot, 'src/modules/publish-runner.js'), 'utf8');
  assert.equal((runner.match(/resolvePublishLocality\(/g) || []).length, 3, 'both publish paths must use the shared predicate');
  assert.ok(!/UPDATE builds SET[^"']*\bnode\b\s*=/i.test(runner), 'publish-runner must never write builds.node');
});
