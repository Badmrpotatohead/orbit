import assert from 'node:assert/strict';
import test from 'node:test';

import { isLocalhost, isSocketLoopback } from './network.js';

function loopbackRequest({ headers = {}, ip, remoteAddress = '127.0.0.1' } = {}) {
  return { headers, ip, socket: { remoteAddress } };
}

test('isLocalhost rejects relay-tunneled loopback requests', () => {
  assert.equal(isLocalhost(loopbackRequest({ headers: { 'x-orbit-tunneled': '1' } })), false);
});

test('isLocalhost rejects forwarded loopback requests without tunnel stamping', () => {
  assert.equal(isLocalhost(loopbackRequest({ headers: { 'x-forwarded-for': '203.0.113.7' } })), false);
});

test('isLocalhost rejects Cloudflare-provenance loopback requests', () => {
  assert.equal(isLocalhost(loopbackRequest({ headers: { 'cf-connecting-ip': '203.0.113.7' } })), false);
});

test('isLocalhost rejects x-real-ip-provenance loopback requests', () => {
  assert.equal(isLocalhost(loopbackRequest({ headers: { 'x-real-ip': '203.0.113.7' } })), false);
});

test('isLocalhost allows a direct local request by req.ip', () => {
  assert.equal(isLocalhost(loopbackRequest({ ip: '127.0.0.1' })), true);
});

test('isLocalhost allows a direct local request by socket address', () => {
  assert.equal(isLocalhost(loopbackRequest({ remoteAddress: '::ffff:127.0.0.1' })), true);
});

test('isSocketLoopback ignores proxy headers', () => {
  assert.equal(isSocketLoopback(loopbackRequest({ headers: { 'x-forwarded-for': '203.0.113.7' } })), true);
});
