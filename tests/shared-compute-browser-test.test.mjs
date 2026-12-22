import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import extractZip from 'extract-zip';
import * as browserTest from '../src/jobs/templates/browser-test.js';
import { findBrowserExecutable, runBrowserTestJob, zipDirectoryTree } from '../src/compute/browser-worker.js';
import { buildComputeAdvertisement, gpuSlotsFromRecord } from '../src/compute/compute-discovery.js';
import { definitionDigest, normalizeDefinition } from '../src/compute/job-definition.js';
import { createComputeRuntime } from '../src/compute/runtime.js';
import { createComputeToolCategory } from '../src/mcp-tools/compute.js';
import { unfreezeArtifactsDir } from '../src/compute/packaging.js';

test('browser.test@1 validates spec, rejects non-http URLs and duplicate screenshots', () => {
  const { specBytes, params } = browserTest.buildCanonicalSpec({
    label: 'Kaplow check',
    runs: [{
      name: 'desktop',
      url: 'https://kaplow.vercel.app/racer.html',
      viewport: { width: 1280, height: 720 },
      steps: [
        { action: 'wait', ms: 500 },
        { action: 'domAudit', name: 'layout' },
        { action: 'screenshot', name: '01_home.png' },
      ],
    }],
  });
  assert.equal(params.hasSiteBundle, false);
  assert.equal(params.runCount, 1);
  const def = normalizeDefinition({
    template: 'browser.test',
    templateVersion: 1,
    params,
    inputs: [{ name: 'spec.json', bytes: specBytes.length, sha512: params.specSha512 }],
  });
  assert.equal(def.template, 'browser.test');
  assert.match(definitionDigest(def), /^[0-9a-f]{64}$/);

  assert.throws(() => browserTest.validateSpec({
    runs: [{ name: 'bad', url: 'file:///C:/Windows/win.ini', steps: [] }],
  }), { code: 'invalid_params' });

  assert.throws(() => browserTest.validateSpec({
    runs: [
      { name: 'r1', url: 'https://example.com', steps: [{ action: 'screenshot', name: 'dup.png' }] },
      { name: 'r2', url: 'https://example.com', steps: [{ action: 'screenshot', name: 'dup.png' }] },
    ],
  }), { code: 'invalid_params' });
});

test('compute discovery advertises browser.test@1 only when enabled and never sets shareCompute for it alone', () => {
  const off = buildComputeAdvertisement(null, { available: false, browserWorker: false });
  assert.deepEqual(off.compute.templates, []);
  const on = buildComputeAdvertisement(null, { available: false, browserWorker: true, shareCompute: true });
  assert.deepEqual(on.compute.templates, ['browser.test@1']);
  assert.equal(on.compute.shareCompute, false);
  assert.deepEqual(gpuSlotsFromRecord(null, { browserWorker: true }), [null]);
});

