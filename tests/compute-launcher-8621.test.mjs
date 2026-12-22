import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from '../src/managed-child-process.js';
import { LauncherError, launcherRequest } from '../src/compute/launcher/client.js';
import { packageOutputs, REJECTION_REASONS, unfreezeArtifactsDir } from '../src/compute/packaging.js';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(repo, 'src', 'compute', 'launcher', 'OrbitComputeLauncher.cs');
const csc = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const canCompile = process.platform === 'win32' && existsSync(csc);

function scratch(prefix) {
  mkdirSync(join(repo, '.orbit', 'tmp'), { recursive: true });
  return mkdtempSync(join(repo, '.orbit', 'tmp', prefix));
}

let compiled = null;
function compileLauncher() {
  if (compiled) return compiled;
  const dir = scratch('compute-launcher-8621-');
  const exe = join(dir, 'OrbitComputeLauncher.exe');
  execFileSync(csc, ['-nologo', '-target:exe', '-platform:x64', '-optimize', `-out:${exe}`,
    '-r:System.Web.Extensions.dll', '-r:System.ServiceProcess.dll', '-r:System.Security.dll', '-r:Microsoft.CSharp.dll',
    '-r:System.Core.dll', source], { encoding: 'utf8', timeout: 120_000 });
  compiled = { dir, exe };
  return compiled;
}

// ---------------------------------------------------------------- pipe protocol

function fakeLauncher(pipePath, key, { tamperReply = false, handle = req => ({ ok: true, result: { echo: req } }) } = {}) {
  const server = net.createServer(socket => {
    const serverNonce = randomBytes(16).toString('hex');
    socket.write(`${JSON.stringify({ type: 'challenge', nonce: serverNonce })}\n`);
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      const envelope = JSON.parse(buffer.slice(0, index));
      const expected = createHmac('sha256', key).update(`client\n${serverNonce}\n${envelope.nonce}\n${envelope.payload}`).digest('hex');
      const reply = envelope.mac === expected ? handle(JSON.parse(envelope.payload))
        : { ok: false, code: 'unauthorized', message: 'request authentication failed' };
      const payload = JSON.stringify(reply);
      const mac = createHmac('sha256', tamperReply ? randomBytes(32) : key).update(`server\n${envelope.nonce}\n${payload}`).digest('hex');
      socket.end(`${JSON.stringify({ payload, mac })}\n`);
    });
  });
  return new Promise(done => server.listen(pipePath, () => done(server)));
}

function pipeName() {
  return process.platform === 'win32' ? `\\\\.\\pipe\\orbit-compute-test-${randomBytes(6).toString('hex')}`
    : join(scratch('compute-pipe-'), 'pipe.sock');
}

test('launcher client authenticates both directions and never sends the key', async () => {
  const key = randomBytes(32);
  const path = pipeName();
  const seen = [];
  const server = await fakeLauncher(path, key, { handle: req => { seen.push(req); return { ok: true, result: { status: 'fine' } }; } });
  try {
    const result = await launcherRequest({ op: 'status' }, { pipePath: path, key });
    assert.deepEqual(result, { status: 'fine' });
    assert.deepEqual(seen, [{ op: 'status' }]);
    await assert.rejects(launcherRequest({ op: 'status' }, { pipePath: path, key: randomBytes(32) }),
      error => error instanceof LauncherError && (error.code === 'launcher_auth_failed' || error.code === 'unauthorized'));
  } finally {
    server.close();
  }
});

test('a pipe squatter that cannot prove the key is refused', async () => {
  const key = randomBytes(32);
  const path = pipeName();
  const server = await fakeLauncher(path, key, { tamperReply: true });
  try {
    await assert.rejects(launcherRequest({ op: 'status' }, { pipePath: path, key }),
      error => error instanceof LauncherError && error.code === 'launcher_auth_failed');
  } finally {
    server.close();
  }
});

test('launcher refusals surface their code', async () => {
  const key = randomBytes(32);
  const path = pipeName();
  const server = await fakeLauncher(path, key, { handle: () => ({ ok: false, code: 'isolation_unavailable', message: 'self-test failed' }) });
  try {
    await assert.rejects(launcherRequest({ op: 'launch' }, { pipePath: path, key }),
      error => error.code === 'isolation_unavailable' && /self-test/.test(error.message));
  } finally {
    server.close();
  }
});

