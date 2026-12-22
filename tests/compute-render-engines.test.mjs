import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zipDirectoryTree } from '../src/compute/browser-worker.js';
import assert from 'node:assert/strict';
import { windowsRenderTools } from '../src/compute/render-tools.js';
import { normalizeDefinition } from '../src/compute/job-definition.js';
import { buildComputeAdvertisement, gpuSlotsFromRecord } from '../src/compute/compute-discovery.js';
import * as ue from '../src/jobs/templates/unreal-render-frame.js';

test('secondary drive installs and numeric versions, skipping missing binaries', () => {
  const tools = windowsRenderTools({
    drives: ['D:\\'], programFiles: 'C:\\Program Files',
    list(dir) {
      if (dir === 'D:\\Tools') return ['Blender 5.1', 'Blender 5.10', 'Blender 5.2', 'Blender 7.0'];
      if (dir === 'D:\\Program Files\\Epic Games') return ['UE_5.8', 'Other'];
      throw new Error('unavailable');
    },
    exists: path => !path.includes('7.0'),
  });
  assert.deepEqual(tools.blender, ['5.10', '5.2', '5.1'].map(v => 'D:\\Tools\\Blender ' + v + '\\blender.exe'));
  assert.deepEqual(tools.unreal, ['D:\\Program Files\\Epic Games\\UE_5.8\\Engine\\Binaries\\Win64\\UnrealEditor-Cmd.exe']);
});

const params = { map: '/Game/Maps/Tempest', sequence: '/Game/Seq', frame: 2, resolution: [720,1280] };
test('only one content archive and scoped asset names reach Unreal', () => {
  const input = { name: ue.bundleName, bytes: 200, sha512: 'a'.repeat(128) };
  const job = { template: ue.id, templateVersion: 1, params, inputs: [input] };
  assert.deepEqual(normalizeDefinition(job), job);
  for (const inputs of [[], [input,input], [{ ...input, name: '../content.zip' }], [{ ...input, bytes: 2 ** 31 + 1 }]]) {
    assert.throws(() => normalizeDefinition({ ...job, inputs }));
  }
  for (const change of [{ probe: true }, { frame: -1 }, { frame: 1.2 }, { resolution: [8000,1] },
    { map: '/Game/../x' }, { sequence: 'C:\\X' }, { argv: ['-ExecCmds'] }]) {
    assert.throws(() => normalizeDefinition({ ...job, params: { ...params, ...change } }));
  }
  assert.equal(ue.isAsset('Maps/Tempest.umap'), true);
  for (const path of ['../x.umap','Config/DefaultEngine.ini','Python/init_unreal.py','malware.dll','File.uproject']) {
    assert.equal(ue.isAsset(path), false);
  }
});

test('a Blender success cannot advertise Unreal, and Unreal needs no Blender device', () => {
  const record = { available: true, layer: 'appcontainer', templates: [ue.templateKey], results: [], unrealFrame: true };
  const advertised = changes => buildComputeAdvertisement({ ...record, ...changes }).compute.templates;
  assert.deepEqual(advertised({}), [ue.templateKey]);
  assert.deepEqual(gpuSlotsFromRecord(record), [null]);
  assert.deepEqual(advertised({ layer: 'account' }), []);
  assert.deepEqual(advertised({ templates: [] }), []);
  assert.deepEqual(advertised({ unrealFrame: false, results: [{ passed:true, engine:'CYCLES', deviceType:'CPU', gpuIndex:null }] }), []);
});

test('render submission contains only settings and needs an actual closed PNG result', async () => {
  const done = { state: 'exited', closed: true, exitCode: 0, out: [{ name: 'render.png' }] };
  let sent;
  const launcher = { launch: async data => { sent = data; }, wait: async () => done };
  assert.equal(await ue.run({ launcher, jobId:'frame', params }), done);
  assert.deepEqual(sent.argv, [JSON.stringify(params)]);
  assert.equal(ue.parseResult('', done).ok, true);
  assert.match(ue.parseResult('', { ...done, out: [] }).message, /exited with code 0.*render\.png.*no stdout/);
  assert.match(ue.parseResult("InternalLoadLibrary: 'TurnkeySupport'", { state: 'timed_out' }).message, /SDK discovery/);
  for (const change of [{ out: [] }, { exitCode: 1 }, { out: [{name:'render.png',removed:true}] }]) {
    assert.equal(ue.parseResult('', { ...done, ...change }).ok, false);
  }
});

test('maps without a Level Sequence support only the default view', () => {
  assert.deepEqual(ue.validateParams({ map: params.map }), { map: params.map, frame: 0, resolution: [1920, 1080] });
  assert.throws(() => ue.validateParams({ map: params.map, frame: 1 }));
});

test('archive omits scripts and has a stable digest on repeated submissions', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-unreal-assets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const content = join(root, 'Content');
  mkdirSync(join(content, 'Maps'), { recursive: true });
  writeFileSync(join(content, 'Maps', 'Tempest.umap'), 'test-map');
  writeFileSync(join(content, 'init_unreal.py'), 'excluded-data');
  const pack = name => {
    const path = join(root, name);
    zipDirectoryTree(content, path, 4096, { include: ue.isAsset, reproducible: true });
    return readFileSync(path);
  };
  const initial = pack('first.zip');
  assert.ok(initial.includes('Maps/Tempest.umap'));
  assert.ok(!initial.includes('excluded-data'));
  assert.deepEqual(pack('second.zip'), initial);
});

import { createComputeRuntime } from '../src/compute/runtime.js';
import { openComputeJobStore } from '../src/compute/job-store.js';

test('render setup keeps Node, verifies each engine and retests without elevation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'render-setup-'));
  const store = openComputeJobStore({ path: ':memory:' });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const status = { available: true, version: '1.1.4', configDigest: 'old', templates: ['node.project@1'] };
  let consent = false, installs = 0, pass = false, prompts = 0;
  const runtime = createComputeRuntime({
    store, sharingPath: join(root, 'sharing.json'), localNodeId: () => 'here', sendRelay() {},
    platform: 'win32', launcher: { status: async () => status }, readCapabilities: () => null,
    readSuite: () => null, verifyToken: () => false, approve: () => false,
    discoverRenderTools: () => ({ blender: ['latest', 'old'], unreal: ['UE'] }),
    confirmSharingOn: async () => { prompts++; return consent; },
    installRender: async engines => {
      assert.deepEqual(engines, { blender: 'latest', unreal: 'UE' });
      installs++;
      status.templates.push('blender.render_frame@1', 'unreal.render_frame@1');
      status.configDigest = 'new';
    },
    probeEnabled: true, probe: async ({ previous }) => {
      assert.equal(previous, null);
      return { launcherVersion: status.version, configDigest: 'new', advertised: [{ deviceType: 'CPU' }],
        unrealFrame: pass, unrealCause: 'No image', templates: status.templates };
    },
  });
  await runtime.setupRenderWorker();
  assert.equal(installs, 0);
  consent = true;
  await assert.rejects(runtime.setupRenderWorker(), /Unreal failed.*No image/);
  assert.equal(runtime.sharing.status().renderWorker.blender, 'passed');
  assert.equal(runtime.sharing.status().renderWorker.unreal, 'failed');
  pass = true;
  assert.equal((await runtime.setupRenderWorker()).renderWorker.unreal, 'passed');
  assert.equal(installs, 1);
  assert.equal(prompts, 2);
  status.activeJob = 'busy';
  await assert.rejects(runtime.setupRenderWorker(), /current job/);
  status.version = '1.1.10';
  await assert.rejects(runtime.setupRenderWorker(), /newer/);
});
