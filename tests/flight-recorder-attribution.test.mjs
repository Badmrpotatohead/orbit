import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const recorderUrl = pathToFileURL(resolve('src/flight-recorder.js')).href;
const guardrailUrl = pathToFileURL(resolve('src/event-loop-guardrail.js')).href;

function runModule(source) {
  return new Promise((resolveChild, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', code => resolveChild(code));
  });
}

async function withRecorderDir(run) {
  const scratchRoot = resolve('.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const directory = mkdtempSync(resolve(scratchRoot, 'flight-recorder-'));
  try { await run(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('records a capped, normalized snapshot from the guardrail request registry', async () => {
  await withRecorderDir(async directory => {
    const source = `
      import { beginRequestInterval } from ${JSON.stringify(guardrailUrl)};
      import { startFlightRecorder } from ${JSON.stringify(recorderUrl)};
      for (let i = 0; i < 6; i++) beginRequestInterval({ method: 'GET', routeTemplate: '/completions/' + (1000 + i) });
      startFlightRecorder({ directory: ${JSON.stringify(directory)}, role: 'fixture', readEventLoopLag: () => 9 });
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 25);
    `;
    await runModule(source);
    const persisted = JSON.parse(readFileSync(resolve(directory, 'flight-recorder-fixture.json'), 'utf8'));
    const snapshot = persisted.lastSample.inFlightRequests;
    assert.equal(snapshot.inFlightRequestCount, 6);
    assert.equal(snapshot.longestRunning.length, 4);
    assert.ok(snapshot.longestRunning.every(request => request.routeTemplate === 'GET /completions/:id'));
    assert.ok(JSON.stringify(persisted).length < 2048, 'saturated recorder sample must remain below 2 KiB');
  });
});

test('no in-flight work records no snapshot and does not throw', async () => {
  await withRecorderDir(async directory => {
    const source = `
      import { startFlightRecorder } from ${JSON.stringify(recorderUrl)};
      startFlightRecorder({ directory: ${JSON.stringify(directory)}, role: 'fixture' });
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 25);
    `;
    await runModule(source);
    const sample = JSON.parse(readFileSync(resolve(directory, 'flight-recorder-fixture.json'), 'utf8')).lastSample;
    assert.equal(sample.inFlightRequests, undefined);
    assert.equal(typeof sample.rssMB, 'number');
  });
});

test('an unavailable guardrail registry degrades to plain vitals without throwing', async () => {
  await withRecorderDir(async directory => {
    const source = `
      import { startFlightRecorder } from ${JSON.stringify(recorderUrl)};
      startFlightRecorder({ directory: ${JSON.stringify(directory)}, role: 'fixture', readInFlightRequests: () => { throw new Error('unavailable'); } });
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 25);
    `;
    await runModule(source);
    const sample = JSON.parse(readFileSync(resolve(directory, 'flight-recorder-fixture.json'), 'utf8')).lastSample;
    assert.equal(sample.inFlightRequests, undefined);
    assert.equal(typeof sample.rssMB, 'number');
  });
});

test('retains worst lag after a later low-lag sample and reports both on next boot', async () => {
  await withRecorderDir(async directory => {
    const source = `
      import { startFlightRecorder } from ${JSON.stringify(recorderUrl)};
      let calls = 0;
      startFlightRecorder({ directory: ${JSON.stringify(directory)}, role: 'fixture', intervalMs: 1000, readEventLoopLag: () => ++calls === 1 ? 8253 : 2 });
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 1100);
    `;
    await runModule(source);
    const persisted = JSON.parse(readFileSync(resolve(directory, 'flight-recorder-fixture.json'), 'utf8'));
    assert.equal(persisted.lastSample.eventLoopLagMs, 2);
    assert.equal(persisted.worstLagSample.eventLoopLagMs, 8253);

    await runModule(`
      import { startFlightRecorder } from ${JSON.stringify(recorderUrl)};
      startFlightRecorder({ directory: ${JSON.stringify(directory)}, role: 'fixture' });
      setTimeout(() => process.exit(0), 25);
    `);
    const reportName = readdirSync(directory).find(name => name.startsWith('crash-report-'));
    assert.ok(reportName, 'next boot should write an unclean-shutdown report');
    const report = JSON.parse(readFileSync(resolve(directory, reportName), 'utf8'));
    assert.equal(report.lastVitals.eventLoopLagMs, 2);
    assert.equal(report.worstLagVitals.eventLoopLagMs, 8253);
  });
});
