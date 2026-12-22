import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../src/db-driver.js';
import { MobilePushSubscriptionStore } from '../src/mobile-push-store.js';
import { MobilePushVapidService, WEB_PUSH_VAPID_SUBJECT } from '../src/mobile-push-vapid.js';
import {
  MobilePushSender,
  validateMobilePushPayload,
} from '../src/mobile-push-send.js';
import {
  mountMobilePushRoutes,
  requireSameOriginMobilePushWrite,
} from '../src/mobile-push-routes.js';

const P256DH = 'A'.repeat(87);
const AUTH = 'B'.repeat(24);

function createStore(options = {}) {
  const db = getDatabase(':memory:');
  const store = new MobilePushSubscriptionStore({ db, ...options });
  return { db, store };
}

function registration(overrides = {}) {
  return {
    endpoint: 'https://push.example.test/device-1',
    p256dh: P256DH,
    auth: AUTH,
    ownerNode: 'node-a',
    preferences: { prompt_completed: true, diary_update: true, queue_update: false },
    ...overrides,
  };
}

function payload(category = 'prompt_completed', overrides = {}) {
  return {
    version: 1,
    category,
    title: 'Orbit update',
    body: 'A prompt completed.',
    url: '/mobile/#pipeline',
    tag: 'orbit-prompt-1',
    data: { project: 'orbit', promptId: '5425' },
    ...overrides,
  };
}

test('subscription store creates the required schema and scopes every device mutation by owner node', () => {
  const { db, store } = createStore({ maxSubscriptions: 1 });
  try {
    const created = store.register(registration());
    assert.ok(created.id);
    assert.deepEqual(created.preferences, {
      prompt_completed: true,
      diary_update: true,
      queue_update: false,
    });
    assert.equal('endpoint' in created, false);
    assert.equal('p256dh' in created, false);
    assert.equal('auth' in created, false);

    assert.equal(store.updatePreferences(created.id, 'node-b', { queue_update: true }), null);
    assert.equal(store.getOwned(created.id, 'node-a').preferences.queue_update, false);
    assert.equal(store.deleteOwned(created.id, 'node-b'), false);

    assert.throws(() => store.register(registration({ endpoint: 'https://push.example.test/device-2' })), error => {
      assert.equal(error.code, 'SUBSCRIPTION_LIMIT_REACHED');
      return true;
    });

    const columns = db.prepare('PRAGMA table_info(mobile_push_subscriptions)').all().map(row => row.name);
    assert.deepEqual(columns, [
      'id', 'endpoint', 'endpoint_hash', 'p256dh', 'auth', 'owner_node',
      'prompt_completed_enabled', 'diary_update_enabled', 'queue_update_enabled',
      'created_at', 'updated_at', 'last_success_at', 'last_error_code', 'failure_count',
    ]);
  } finally {
    db.close();
  }
});

test('sender enforces category preferences in its database query and removes permanent failures', async () => {
  const { db, store } = createStore();
  try {
    const enabled = store.register(registration());
    store.register(registration({
      endpoint: 'https://push.example.test/device-2',
      preferences: { prompt_completed: false, diary_update: true, queue_update: false },
    }));
    const sentEndpoints = [];
    const webPushClient = {
      setVapidDetails(subject, publicKey, privateKey) {
        assert.equal(subject, WEB_PUSH_VAPID_SUBJECT);
        assert.equal(publicKey, 'public-key-value'.repeat(3));
        assert.equal(privateKey, 'private-key-value'.repeat(3));
      },
      async sendNotification(subscription) {
        sentEndpoints.push(subscription.endpoint);
      },
    };
    const vapidService = {
      async getKeyPair() {
        return {
          available: true,
          publicKey: 'public-key-value'.repeat(3),
          privateKey: 'private-key-value'.repeat(3),
        };
      },
    };
    const sender = new MobilePushSender({ store, vapidService, webPushClient });
    assert.deepEqual(await sender.send('prompt_completed', payload(), { ownerNode: 'node-a' }), {
      attempted: 1,
      sent: 1,
      expiredRemoved: 0,
      failed: 0,
    });
    assert.deepEqual(sentEndpoints, ['https://push.example.test/device-1']);

    webPushClient.sendNotification = async () => {
      const error = new Error('Gone and intentionally not persisted');
      error.statusCode = 410;
      throw error;
    };
    assert.deepEqual(await sender.send('prompt_completed', payload(), { ownerNode: 'node-a', subscriptionId: enabled.id }), {
      attempted: 1,
      sent: 0,
      expiredRemoved: 1,
      failed: 0,
    });
    assert.equal(store.getOwned(enabled.id, 'node-a'), null);
  } finally {
    db.close();
  }
});

test('sender records bounded failure codes without retrying temporary failures', async () => {
  const { db, store } = createStore();
  try {
    const subscription = store.register(registration());
    let attempts = 0;
    const sender = new MobilePushSender({
      store,
      vapidService: { async getKeyPair() { return { available: true, publicKey: 'P'.repeat(40), privateKey: 'K'.repeat(40) }; } },
      webPushClient: {
        setVapidDetails() {},
        async sendNotification() {
          attempts += 1;
          const error = new Error('sensitive provider response must not be stored');
          error.statusCode = 503;
          throw error;
        },
      },
    });
    assert.deepEqual(await sender.send('prompt_completed', payload(), { ownerNode: 'node-a' }), {
      attempted: 1,
      sent: 0,
      expiredRemoved: 0,
      failed: 1,
    });
    assert.equal(attempts, 1);
    const state = store.getOwned(subscription.id, 'node-a');
    assert.equal(state.lastErrorCode, 'HTTP_503');
    assert.equal(state.failureCount, 1);
  } finally {
    db.close();
  }
});

