import assert from 'node:assert/strict';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  acceptsGzipEncoding,
  buildTunnelResponseHeaders,
  createTunnelResponseBodyStream,
  shouldGzipTunnelResponse,
} from '../src/relay-client.js';

const gunzipAsync = promisify(gunzip);

test('tunnel compression honors gzip quality and wildcard rules', () => {
  assert.equal(acceptsGzipEncoding({ 'Accept-Encoding': 'br, gzip' }), true);
  assert.equal(acceptsGzipEncoding({ 'accept-encoding': 'gzip;q=0, *;q=1' }), false);
  assert.equal(acceptsGzipEncoding({ 'accept-encoding': 'gzip;q=0.5' }), true);
  assert.equal(acceptsGzipEncoding({ 'accept-encoding': 'br' }), false);
});

test('tunnel compression is limited to eligible text responses', () => {
  const requestHeaders = { 'accept-encoding': 'br, gzip' };
  assert.equal(shouldGzipTunnelResponse({
    requestHeaders,
    responseHeaders: { 'content-type': 'text/html; charset=utf-8' },
    method: 'GET',
    status: 200,
  }), true);
  assert.equal(shouldGzipTunnelResponse({
    requestHeaders,
    responseHeaders: { 'content-type': 'application/json' },
    method: 'GET',
    status: 200,
  }), true);
  assert.equal(shouldGzipTunnelResponse({
    requestHeaders,
    responseHeaders: { 'content-type': 'image/svg+xml' },
    method: 'GET',
    status: 200,
  }), false);
  assert.equal(shouldGzipTunnelResponse({
    requestHeaders: { 'accept-encoding': 'gzip;q=0' },
    responseHeaders: { 'content-type': 'text/html' },
    method: 'GET',
    status: 200,
  }), false);
});

test('compressed tunnel headers remove stale length and advertise the encoding', () => {
  const headers = buildTunnelResponseHeaders({
    'content-type': 'text/html',
    'content-length': '1234',
    vary: 'Origin',
  }, { compressed: true });
  assert.equal(headers['content-length'], undefined);
  assert.equal(headers['content-encoding'], 'gzip');
  assert.equal(headers.vary, 'Origin, Accept-Encoding');
});

test('tunnel response body is gzip-compressed as a stream', async () => {
  const source = Readable.from(['dashboard '.repeat(1000)]);
  const compressed = createTunnelResponseBodyStream(source, { compressed: true });
  const chunks = [];
  for await (const chunk of compressed) chunks.push(chunk);
  const body = await gunzipAsync(Buffer.concat(chunks));
  assert.equal(body.toString(), 'dashboard '.repeat(1000));
});