test('runtime browserWorker toggle, own-only MCP gate, and full requester-to-node round-trip', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-browser-rt-'));
  try {
    const sent = [];
    const launcher = { status: async () => ({ available: false }), remove: async () => {} };
    let workerRt;
    let reqRt;
    const makeToken = ({ jobId, definitionDigest: d, grantRevision = null }) => JSON.stringify({ jobId, definition_digest: d, grantRevision, exp: Math.floor(Date.now() / 1000) + 600 });
    const verifyToken = async (tok, expected) => {
      const parsed = JSON.parse(tok);
      assert.equal(parsed.jobId, expected.jobId);
      assert.equal(parsed.definition_digest, expected.definitionDigest);
      return parsed;
    };

    const relay = (fromNodeId, frame) => {
      sent.push({ fromNodeId, frame });
      if (frame.type === 'job:submit') {
        const jobId = 'job-browser-1001';
        queueMicrotask(async () => {
          await reqRt.dispatch('job:accepted', { idempotencyKey: frame.idempotencyKey, jobId, definitionDigest: frame.definitionDigest });
          await workerRt.dispatch('job:submit', {
            jobId,
            sourceNodeId: fromNodeId,
            requesterNodeId: fromNodeId,
            definition: frame.definition,
            definitionDigest: frame.definitionDigest,
            token: makeToken({ jobId, definitionDigest: frame.definitionDigest }),
          });
        });
        return true;
      }
      if (frame.type === 'job:input:chunk') {
        queueMicrotask(() => workerRt.dispatch('job:input:chunk', { ...frame, sourceNodeId: fromNodeId }));
        return true;
      }
      if (frame.type === 'job:input:ack') {
        queueMicrotask(() => reqRt.dispatch('job:input:ack', { ...frame, sourceNodeId: fromNodeId }));
        return true;
      }
      if (frame.type === 'job:start:request') {
        const job = workerRt.store.get(frame.jobId, 'node');
        queueMicrotask(() => workerRt.dispatch('job:start:grant', {
          jobId: frame.jobId,
          requestId: frame.requestId,
          token: makeToken({ jobId: frame.jobId, definitionDigest: job.definition_digest }),
        }));
        return true;
      }
      if (frame.type === 'job:progress' || frame.type === 'job:complete' || frame.type === 'job:error') {
        queueMicrotask(() => reqRt.dispatch(frame.type, { ...frame, sourceNodeId: fromNodeId }));
        return true;
      }
      if (frame.type === 'job:artifact:request' || frame.type === 'job:artifact:ack' || frame.type === 'job:artifact:cancel') {
        queueMicrotask(() => workerRt.dispatch(frame.type, { ...frame, sourceNodeId: fromNodeId }));
        return true;
      }
      if (frame.type === 'job:artifact:chunk' || frame.type === 'job:artifact:complete' || frame.type === 'job:artifact:error') {
        queueMicrotask(() => reqRt.dispatch(frame.type, { ...frame, sourceNodeId: fromNodeId }));
        return true;
      }
      return true;
    };

    let ranJob = false;
    workerRt = createComputeRuntime({
      sendRelay: frame => relay('node-backup', frame),
      localNodeId: () => 'node-backup',
      roster: () => [{ nodeId: 'node-main', nodeLabel: 'Main PC' }, { nodeId: 'node-backup', nodeLabel: 'Backup PC' }],
      launcher,
      verifyToken,
      approve: async () => ({ allowed: false }),
      storePath: join(root, 'worker.db'),
      sharingPath: join(root, 'worker-sharing.json'),
      artifactsRoot: join(root, 'worker-artifacts'),
      detectBrowser: () => 'fake-browser.exe',
      probeEnabled: false,
      nodeOptions: {
        browserJobsRoot: join(root, 'browser-jobs'),
        reparseProbe: async paths => paths.map(() => false),
        runBrowserJob: async ({ jobId, jobDir, artifactsDir, params }) => {
          ranJob = true;
          assert.equal(params.hasSiteBundle, true);
          assert.equal(existsSync(join(jobDir, 'in', 'spec.json')), true);
          assert.equal(existsSync(join(jobDir, 'in', 'site.zip')), true);
          writeFileSync(join(jobDir, 'out', 'result.json'), JSON.stringify({ ok: true, runs: [{ name: 'smoke' }] }));
          const { packageOutputs } = await import('../src/compute/packaging.js');
          const packaged = await packageOutputs({
            outDir: join(jobDir, 'out'),
            artifactsDir,
            expected: browserTest.expectedOutputs(),
            reparseProbe: async paths => paths.map(() => false),
            freeze: false,
          });
          return { jobId, result: { ok: true }, ...packaged };
        },
      },
    });
    reqRt = createComputeRuntime({
      sendRelay: frame => relay('node-main', frame),
      localNodeId: () => 'node-main',
      roster: () => [{ nodeId: 'node-main', nodeLabel: 'Main PC' }, { nodeId: 'node-backup', nodeLabel: 'Backup PC' }],
      launcher,
      verifyToken,
      approve: async () => ({ allowed: false }),
      storePath: join(root, 'req.db'),
      sharingPath: join(root, 'req-sharing.json'),
      fetchRoot: join(root, 'fetched'),
      detectBrowser: () => null,
      probeEnabled: false,
    });

    workerRt.node.onConnected();
    assert.equal(workerRt.sharing.status().browserWorker, false);
    workerRt.browserWorker.set(true);
    workerRt.browserWorker.setTrustOwn(true);
    assert.equal(workerRt.sharing.status().browserWorker, true);
    assert.equal(workerRt.sharing.status().trustOwnBrowserTests, true);

    await reqRt.dispatch('compute:nodes', {
      nodes: [
        { nodeId: 'node-backup', label: 'Backup PC', online: true, busy: false, templates: ['browser.test@1'], devices: [], relation: 'own' },
        { nodeId: 'node-friend', label: 'Friend PC', online: true, busy: false, templates: ['browser.test@1'], devices: [], relation: 'granted', grantId: '11111111-1111-1111-1111-111111111111' },
      ],
    });

    const tools = createComputeToolCategory({ runtime: () => reqRt });
    const refused = await tools.execute('orbit_compute_submit', {
      node: 'Friend PC',
      template: 'browser.test@1',
      params: { runs: [{ name: 'x', url: 'https://example.com', steps: [] }] },
    });
    assert.equal(refused.isError, true);
    assert.equal(JSON.parse(refused.content[0].text).code, 'private_template');

    const siteDir = join(root, 'dist');
    mkdirSync(siteDir, { recursive: true });
    writeFileSync(join(siteDir, 'index.html'), '<h1>Hello Orbit</h1>');

    const submitted = await tools.execute('orbit_compute_submit', {
      node: 'Backup PC',
      template: 'browser.test@1',
      site_dir: siteDir,
      params: { runs: [{ name: 'smoke', path: '/index.html', steps: [{ action: 'domAudit' }] }] },
    });
    assert.equal(submitted.isError, undefined);
    const { jobId } = JSON.parse(submitted.content[0].text);

    for (let i = 0; i < 40; i += 1) {
      const st = reqRt.status(jobId);
      if (st?.state === 'completed' || st?.state === 'failed') break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(ranJob, true);
    assert.equal(reqRt.status(jobId)?.state, 'completed');

    const fetched = await reqRt.requester.fetch(jobId);
    assert.equal(fetched.files.length, 1);
    assert.equal(fetched.files[0].name, 'result.json');
    assert.equal(JSON.parse(readFileSync(fetched.files[0].path, 'utf8')).ok, true);
    workerRt.stop();
    reqRt.stop();
    workerRt.store.close?.();
    reqRt.store.close?.();
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* windows sqlite lock */ }
  }
});