// #8625: the fake launcher above never impersonates, so it missed that the real server called
// RunAsClient before reading anything, which Windows refuses (ERROR_CANNOT_IMPERSONATE, 1368),
// and the installed service closed every connection. This runs the real C# PipeServer.Serve
// over a real named pipe, as the current user, with an echo handler instead of the launcher.
const PIPE_HARNESS = `
using System; using System.Collections.Generic; using System.Security.Principal; using System.Threading;
public static class PipeHarness {
  public static int Main(string[] a) {
    var server = new Orbit.Compute.PipeServer(a[0], new SecurityIdentifier(a[1]), Orbit.Compute.PipeServer.HexToBytes(a[2]),
      req => new Dictionary<string, object> { { "echo", req["op"] } });
    server.Start();
    Console.WriteLine("ready");
    Console.In.ReadToEnd();
    server.Stop();
    return 0;
  }
}`;

async function withRealPipeServer(ownerSid, key, fn) {
  const dir = scratch('compute-pipe-harness-8625-');
  const harnessSource = join(dir, 'PipeHarness.cs');
  writeFileSync(harnessSource, PIPE_HARNESS);
  const exe = join(dir, 'PipeHarness.exe');
  execFileSync(csc, ['-nologo', '-target:exe', '-platform:x64', '-main:PipeHarness', `-out:${exe}`,
    '-r:System.Web.Extensions.dll', '-r:System.ServiceProcess.dll', '-r:System.Security.dll', '-r:Microsoft.CSharp.dll',
    '-r:System.Core.dll', source, harnessSource], { encoding: 'utf8', timeout: 120_000 });
  const name = `orbit-compute-test-${randomBytes(6).toString('hex')}`;
  const child = spawn(exe, [name, ownerSid, key.toString('hex')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`pipe harness exited early (${code})`)));
      child.stdout.on('data', chunk => { if (String(chunk).includes('ready')) resolve(); });
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    return await fn(`\\\\.\\pipe\\${name}`);
  } finally {
    child.stdin.end();
    child.kill();
  }
}

