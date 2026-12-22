import assert from 'node:assert/strict';
import express from 'express';
import test from 'node:test';

import { mountIconAssetRoutes } from '../src/server.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function request(baseUrl, pathname) {
  const res = await fetch(new URL(pathname, baseUrl));
  const body = await res.arrayBuffer();
  return {
    res,
    bodyLength: body.byteLength,
  };
}

test('serves Discord and rocket icons from the runtime HTTP server', async (t) => {
  const app = express();
  mountIconAssetRoutes(app);
  const server = await startServer(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const discord = await request(baseUrl, '/assets/icons/discord.png');
  assert.equal(discord.res.status, 200);
  assert.equal(discord.res.headers.get('content-type'), 'image/png');
  assert.match(discord.res.headers.get('cache-control') || '', /public/);
  assert.match(discord.res.headers.get('cache-control') || '', /max-age=86400/);
  assert.ok(discord.bodyLength > 0);

  const whiteRocket = await request(baseUrl, '/assets/icons/png/orbit-rocket-white.png');
  assert.equal(whiteRocket.res.status, 200);
  assert.equal(whiteRocket.res.headers.get('content-type'), 'image/png');

  const rocket = await request(baseUrl, '/assets/icons/png/orbit-rocket.png');
  assert.equal(rocket.res.status, 200);
  assert.equal(rocket.res.headers.get('content-type'), 'image/png');
});
