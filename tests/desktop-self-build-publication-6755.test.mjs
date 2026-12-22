import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  publishVerifiedDesktopBuild,
  shouldAutoPublishTarget,
} from '../src/modules/build-runner.js';

function fakeDb() {
  const updates = [];
  return {
    updates,
    prepare(sql) {
      return {
        run(values) {
          updates.push({ sql, values });
          return { changes: 1 };
        },
      };
    },
  };
}

const config = {
  publish: {
    provider: 'github',
    repo: 'owner/releases',
    draft: true,
    autoTargets: ['win', 'mac'],
  },
};

test('both desktop targets use one shared draft-publication helper', async () => {
  assert.equal(shouldAutoPublishTarget(config, 'win'), true);
  assert.equal(shouldAutoPublishTarget(config, 'mac'), true);
  const source = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  assert.equal((source.match(/await publishVerifiedDesktopBuild\(\{/g) || []).length, 2);
  assert.match(source, /async function runSelfBuildLifecycle[\s\S]*await publishVerifiedDesktopBuild\(\{/);
  assert.match(source, /async function runBuildLifecycle[\s\S]*await publishVerifiedDesktopBuild\(\{/);
});

test('recorded self-build starts the shared publisher and unrecorded build remains gated', async () => {
  const db = fakeDb();
  const lines = [];
  let starts = 0;
  const startPublishDraftFn = ({ buildId }) => {
    starts += 1;
    assert.equal(buildId, 42);
    return { ok: true, promise: Promise.resolve({ ok: true, publish_url: 'https://example.invalid/draft' }) };
  };
  const common = {
    db,
    buildId: 42,
    project: 'orbit',
    projectRoot: 'C:/orbit',
    targetId: 'win',
    config,
    node: 'node-win',
    status: 'succeeded',
    buildFields: { status: 'succeeded', version: '9.8.7', verify_result: 'passed' },
    logStream: { write(value) { lines.push(String(value)); } },
    startPublishDraftFn,
  };

  const published = await publishVerifiedDesktopBuild({ ...common, versionRecordState: 'recorded' });
  assert.equal(published.status, 'succeeded');
  assert.equal(published.published, true);
  assert.equal(starts, 1);
  assert.match(lines.join(''), /creating or joining the GitHub draft release/i);

  const gated = await publishVerifiedDesktopBuild({ ...common, buildId: 43, versionRecordState: 'unrecorded' });
  assert.equal(gated.status, 'succeeded');
  assert.equal(gated.skipped, 'version-unrecorded');
  assert.equal(starts, 1);
});

test('draft publication failure does not mark a verified build as failed', async () => {
  const db = fakeDb();
  const lines = [];
  const result = await publishVerifiedDesktopBuild({
    db,
    buildId: 44,
    project: 'orbit',
    projectRoot: 'C:/orbit',
    targetId: 'win',
    config,
    node: 'node-win',
    status: 'succeeded',
    versionRecordState: 'recorded',
    buildFields: { status: 'succeeded', version: '9.8.7', verify_result: 'passed' },
    logStream: { write(value) { lines.push(String(value)); } },
    startPublishDraftFn: () => ({ ok: false, error: 'This build has no artifact manifest to publish.' }),
  });

  assert.equal(result.status, 'succeeded');
  assert.equal(result.published, false);
  assert.ok(db.updates.some(update => update.values?.publish_state === 'failed'));
  assert.match(lines.join(''), /build remains successful/i);
});
