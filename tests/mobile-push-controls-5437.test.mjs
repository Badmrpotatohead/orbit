import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = process.cwd();

async function loadServiceWorker({ windowClients = [] } = {}) {
  const source = await readFile(join(root, 'orbit-mobile', 'public', 'sw.js'), 'utf8');
  const listeners = new Map();
  const notifications = [];
  const opened = [];
  const self = {
    location: { origin: 'https://orbit.example' },
    addEventListener(type, listener) { listeners.set(type, listener); },
    registration: {
      async showNotification(title, options) { notifications.push({ title, options }); },
    },
    clients: {
      async matchAll() { return windowClients; },
      async openWindow(route) { opened.push(route); },
      async claim() {},
    },
    async skipWaiting() {},
  };
  const context = vm.createContext({
    self,
    URL,
    Response,
    Set,
    Object,
    caches: {},
    fetch: async () => { throw new Error('not used by push tests'); },
    clients: self.clients,
  });
  new vm.Script(source, { filename: 'orbit-mobile/public/sw.js' }).runInContext(context);
  return { listeners, notifications, opened };
}

async function dispatchWaitUntil(listener, event) {
  let pending;
  listener({ ...event, waitUntil(value) { pending = value; } });
  assert.ok(pending && typeof pending.then === 'function', 'handler must extend the service-worker lifetime');
  await pending;
}

test('mobile Settings retains per-device push enrollment, preference, and unsupported-browser controls', async () => {
  const source = await readFile(join(root, 'orbit-mobile', 'src', 'components', 'Settings.tsx'), 'utf8');
  assert.match(source, /getStaticPushAvailability/);
  assert.match(source, /ios-not-installed/);
  assert.match(source, /Notification\.requestPermission\(\)/);
  assert.match(source, /pushManager\.subscribe/);
  assert.match(source, /api\.subscribePush/);
  assert.match(source, /api\.updatePushPreferences/);
  assert.match(source, /api\.removePushSubscription/);
  assert.match(source, /Enable notifications/);
  assert.match(source, /This device only/);
});

test('mobile API client exposes each authenticated push-control route', async () => {
  const source = await readFile(join(root, 'orbit-mobile', 'src', 'services', 'api.ts'), 'utf8');
  for (const route of [
    '/api/mobile/push/public-key',
    '/api/mobile/push/subscriptions',
    '/api/mobile/push/status?subscriptionId=',
    '/preferences',
    '/api/mobile/push/test',
  ]) {
    assert.ok(source.includes(route), `missing push API route ${route}`);
  }
});

test('service worker displays a bounded notification and rejects external navigation', async () => {
  const worker = await loadServiceWorker();
  assert.ok(worker.listeners.has('push'));
  await dispatchWaitUntil(worker.listeners.get('push'), {
    data: {
      json() {
        return {
          category: 'prompt_completed',
          title: 'Prompt complete',
          body: 'Owned work finished.',
          url: 'https://evil.example/phish',
        };
      },
    },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(worker.notifications)), [{
    title: 'Prompt complete',
    options: {
      body: 'Owned work finished.',
      icon: '/mobile/icons/icon-192.png',
      badge: '/mobile/icons/icon-192.png',
      tag: 'orbit-prompt_completed',
      data: { category: 'prompt_completed', url: '/mobile/#pipeline' },
    },
  }]);
});

test('service worker safely handles malformed push data and notification clicks', async () => {
  const navigated = [];
  let focused = 0;
  const client = {
    url: 'https://orbit.example/mobile/#settings',
    async navigate(route) { navigated.push(route); },
    async focus() { focused += 1; },
  };
  const worker = await loadServiceWorker({ windowClients: [client] });
  await dispatchWaitUntil(worker.listeners.get('push'), {
    data: { json() { throw new Error('malformed'); } },
  });
  assert.equal(worker.notifications[0].title, 'Orbit');
  assert.equal(worker.notifications[0].options.data.url, '/mobile/#settings');

  let closed = 0;
  await dispatchWaitUntil(worker.listeners.get('notificationclick'), {
    notification: {
      data: { url: 'https://evil.example/' },
      close() { closed += 1; },
    },
  });
  assert.equal(closed, 1);
  assert.deepEqual(navigated, ['/mobile/#settings']);
  assert.equal(focused, 1);
  assert.deepEqual(worker.opened, []);
});