test('runBrowserTestJob executes a real single-browser capture against an uploaded site.zip', async (t) => {
  const exe = findBrowserExecutable();
  if (!exe) { t.skip('No local Chromium/Edge/Chrome executable found'); return; }
  const root = mkdtempSync(join(tmpdir(), 'orbit-browser-live-'));
  const artifactsDir = join(root, 'artifacts');
  try {
    const siteSrc = join(root, 'site-src');
    mkdirSync(join(siteSrc, 'assets'), { recursive: true });
    writeFileSync(join(siteSrc, 'assets', 'app.js'), 'document.getElementById("btn").addEventListener("click", () => { document.getElementById("status").textContent = "clicked-ok"; });');
    writeFileSync(join(siteSrc, 'index.html'), '<!doctype html><html><head><link rel="icon" href="data:,"></head><body style="margin:0;background:#102030;color:#fff;font-family:sans-serif"><h1 id="status">ready</h1><button id="btn" style="width:120px;height:48px">Go</button><script src="/assets/app.js"></script></body></html>');

    const jobDir = join(root, 'job');
    mkdirSync(join(jobDir, 'in'), { recursive: true });
    zipDirectoryTree(siteSrc, join(jobDir, 'in', 'site.zip'));

    const { specBytes, params } = browserTest.buildCanonicalSpec({
      label: 'Live smoke',
      runs: [{
        name: 'desktop',
        path: '/index.html',
        viewport: { width: 800, height: 600 },
        steps: [
          { action: 'waitForSelector', selector: '#btn' },
          { action: 'click', selector: '#btn' },
          { action: 'evaluate', name: 'statusText', expression: 'document.getElementById("status").textContent' },
          { action: 'domAudit', name: 'layout' },
          { action: 'screenshot', name: '01_clicked.png' },
        ],
      }],
    }, { hasSiteBundle: true });
    writeFileSync(join(jobDir, 'in', 'spec.json'), specBytes);

    const out = await runBrowserTestJob({
      jobId: 'live-smoke-1',
      jobDir,
      artifactsDir,
      params,
      browserExe: exe,
    });
    assert.equal(out.manifest.length, 2);
    const resultJson = JSON.parse(readFileSync(join(artifactsDir, 'result.json'), 'utf8'));
    assert.equal(resultJson.ok, true);
    assert.equal(resultJson.screenshotCount, 1);
    assert.equal(resultJson.runs[0].consoleErrors.length, 0);
    assert.equal(resultJson.runs[0].pageErrors.length, 0);
    assert.equal(resultJson.runs[0].steps.find(s => s.name === 'statusText')?.value, 'clicked-ok');
    assert.equal(resultJson.runs[0].steps.find(s => s.name === 'layout')?.value.overflowX, 0);

    const unpacked = join(root, 'unpacked');
    mkdirSync(unpacked, { recursive: true });
    await extractZip(join(artifactsDir, 'captures.zip'), { dir: unpacked });
    const png = readFileSync(join(unpacked, '01_clicked.png'));
    assert.equal(png.subarray(0, 4).toString('hex'), '89504e47');
  } finally {
    await unfreezeArtifactsDir(artifactsDir).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
