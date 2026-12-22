#!/usr/bin/env node

import { spawn } from '../src/managed-child-process.js';
import { mkdir, open, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
const separator = rawArgs.indexOf('--');
if (separator < 0 || separator === rawArgs.length - 1) {
  throw new Error('usage: supervisor --phase=<name> --heartbeat=<path> --log=<path> -- <script> [...args]');
}

const options = new Map(rawArgs.slice(0, separator).map((arg) => {
  const index = arg.indexOf('=');
  return index < 0 ? [arg, '1'] : [arg.slice(0, index), arg.slice(index + 1)];
}));
const childArgs = rawArgs.slice(separator + 1);
const phase = String(options.get('--phase') || 'authority');
const heartbeatPath = path.resolve(root, options.get('--heartbeat') || '.orbit/tmp/performance-recovery-6606-heartbeat.json');
const logPath = path.resolve(root, options.get('--log') || `.orbit/tmp/performance-recovery-6606-${phase}.log`);
const evidencePaths = String(options.get('--evidence-paths') || '')
  .split(';')
  .filter(Boolean)
  .map((entry) => path.resolve(root, entry));
const startedMono = performance.now();
let lastOutputMono = 0;
let outputBytes = 0;
let exit = null;

await mkdir(path.dirname(heartbeatPath), { recursive: true });
await mkdir(path.dirname(logPath), { recursive: true });
const log = await open(logPath, 'a');

async function evidenceState() {
  const rows = [];
  for (const evidencePath of evidencePaths) {
    try {
      const info = await stat(evidencePath);
      rows.push({ path: path.relative(root, evidencePath), bytes: info.size });
    } catch {
      rows.push({ path: path.relative(root, evidencePath), bytes: 0 });
    }
  }
  return rows;
}

async function atomicHeartbeat() {
  const document = {
    schemaVersion: 1,
    promptNumber: 6606,
    phase,
    monotonicElapsedMs: Math.max(0, performance.now() - startedMono),
    controllerPid: child.pid || null,
    ownedChildCount: child.exitCode == null ? 1 : 0,
    outputBytes,
    lastOutputMonotonicMs: lastOutputMono,
    evidence: await evidenceState(),
    exit,
  };
  const temporary = `${heartbeatPath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  await rename(temporary, heartbeatPath);
}

const child = spawn(process.execPath, childArgs, {
  cwd: root,
  env: process.env,
  shell: false,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});

for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (chunk) => {
    outputBytes += chunk.length;
    lastOutputMono = Math.max(0, performance.now() - startedMono);
    void log.write(chunk);
    process.stdout.write(chunk);
  });
}

const heartbeatTimer = setInterval(() => {
  void atomicHeartbeat().catch((error) => process.stderr.write(`heartbeat failure: ${error.message}\n`));
}, 15_000);
await atomicHeartbeat();

const result = await new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', (code, signal) => resolve({ code, signal }));
});
exit = result;
clearInterval(heartbeatTimer);
await atomicHeartbeat();
await log.close();
process.exitCode = result.code ?? 1;
