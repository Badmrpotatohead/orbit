import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import ts from '../orbit-mobile/node_modules/typescript/lib/typescript.js';
import { localIntentTerminalState, mountReleaseRoutes, resolveRemoteTerminalCompletion } from '../src/routes/release.js';

test('remote upload refusal preserves its terminal state and actionable reason', () => {
  assert.deepEqual(resolveRemoteTerminalCompletion({ status: 'upload-refused', upload_message: 'Upload authorization refused [source_commit_not_reachable].' }), {
    buildStatus: 'upload-refused', intentState: 'failed', errorText: 'Upload authorization refused [source_commit_not_reachable].',
  });
});

async function loadPwaHistoryUrlBuilder() {
  const source = readFileSync(resolve('orbit-mobile/src/services/release-history-url.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
}

test('#7082 the PWA unified-history URL is registered by the release router', async () => {
  const { mobileBuildsUnifiedHistoryUrl } = await loadPwaHistoryUrlBuilder();
  const project = 'history route contract';
  const app = express();
  mountReleaseRoutes({
    app,
    config: { projects: { [project]: { path: resolve('.orbit', 'tmp') } } },
    requireLocalhost: (_req, _res, next) => next(),
    readBuildHistory: async (requestedProject) => ({ ok: true, project: requestedProject, builds: [] }),
  });
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${mobileBuildsUnifiedHistoryUrl(project)}`);
    assert.notEqual(response.status, 404);
    assert.deepEqual(await response.json(), { ok: true, project, builds: [] });
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('#7082 remote terminal reconciliation never lets the build row and intent disagree', () => {
  const cases = [
    { name: 'explicit succeeded', payload: { status: 'succeeded' }, buildStatus: 'succeeded', intentState: 'succeeded' },
    { name: 'explicit failed', payload: { status: 'failed' }, buildStatus: 'failed', intentState: 'failed' },
    { name: 'missing status', payload: {}, buildStatus: 'unknown-terminal', intentState: 'failed' },
    { name: 'unrecognized status', payload: { status: 'retired-peer-status' }, buildStatus: 'unknown-terminal', intentState: 'failed' },
  ];
  for (const fixture of cases) {
    const completion = resolveRemoteTerminalCompletion(fixture.payload);
    assert.equal(completion.buildStatus, fixture.buildStatus, fixture.name);
    assert.equal(completion.intentState, fixture.intentState, fixture.name);
    assert.equal(completion.buildStatus === 'succeeded', completion.intentState === 'succeeded', fixture.name);
  }
});

test('#7560 local self-build completion settles its intent as succeeded, failed, or cancelled', () => {
  assert.equal(localIntentTerminalState({ status: 'succeeded' }), 'succeeded');
  assert.equal(localIntentTerminalState({ status: 'failed' }), 'failed');
  assert.equal(localIntentTerminalState({ status: 'cancelled' }), 'cancelled');
  assert.equal(localIntentTerminalState({ status: 'running' }), null);
  const release = readFileSync(resolve('src/routes/release.js'), 'utf8');
  assert.match(release, /function repairLocalTerminalReleaseIntents/);
  assert.match(release, /repaired-local-terminal/);
});
