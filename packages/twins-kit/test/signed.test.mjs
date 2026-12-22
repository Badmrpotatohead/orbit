import '../register.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { defineSignedTwin, startReachTwin } from '../index.mjs';

test('signed twin rejects a bad signature and signs the exact reply it sends', async t => {
  const mac = text => createHmac('sha256', 'fixture').update(text).digest('hex');
  const twin = await defineSignedTwin({ secret: 'fixture' });
  t.after(twin.close);
  const call = signature => fetch(twin.url + '/order', {
    method: 'POST', headers: { 'x-twin-signature': signature }, body: 'order',
  });
  assert.equal((await call('invalid')).status, 401);
  const signature = mac('POST\n/order\norder');
  const accepted = await call(signature);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('x-twin-signature'), mac('POST\n/order\n200\n' + await accepted.text()));
  twin.setMode('reject');
  assert.equal((await call(signature)).status, 401);
  twin.setMode('down');
  assert.equal((await call(signature)).status, 503);
  assert.equal(twin.calls.length, 4);
  assert.equal(twin.rejected.length, 2);
});

test('Reach delivers only the request signed for its organization and body', async t => {
  const reach = await startReachTwin({ org: 'fixture' });
  t.after(reach.close);
  const path = '/api/internal/book/waitlist-offer-email';
  const body = JSON.stringify({ orgId: 'org', deliveryId: 'lesson-offer' });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = createHash('sha256').update(body).digest('hex');
  const message = ['book-to-reach-waitlist-email/v1', 'POST', path, 'org', timestamp, digest].join('\n');
  const signature = 'v1=' + createHmac('sha256', 'fixture').update(message).digest('hex');
  const send = payload => fetch(reach.url + path, { method: 'POST', body: payload, headers: {
    'x-studioanchor-book-org': 'org', 'x-studioanchor-book-timestamp': timestamp,
    'x-studioanchor-book-signature': signature,
  } });
  assert.equal((await send(body + ' ')).status, 401);
  assert.deepEqual(reach.emails, []);
  assert.deepEqual(reach.rejected, ['signature']);
  assert.equal((await send(body)).status, 200);
  assert.deepEqual(reach.emails, [JSON.parse(body)]);
});
