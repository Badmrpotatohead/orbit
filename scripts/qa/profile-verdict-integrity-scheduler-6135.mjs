#!/usr/bin/env node
import inspector from 'node:inspector';
import { EventEmitter } from 'node:events';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { spawn } from '../../src/managed-child-process.js';

import { createVerdictIntegrityScheduler } from '../../src/verdict-integrity-scheduler.js';

const PROFILE_MS = 25_000;
const session = new inspector.Session();
const delay = monitorEventLoopDelay({ resolution: 10 });
const post = (method, params = {}) => new Promise((resolve, reject) => {
  session.post(method, params, (error, result) => (error ? reject(error) : resolve(result)));
});

session.connect();
delay.enable();
await post('Profiler.enable');
await post('Profiler.setSamplingInterval', { interval: 500 });
await post('Profiler.start');

const scheduler = createVerdictIntegrityScheduler({
  readStatus: () => ({}),
  writeStatus: () => {},
  logger: () => {},
  spawnScan: () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 25)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const events = new EventEmitter();
    child.once('exit', (code, signal) => events.emit('exit', code, signal));
    child.once('error', error => events.emit('error', error));
    return events;
  },
});

if (!scheduler.tick()) throw new Error('profile fixture did not start its due child scan');
await new Promise(resolve => setTimeout(resolve, PROFILE_MS));

const { profile } = await post('Profiler.stop');
await post('Profiler.disable');
delay.disable();
session.disconnect();

const nodes = new Map(profile.nodes.map(node => [node.id, node]));
let sampledUs = 0;
let spawnFamilyUs = 0;
let synchronousSpawnUs = 0;
for (let index = 0; index < profile.samples.length; index += 1) {
  const duration = profile.timeDeltas[index] || 0;
  sampledUs += duration;
  const frame = nodes.get(profile.samples[index])?.callFrame || {};
  const label = `${frame.functionName || ''} ${frame.url || ''}`;
  if (/spawn|child_process/i.test(label)) spawnFamilyUs += duration;
  if (/spawnSync|execFileSync|execSync/i.test(label)) synchronousSpawnUs += duration;
}

const result = {
  profileSeconds: PROFILE_MS / 1000,
  sampledMs: Number((sampledUs / 1000).toFixed(3)),
  spawnFamilySelfMs: Number((spawnFamilyUs / 1000).toFixed(3)),
  synchronousSpawnSelfMs: Number((synchronousSpawnUs / 1000).toFixed(3)),
  eventLoopP99Ms: Number((delay.percentile(99) / 1e6).toFixed(3)),
  eventLoopMaxMs: Number((delay.max / 1e6).toFixed(3)),
};
process.stdout.write(`${JSON.stringify(result)}\n`);
if (synchronousSpawnUs !== 0) process.exitCode = 1;