test('payload validator rejects non-allowlisted navigation and arbitrary fields', () => {
  assert.throws(() => validateMobilePushPayload(payload('prompt_completed', { url: 'https://evil.example/' })), /not allowlisted/);
  assert.throws(() => validateMobilePushPayload({ ...payload(), privateKey: 'nope' }), /Unknown push payload field/);
  assert.throws(() => validateMobilePushPayload(payload('prompt_completed', { data: { project: 'orbit', promptId: 1, extra: true } })), /Unknown push data field/);
});

test('VAPID creation is single-flight and always returns the persisted pair', async () => {
  let generated = 0;
  let persisted = null;
  const service = new MobilePushVapidService({
    webPushClient: {
      generateVAPIDKeys() {
        generated += 1;
        return { publicKey: 'generated-public'.repeat(3), privateKey: 'generated-private'.repeat(3) };
      },
    },
    async getOrCreateRecord(_service, factory) {
      await new Promise(resolve => setTimeout(resolve, 5));
      if (!persisted) {
        const created = factory();
        persisted = { key: created.key, ...created.metadata };
      }
      return { created: generated === 1, record: { ...persisted } };
    },
  });
  const [first, second] = await Promise.all([service.getKeyPair(), service.getKeyPair()]);
  assert.equal(generated, 1);
  assert.deepEqual(first, second);
  assert.equal(first.privateKey, persisted.privateKey);
  assert.equal(persisted.key, persisted.publicKey, 'generic vault key access exposes only the public key');
});

test('all push routes have explicit auth and write middleware blocks cross-origin requests', () => {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'patch', 'delete']) {
    app[method] = (path, ...handlers) => routes.push({ method, path, handlers });
  }
  const requireAuth = (_req, _res, next) => next();
  const fakeStore = {};
  mountMobilePushRoutes(app, {
    requireAuth,
    ownerNode: 'node-a',
    store: fakeStore,
    vapidService: {},
    sender: {},
  });
  assert.equal(routes.length, 6);
  assert.ok(routes.every(route => route.handlers[0] === requireAuth));
  assert.ok(routes.filter(route => route.method !== 'get').every(route => route.handlers[1] === requireSameOriginMobilePushWrite));

  let statusCode = null;
  let responseBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { responseBody = body; return this; },
  };
  requireSameOriginMobilePushWrite({
    protocol: 'https',
    headers: { origin: 'https://evil.example', host: 'orbit.example' },
  }, res, () => assert.fail('cross-origin request must not continue'));
  assert.equal(statusCode, 403);
  assert.equal(responseBody.code, 'CROSS_ORIGIN_WRITE');
});

test('push write middleware accepts the managed HTTPS tunnel when its local hop is HTTP', () => {
  let continued = false;
  requireSameOriginMobilePushWrite({
    protocol: 'http',
    headers: {
      origin: 'https://node-a.orbit.sivants.com',
      host: 'node-a.orbit.sivants.com',
    },
  }, {}, () => { continued = true; });
  assert.equal(continued, true);
});

test('push write middleware accepts a cross-site Fetch Metadata value for the same managed tunnel', () => {
  let continued = false;
  requireSameOriginMobilePushWrite({
    protocol: 'http',
    headers: {
      'sec-fetch-site': 'cross-site',
      origin: 'https://node-a.orbit.sivants.com',
      host: 'node-a.orbit.sivants.com',
    },
  }, {}, () => { continued = true; });
  assert.equal(continued, true);
});

test('push write middleware logs cross-site Fetch Metadata rejections', () => {
  let statusCode = null;
  let responseBody = null;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    const res = {
      status(code) { statusCode = code; return this; },
      json(body) { responseBody = body; return this; },
    };
    requireSameOriginMobilePushWrite({
      protocol: 'https',
      headers: {
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.example',
        host: 'node-a.orbit.sivants.com',
      },
    }, res, () => assert.fail('cross-origin request must not continue'));
    assert.equal(statusCode, 403);
    assert.equal(responseBody.code, 'CROSS_ORIGIN_WRITE');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], '[mobile-push] rejected cross-origin write');
    assert.equal(warnings[0][1].fetchSite, 'cross-site');
  } finally {
    console.warn = originalWarn;
  }
});

test('push write middleware still rejects a different managed tunnel host', () => {
  let statusCode = null;
  let responseBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { responseBody = body; return this; },
  };
  requireSameOriginMobilePushWrite({
    protocol: 'http',
    headers: {
      origin: 'https://other-node.orbit.sivants.com',
      host: 'node-a.orbit.sivants.com',
    },
  }, res, () => assert.fail('cross-origin request must not continue'));
  assert.equal(statusCode, 403);
  assert.equal(responseBody.code, 'CROSS_ORIGIN_WRITE');
});