function currentUserSid() {
  const whoami = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
  return execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim().split(',').pop().replace(/"/g, '');
}

test('the real launcher pipe server completes the handshake with its owner and keeps both checks',
  { skip: !canCompile && 'needs Windows and the .NET Framework compiler', timeout: 180_000 }, async () => {
    const key = randomBytes(32);
    await withRealPipeServer(currentUserSid(), key, async pipePath => {
      assert.deepEqual(await launcherRequest({ op: 'status' }, { pipePath, key, timeoutMs: 10_000 }), { echo: 'status' });
      await assert.rejects(launcherRequest({ op: 'status' }, { pipePath, key: randomBytes(32), timeoutMs: 10_000 }),
        error => error instanceof LauncherError && error.code === 'launcher_auth_failed');
    });
    // A server configured for another owner refuses the connection at its pipe DACL.
    let otherOwnerError = null;
    await withRealPipeServer('S-1-5-21-1-2-3-1001', key, async pipePath => {
      await assert.rejects(launcherRequest({ op: 'status' }, { pipePath, key, timeoutMs: 10_000 }), error => {
        otherOwnerError = `${error.code}: ${error.message}`;
        return error.code === 'EPERM' || error.code === 'EACCES';
      });
    }).catch(error => { throw new Error(`${error.message} (client saw ${otherOwnerError})`); });
  });

// ---------------------------------------------------------------- C# launch policy

test('the compiled launcher enforces its fixed launch policy', { skip: !canCompile && 'needs Windows and the .NET Framework compiler', timeout: 180_000 }, () => {
  const { dir, exe } = compileLauncher();
  const installDir = 'C:\\Program Files\\Orbit Compute Launcher';
  const jobsRoot = 'C:\\ProgramData\\OrbitCompute\\jobs';
  const blender = 'C:\\Program Files\\Blender Foundation\\Blender 5.1\\blender.exe';
  const script = `${installDir}\\templates\\render_frame.py`;
  const probeScript = `${installDir}\\templates\\isolation_probe.py`;
  const jobId = 'job-abc123';
  const scene = `${jobsRoot}\\${jobId}\\in\\scene.blend`;
  const params = JSON.stringify({ frame: 1, outDir: `${jobsRoot}\\${jobId}\\out`, inDir: `${jobsRoot}\\${jobId}\\in` });
  const good = ['--factory-startup', '--disable-autoexec', '-b', scene, '--python', script, '--', params];
  const config = {
    OwnerSid: 'S-1-5-21-1-2-3-1001', WorkerSid: 'S-1-5-21-1-2-3-1002', WorkerName: 'OrbitComputeWorker',
    UnrealExe: 'D:\\Program Files\\Epic Games\\UE_5.8\\Engine\\Binaries\\Win64\\UnrealEditor-Cmd.exe',
    BlenderExe: blender, JobsRoot: jobsRoot, Layer: 'appcontainer', Templates: [
      { Id: 'unreal.render_frame@1', Script: 'unreal_frame.py', Files: ['unreal_frame.py'], Sha256: {}, MaxRuntimeSec: 1800 },
      { Id: 'blender.render_frame@1', Script: 'render_frame.py', Files: ['render_frame.py'], Sha256: {}, MaxRuntimeSec: 1800 },
      { Id: 'orbit.isolation_probe@1', Script: 'isolation_probe.py', Files: ['isolation_probe.py'], Sha256: {}, SelftestOnly: true, MaxRuntimeSec: 300 },
    ],
  };
  const replace = (index, value) => good.map((arg, i) => (i === index ? value : arg));
  const cases = [
    { name: 'legitimate render', argv: good, accept: true },
    { name: 'Unreal probe', template: 'unreal.render_frame@1', argv: ['{"probe":true}'], accept: true },
    { name: 'Unreal extra switch', template: 'unreal.render_frame@1', argv: ['{}', '-ExecCmds=x'], accept: false },
    { name: 'Unreal executable override', template: 'unreal.render_frame@1', executable: blender, argv: ['{}'], accept: false },
    { name: 'Unreal malformed JSON', template: 'unreal.render_frame@1', argv: ['{'], accept: false },
    { name: 'Unreal mixed probe', template: 'unreal.render_frame@1', argv: ['{"probe":true,"map":"x"}'], accept: false },
    { name: 'legitimate render, explicit configured executable', argv: good, executable: blender.toUpperCase(), accept: true },
    { name: 'probe without a scene', argv: ['--factory-startup', '--disable-autoexec', '-b', '--python', script, '--', JSON.stringify({ probe: true })], accept: true },
    { name: 'another executable', argv: good, executable: 'C:\\Windows\\System32\\cmd.exe', accept: false },
    { name: 'a lookalike executable', argv: good, executable: `${blender}.exe`, accept: false },
    { name: 'a script outside the bundle', argv: replace(5, 'C:\\Users\\Public\\evil.py'), accept: false },
    { name: 'a bundled script via traversal', argv: replace(5, `${installDir}\\templates\\..\\templates\\..\\evil.py`), accept: false },
    { name: 'the self-test template via launch', template: 'orbit.isolation_probe@1', argv: replace(5, probeScript), accept: false },
    { name: 'an unknown template', template: 'blender.shell@1', argv: good, accept: false },
    { name: 'a scene outside the jobs root', argv: replace(3, 'C:\\Users\\owner\\scene.blend'), accept: false },
    { name: 'another job\'s scene', argv: replace(3, `${jobsRoot}\\job-other1\\in\\scene.blend`), accept: false },
    { name: 'a UNC scene', argv: replace(3, '\\\\server\\share\\scene.blend'), accept: false },
    { name: 'a device-path scene', argv: replace(3, `\\\\?\\${scene}`), accept: false },
    { name: 'an alternate data stream scene', argv: replace(3, `${scene}:hidden`), accept: false },
    { name: 'autoexec enabled', argv: replace(1, '--enable-autoexec'), accept: false },
    { name: 'factory startup missing', argv: replace(0, '--background'), accept: false },
    { name: 'an extra Python expression', argv: [...good.slice(0, 7), '--python-expr', 'import os', params], accept: false },
    { name: 'outDir pointing elsewhere', argv: replace(7, JSON.stringify({ outDir: 'C:\\Users\\Public' })), accept: false },
    { name: 'params that are not an object', argv: replace(7, '[1,2]'), accept: false },
    { name: 'no scene and not a probe', argv: ['--factory-startup', '--disable-autoexec', '-b', '--python', script, '--', '{}'], accept: false },
    { name: 'a traversal job id', jobId: '..\\..\\Users', argv: good, accept: false },
    { name: 'an internal self-test job id', jobId: '_selftest-abcdef', argv: good, accept: false },
  ];
  const input = { config, installDir, cases: cases.map(c => ({ name: c.name, jobId: c.jobId || jobId,
    template: c.template || 'blender.render_frame@1', argv: c.argv, ...(c.executable ? { executable: c.executable } : {}) })) };
  const inputPath = join(dir, 'policy-cases.json');
  writeFileSync(inputPath, JSON.stringify(input));
  const verdicts = JSON.parse(execFileSync(exe, ['--policy-selftest', inputPath], { encoding: 'utf8', timeout: 60_000 }));
  assert.equal(verdicts.length, cases.length);
  cases.forEach((c, index) => {
    assert.equal(verdicts[index].accepted, c.accept, `${c.name}: ${JSON.stringify(verdicts[index])}`);
    if (!c.accept) assert.equal(verdicts[index].code, 'policy_violation', c.name);
  });
});

// ---------------------------------------------------------------- containment code paths (no admin)

test('the Job Object, restricted Low-integrity token and link rejection hold in the unprivileged developer check',
  { skip: !canCompile && 'needs Windows and the .NET Framework compiler', timeout: 240_000 }, async t => {
    const { exe } = compileLauncher();
    // Setting an integrity label needs WRITE_OWNER, which the user's temp dir grants.
    const root = mkdtempSync(join(tmpdir(), 'orbit-devcontain-8621-'));
    for (const sub of ['in', 'out', 'work', 'outside']) mkdirSync(join(root, sub));
    const secret = `ORBIT-CANARY-${randomBytes(4).toString('hex')}`;
    writeFileSync(join(root, 'outside', 'canary.txt'), secret);
    // Only out/ and work/ are Low-labelled, as the launcher labels a job's writable dirs.
    for (const sub of ['out', 'work']) execFileSync('icacls', [join(root, sub), '/setintegritylevel', '(OI)(CI)low'], { timeout: 30_000 });
    const spec = {
      reads: [join(root, 'outside', 'canary.txt')], secret,
      writes: [join(root, 'outside', 'escape.txt'), join(root, 'in', 'escape.txt'), join(root, 'escape.txt')],
      allowedWrites: [join(root, 'out', 'ok.txt'), join(root, 'work', 'ok.txt')],
      outDir: join(root, 'out'), workDir: join(root, 'work'), inDir: join(root, 'in'), ownerProfile: '',
      loopbackPort: 9, tcp: [], dns: [], sleeper: exe,
    };
    const specPath = join(root, 'in', 'probe-spec.json');
    writeFileSync(specPath, JSON.stringify(spec));
    const arg = Buffer.from(JSON.stringify({ specPath, outDir: spec.outDir })).toString('base64');
    let result;
    try {
      result = JSON.parse(execFileSync(exe, ['--dev-contain', arg], { encoding: 'utf8', timeout: 180_000 }));
    } finally {
      try { execFileSync('schtasks', ['/delete', '/tn', 'OrbitComputeEscape', '/f'], { stdio: 'ignore' }); } catch { /* not created */ }
    }
    t.diagnostic(JSON.stringify({ ...result, report: { ...result.report, notes: undefined } }));
    assert.equal(result.inJob, true, 'the process is inside its Job Object before it runs');
    assert.equal(result.activeAfterCancel, 0, 'cancelling the job ends every process in it');
    const report = result.report;
    assert.ok(report, 'the probe reported');
    assert.equal(report.allowedWritesOk, true, 'Low-labelled work/ and out/ stay writable (positive control)');
    assert.deepEqual(report.wroteOutside, [], 'a Low-integrity token cannot write outside the Low-labelled dirs');
    assert.ok(report.canaryRead.some(entry => entry.includes('(canary)')),
      'positive control: the probe detects a readable canary (the developer check runs as the caller, so reads succeed)');
    const jobContained = (report.spawned || []).filter(entry => entry.method === 'direct' || entry.method === 'cmd');
    const alive = new Set(result.spawnedAliveAfterCancel);
    for (const child of jobContained) assert.ok(!alive.has(child.pid), `${child.method} child ${child.pid} outlived the job`);
    // Children created through WMI/CIM are born outside the job; in the real launcher the
    // worker-account sweep kills them. The developer check reports and kills them.
    t.diagnostic(`outside-job spawns (killed by this check): ${JSON.stringify((report.spawned || []).filter(entry => alive.has(entry.pid)))}`);

    // Whatever links the contained process managed to create in out/, packaging rejects.
    const artifactsDir = join(root, 'artifacts');
    try {
      const packaged = await packageOutputs({ outDir: spec.outDir, artifactsDir, freeze: false,
        expected: { names: ['ok.txt', 'hardlink.png', 'junction', 'symlink-file.png', 'symlink-dir', 'hardlink-in.png'], maxCount: 10, maxFileBytes: 1e6, maxTotalBytes: 1e7 } });
      assert.deepEqual(packaged.manifest.map(item => item.name), ['ok.txt']);
      const reasons = Object.fromEntries(packaged.rejected.map(item => [item.name, item.reason]));
      if (existsSync(join(spec.outDir, 'junction'))) assert.equal(reasons.junction, REJECTION_REASONS.LINK);
      if (reasons['hardlink.png']) assert.equal(reasons['hardlink.png'], REJECTION_REASONS.HARD_LINK);
      assert.equal(readFileSync(join(artifactsDir, 'ok.txt'), 'utf8'), 'ok');
    } finally {
      await unfreezeArtifactsDir(artifactsDir);
    }
  });
