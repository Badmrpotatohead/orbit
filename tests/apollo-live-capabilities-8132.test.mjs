import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { ApolloLiveRuntime, pluginTools } = require('../defaults/plugins/orbit-apollo-live/index.js');

test('status exposes implemented BYO platforms and explicitly unavailable managed features', async () => {
  const scratch = fileURLToPath(new URL('../.orbit/tmp/', import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dataDir = await mkdtemp(path.join(scratch, 'apollo-capabilities-'));
  let runtime;
  try {
    const secrets = new Map();
    runtime = new ApolloLiveRuntime({ getSecret: key => secrets.get(key), log() {} }, { dataDir });
    const vexa = await runtime.status();
    assert.equal(vexa.service, 'byo');
    assert.equal(vexa.serviceAvailable, false);
    assert.match(vexa.serviceMessage, /not available/);
    assert.equal(vexa.capabilities.managedMeeting, false);
    assert.equal(vexa.capabilities.managedAi, false);
    assert.equal(vexa.capabilities.creditSpending, false);
    assert.deepEqual(vexa.capabilities.tools, Object.keys(pluginTools));
    assert.equal(vexa.platforms.meet.available, true);
    assert.equal(vexa.platforms.teams.available, false);
    assert.equal(vexa.platforms.zoom.available, false);
    assert.equal(vexa.platforms.meet.provider, 'vexa');
    assert.match(vexa.platforms.teams.message, /Recall/);
    assert.equal(vexa.capabilities.liveActions, false);
    assert.equal(vexa.capabilities.voice, false);
    assert.equal(vexa.capabilities.chat, false);
    for (const key of ['account', 'entitlement', 'creditBalance']) assert.equal(key in vexa, false);
    assert.equal(vexa.session, null);
    secrets.set('PREFERENCES', JSON.stringify({ provider: 'recall' }));
    const recall = await runtime.status();
    assert.equal(recall.platforms.teams.available, true);
    assert.equal(recall.platforms.teams.provider, 'recall');
    assert.equal(recall.platforms.zoom.available, false);
    assert.match(recall.platforms.zoom.message, /not available/);
    assert.equal(recall.configured.hasRecallApiKey, false, 'platform support must not claim connection verification');
    assert.equal(recall.session, null);
    assert.equal('apollo_live_set_spend' in pluginTools, true);
  } finally {
    await runtime?.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
