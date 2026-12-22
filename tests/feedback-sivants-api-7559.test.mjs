import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { mountDeployRoutes } from '../src/routes/deploy.js';

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

async function startFeedbackServer({ jwt = 'test-jwt', feedbackFetch, readRecentFeedbackLog } = {}) {
  const queueDir = mkdtempSync(resolve('.orbit/tmp/feedback-sivants-api-'));
  const app = express();
  mountDeployRoutes({
    app,
    config: {},
    pkg: { version: '1.2.3' },
    requireLocalhost: (_req, _res, next) => next(),
    callSivants: async () => ({}),
    resolveSivantsJwt: async () => jwt,
    resolveGoogleApiKey: async () => null,
    saveDeployServiceConfigIfMissing: () => {},
    feedbackFetch,
    feedbackQueueDir: queueDir,
    readRecentFeedbackLog,
  });
  const server = await new Promise((resolveServer) => {
    const instance = app.listen(0, '127.0.0.1', () => resolveServer(instance));
  });
  return { queueDir, server, url: `http://127.0.0.1:${server.address().port}` };
}

async function stopFeedbackServer({ queueDir, server }) {
  await new Promise((resolveClose) => server.close(resolveClose));
  rmSync(queueDir, { recursive: true, force: true });
}

async function sendReport(url) {
  return fetch(`${url}/api/feedback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'bug',
      title: 'Report title',
      description: 'Report description',
      email: 'tester@example.test',
      screenshotBase64: 'aW1hZ2U=',
      includeRecentLog: true,
    }),
  });
}

test('signed-in feedback sends the Sivants JWT and returns the issue URL', async () => {
  const requests = [];
  const fixture = await startFeedbackServer({
    feedbackFetch: async (url, options) => {
      requests.push({ url, options });
      return response(200, { issueUrl: 'https://github.com/Sivants/orbit/issues/260' });
    },
    readRecentFeedbackLog: async () => ({ found: true, content: 'redacted recent log\n' }),
  });
  try {
    const result = await (await sendReport(fixture.url)).json();
    assert.deepEqual(result, { success: true, issueUrl: 'https://github.com/Sivants/orbit/issues/260' });
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/orbit\/feedback$/);
    assert.equal(requests[0].options.headers.Authorization, 'Bearer test-jwt');
    const body = JSON.parse(requests[0].options.body);
    const { timestamp, ...payload } = body;
    assert.match(timestamp, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(payload, {
      type: 'bug',
      title: 'Report title',
      description: 'Report description',
      email: 'tester@example.test',
      version: '1.2.3',
      platform: process.platform,
      screenshotBase64: 'aW1hZ2U=',
      recentLog: 'redacted recent log\n',
    });
  } finally {
    await stopFeedbackServer(fixture);
  }
});

test('not-signed-in feedback is saved locally with the sign-in message', async () => {
  const fixture = await startFeedbackServer({
    jwt: null,
    feedbackFetch: async () => assert.fail('must not call API without a JWT'),
    readRecentFeedbackLog: async () => ({ found: false, content: '' }),
  });
  try {
    const result = await (await sendReport(fixture.url)).json();
    assert.deepEqual(result, {
      success: false,
      savedLocally: true,
      message: 'Sign in to send reports; this one was saved on your computer.',
    });
    assert.match(readFileSync(join(fixture.queueDir, 'feedback-queue.jsonl'), 'utf8'), /Report title/);
  } finally {
    await stopFeedbackServer(fixture);
  }
});

test('a Sivants API failure is saved locally', async () => {
  const fixture = await startFeedbackServer({
    feedbackFetch: async () => response(500, {}),
    readRecentFeedbackLog: async () => ({ found: false, content: '' }),
  });
  try {
    const result = await (await sendReport(fixture.url)).json();
    assert.deepEqual(result, {
      success: false,
      savedLocally: true,
      message: 'Could not send your report; it was saved on your computer.',
    });
    assert.match(readFileSync(join(fixture.queueDir, 'feedback-queue.jsonl'), 'utf8'), /Report title/);
  } finally {
    await stopFeedbackServer(fixture);
  }
});

test('an unavailable Sivants API is saved locally', async () => {
  const fixture = await startFeedbackServer({
    feedbackFetch: async () => { throw new Error('network unavailable'); },
    readRecentFeedbackLog: async () => ({ found: false, content: '' }),
  });
  try {
    const result = await (await sendReport(fixture.url)).json();
    assert.equal(result.savedLocally, true);
    assert.equal(result.message, 'Could not send your report; it was saved on your computer.');
    assert.match(readFileSync(join(fixture.queueDir, 'feedback-queue.jsonl'), 'utf8'), /Report title/);
  } finally {
    await stopFeedbackServer(fixture);
  }
});
