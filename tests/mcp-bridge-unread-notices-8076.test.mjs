import test from 'node:test';
import assert from 'node:assert/strict';

import {
  appendBridgeUnreadNotice,
  bridgeUnreadNoticesFromChannels,
  createBridgeUnreadNoticeCache,
} from '../src/mcp-bridge-unread-notices.js';

const waitingChannel = {
  id: 'channel-1',
  name: 'Release bridge',
  status: 'active',
  unread_count: 2,
  last_sender: 'reviewer',
  last_message_preview: 'Please inspect the latest result.',
};

test('an active joined channel produces an explicitly untrusted unread notice with an exact poll call', () => {
  const notices = bridgeUnreadNoticesFromChannels({ channels: [waitingChannel] });
  const result = appendBridgeUnreadNotice({ content: [{ type: 'text', text: '{"ok":true}' }] }, notices, 'orbit_status');

  assert.equal(result.content.length, 2);
  const notice = JSON.parse(result.content[1].text).bridge_unread_notice;
  assert.equal(notice.untrusted_data, true);
  assert.equal(notice.channels[0].channel, 'Release bridge');
  assert.equal(notice.channels[0].sender, 'reviewer');
  assert.equal(notice.channels[0].count, 2);
  assert.equal(notice.channels[0].preview, 'Please inspect the latest result.');
  assert.equal(notice.channels[0].read_with, 'relay_poll({ "channel_id": "channel-1" })');
});

test('relay tool results do not receive a duplicate unread notice', () => {
  const result = { content: [{ type: 'text', text: '{"messages":[]}' }] };
  const notices = bridgeUnreadNoticesFromChannels({ channels: [waitingChannel] });

  assert.equal(appendBridgeUnreadNotice(result, notices, 'relay_poll'), result);
  assert.equal(appendBridgeUnreadNotice(result, notices, 'relay_history'), result);
});

test('a successful read clears the local notice until a larger unread count arrives', async () => {
  let payload = { channels: [waitingChannel] };
  let now = 0;
  const cache = createBridgeUnreadNoticeCache({
    fetchChannels: () => payload,
    now: () => now,
    refreshIntervalMs: 15,
  });

  assert.equal(cache.refreshInBackground(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.notices().length, 1);

  cache.markChannelRead('channel-1');
  assert.deepEqual(cache.notices(), []);

  now = 15;
  assert.equal(cache.refreshInBackground(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache.notices(), []);

  payload = { channels: [{ ...waitingChannel, unread_count: 3 }] };
  now = 30;
  cache.refreshInBackground();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.notices()[0].count, 3);
});

test('background refresh is rate-limited and an unavailable Bridge does not throw into a tool result', async () => {
  let calls = 0;
  let now = 10;
  const cache = createBridgeUnreadNoticeCache({
    fetchChannels: () => {
      calls += 1;
      return Promise.reject(new Error('Bridge unavailable'));
    },
    now: () => now,
    refreshIntervalMs: 15,
  });

  assert.equal(cache.refreshInBackground(), true);
  assert.equal(cache.refreshInBackground(), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(cache.notices(), []);

  now = 25;
  assert.equal(cache.refreshInBackground(), true);
});

test('a poll that wins the first background-peek race suppresses its stale snapshot', async () => {
  const cache = createBridgeUnreadNoticeCache({
    fetchChannels: () => ({ channels: [waitingChannel] }),
  });

  cache.markChannelRead('channel-1');
  cache.refreshInBackground();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(cache.notices(), []);
});
