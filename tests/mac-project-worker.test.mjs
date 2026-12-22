import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { buildPythonBundle } from '../src/compute/python-project.js';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCommand, checkLaunch, jobDirs } from '../src/compute/launcher/posix/policy.mjs';
import { stageMacComputeRuntime } from '../scripts/stage-mac-compute-runtime.mjs';

test('Mac project sandbox runs a Node worker thread and an offline Python job', { skip: process.platform !== 'darwin' }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-mac-project-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const jobId = 'smoke-project';
  const dirs = jobDirs(join(root, 'jobs', jobId));
  const cfg = { platform: 'darwin', installDir: join(root, 'runtime'), jobsRoot: join(root, 'jobs'),
    templates: [{ id: 'node.project@1', script: 'node-worker.mjs' }] };
  await stageMacComputeRuntime(cfg.installDir, process.arch);
  const templateDir = join(cfg.installDir, 'templates');
  mkdirSync(templateDir);
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const script = join(templateDir, 'node-worker.mjs');
  copyFileSync(new URL('../src/jobs/templates/node-worker.mjs', import.meta.url), script);
  writeFileSync(join(dirs.in, 'job.mjs'), [
    'import { Worker, parentPort, workerData } from "node:worker_threads";',
    'if (parentPort) parentPort.postMessage(workerData.reduce((a, b) => a + b, 0));',
    'export default ({ values }) => new Promise((ok, fail) => {',
    '  const worker = new Worker(new URL(import.meta.url), {workerData: values});',
    '  worker.once("message", ok); worker.once("error", fail);',
    '});',
  ].join('\n'));
  const argv = [script, JSON.stringify({ input: { values: [8, 13] } })];
  checkLaunch(cfg, { jobId, template: 'node.project@1', argv });
  const command = buildCommand(cfg, { dirs, argv, template: 'node.project@1' });
  const result = spawnSync(command.file, command.args, { cwd: dirs.work, env: command.env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.signal);
  const output = join(dirs.out, 'result.json');
  assert.equal(JSON.parse(readFileSync(output, 'utf8')), 21);
  rmSync(output);
  // Real CPython bytecode on the same offline worker. Fetch build inputs only in the requester.
  const response = await fetch('https://registry.npmjs.org/pyodide/-/pyodide-0.29.3.tgz');
  assert.ok(response.ok);
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha512').update(archive).digest('base64'),
    '22UBuhOJawj7vKUnS7/F3xK+515LJdjiMAHoCfuS6/PbHiOrSQVnYwDe+2sbVwiOZ3sMMexdXICew6NqOMQGgA==');
  const source = join(root, 'requester');
  const runtime = join(source, 'node_modules', 'pyodide');
  mkdirSync(runtime, { recursive: true });
  const tar = join(source, 'pyodide.tgz');
  writeFileSync(tar, archive);
  const extract = spawnSync('/usr/bin/tar', ['-xzf', tar, '--strip-components', '1', '-C', runtime]);
  assert.equal(extract.status, 0, extract.stderr.toString());
  const bundle = await buildPythonBundle(source, 'import statistics\ndef run(data): return statistics.mean(data["values"])', 32 * 1024 * 1024);
  writeFileSync(join(dirs.in, 'job.mjs'), bundle);
  const python = spawnSync(command.file, command.args, { cwd: dirs.work, env: command.env, encoding: 'utf8', timeout: 30000 });
  assert.equal(python.status, 0, python.error?.message || python.stderr?.split('\n').filter(line => line.length < 500).slice(-10).join('\n') || python.signal);
  assert.equal(JSON.parse(readFileSync(output, 'utf8')), 10.5);
});
