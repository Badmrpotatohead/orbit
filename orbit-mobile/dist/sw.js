// Orbit Mobile - Service Worker
// build: 2026-12-04T22:53:30.789Z
const CACHE = 'orbit-mobile-v10';
let takeoverOnActivate = false;
const VERSION_KEY = '/mobile/__orbit_mobile_version__';
const NOTIFICATION_ROUTES = new Set([
  '/mobile/#pipeline',
  '/mobile/#diary',
  '/mobile/#settings',
]);
const CATEGORY_ROUTES = {
  prompt_completed: '/mobile/#pipeline',
  diary_update: '/mobile/#diary',
  queue_update: '/mobile/#pipeline',
};
const STATIC = [
  '/mobile/manifest.json',
  '/mobile/icons/icon-192.png',
  '/mobile/icons/icon-512.png',
  '/mobile/fonts/material-icons.woff2',
];

async function fetchServerVersion() {
  const res = await fetch('/version', { cache: 'no-store' });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data && (data.running || data.version || data.available)
    ? String(data.running || data.version || data.available)
    : null;
}

async function readCachedVersion(cache) {
  const cached = await cache.match(VERSION_KEY);
  if (!cached) return null;
  return cached.text().catch(() => null);
}

async function writeCachedVersion(cache, version) {
  if (!version) return;
  await cache.put(VERSION_KEY, new Response(version, {
    headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
  }));
}

async function notifyClients(message) {
  const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  await Promise.all(allClients.map(client => client.postMessage(message)));
}

function safeNotificationRoute(value, fallback = '/mobile/#settings') {
  if (typeof value !== 'string') return fallback;
  try {
    const url = new URL(value, self.location.origin);
    if (url.origin !== self.location.origin || url.search) return fallback;
    const route = `${url.pathname}${url.hash}`;
    return NOTIFICATION_ROUTES.has(route) ? route : fallback;
  } catch {
    return fallback;
  }
}

function readPushPayload(event) {
  if (!event.data) return null;
  try {
    const payload = event.data.json();
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

function normalizePushPayload(event) {
  const payload = readPushPayload(event);
  const nestedData = payload && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data
    : {};
  const category = typeof payload?.category === 'string'
    ? payload.category
    : nestedData.category;
  const categoryRoute = Object.prototype.hasOwnProperty.call(CATEGORY_ROUTES, category)
    ? CATEGORY_ROUTES[category]
    : '/mobile/#settings';
  const title = typeof payload?.title === 'string' && payload.title.trim()
    ? payload.title.trim().slice(0, 120)
    : 'Orbit';
  const body = typeof payload?.body === 'string' && payload.body.trim()
    ? payload.body.trim().slice(0, 300)
    : 'You have a new Orbit update.';

  return {
    title,
    options: {
      body,
      icon: '/mobile/icons/icon-192.png',
      badge: '/mobile/icons/icon-192.png',
      tag: Object.prototype.hasOwnProperty.call(CATEGORY_ROUTES, category)
        ? `orbit-${category}`
        : 'orbit-update',
      data: {
        category: Object.prototype.hasOwnProperty.call(CATEGORY_ROUTES, category) ? category : null,
        url: safeNotificationRoute(payload?.url ?? nestedData.url, categoryRoute),
      },
    },
  };
}

async function showPushNotification(event) {
  const notification = normalizePushPayload(event);
  await self.registration.showNotification(notification.title, notification.options);
}

async function openNotificationRoute(event) {
  const route = safeNotificationRoute(event.notification?.data?.url);
  const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const existingClient = windowClients.find((client) => {
    try {
      const url = new URL(client.url);
      return url.origin === self.location.origin && url.pathname.startsWith('/mobile');
    } catch {
      return false;
    }
  });

  if (existingClient) {
    if ('navigate' in existingClient) {
      await existingClient.navigate(route).catch(() => null);
    }
    if ('focus' in existingClient) await existingClient.focus();
    return;
  }

  if (self.clients.openWindow) {
    await self.clients.openWindow(route);
  }
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(STATIC);
    const names = await caches.keys();
    // A crashing previous bundle leaves no Settings UI, so an upgrade that
    // replaces an older orbit-mobile cache must not stay waiting for a click
    // that cannot happen. Same-cache updates still wait for Settings.
    takeoverOnActivate = names.some((name) => name.startsWith('orbit-mobile-') && name !== CACHE);
    if (takeoverOnActivate) await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil(
    (async () => {
      // Delete all old caches
      const keys = await caches.keys();
      await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));

      // Also clear current cache's stale asset entries (keep only what we explicitly pre-cache)
      const cache = await caches.open(CACHE);
      const cacheKeys = await cache.keys();
      const staticSet = new Set(STATIC);
      await Promise.all(
        cacheKeys
          .filter(req => !staticSet.has(new URL(req.url).pathname) && !new URL(req.url).pathname.startsWith('/mobile/assets/'))
          .map(req => cache.delete(req))
      );

      // Version check and write
      const serverVersion = await fetchServerVersion();
      await writeCachedVersion(cache, serverVersion);
      await self.clients.claim();
      if (takeoverOnActivate) {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        await Promise.all(windows.map((client) => (
          typeof client.navigate === 'function'
            ? client.navigate(client.url).catch(() => undefined)
            : Promise.resolve()
        )));
      }
    })()
  );
});

self.addEventListener('message', e => {
  if (e.data && e.data.type === 'ORBIT_MOBILE_SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('push', event => {
  event.waitUntil(showPushNotification(event).catch(() => undefined));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(openNotificationRoute(event).catch(() => undefined));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Passthrough: anything not under /mobile scope — let browser handle normally
  if (!url.pathname.startsWith('/mobile') && url.pathname !== '/sw.js') {
    return;
  }

  // Web Share Target - Android share sheet sends POST to /share-target
  // Extract the image and forward to the Captures page for client-side compression
  if (e.request.method === 'POST' && url.pathname === '/share-target') {
    e.respondWith(
      (async () => {
        try {
          const formData = await e.request.formData();
          const images = formData.getAll('images');
          const file = images.find(f => f instanceof File);
          if (file) {
            const windowClient = await clients.openWindow('/mobile/#captures');
            await new Promise(r => setTimeout(r, 500));
            const allClients = await clients.matchAll({ type: 'window', includeUncontrolled: true });
            const target = allClients.find(c => c.url.includes('/mobile'));
            if (target) {
              target.postMessage({ type: 'SHARED_IMAGE', file });
            }
          }
        } catch { /* best-effort */ }
        return Response.redirect('/mobile/', 303);
      })()
    );
    return;
  }

  // The worker script and build identity are the update authority. Never let an
  // application cache satisfy them, or an installed PWA can be trapped forever.
  if (url.pathname === '/mobile/sw.js' || url.pathname === '/mobile/build.json') {
    e.respondWith(fetch(e.request, { cache: 'no-store' }));
    return;
  }

  if (url.pathname === '/mobile/manifest.json' || url.pathname.startsWith('/mobile/icons/')) {
    e.respondWith(
      fetch(e.request, { cache: 'reload' })
        .then(res => {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
          return res;
        })
        .catch(() => caches.match(e.request))
    );
    return;
  }

  // index.html — always network, never cache
  if (url.pathname === '/mobile' || url.pathname === '/mobile/' || url.pathname === '/mobile/index.html') {
    e.respondWith(
      fetch(e.request, { cache: 'no-store' })
        .catch(() => caches.match('/mobile/index.html'))  // offline fallback only
    );
    return;
  }

  // hashed assets — cache-first
  if (url.pathname.startsWith('/mobile/assets/')) {
    e.respondWith(
      caches.match(e.request).then(cached => {
        if (cached) return cached;
        return fetch(e.request).then(res => {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
          return res;
        });
      })
    );
    return;
  }

  // Only cache same-origin /mobile/* requests
  if (url.pathname.startsWith('/mobile')) {
    e.respondWith(
      fetch(e.request)
        .then(res => {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
          return res;
        })
        .catch(() => caches.match(e.request).then(r => r || caches.match('/mobile/index.html')))
    );
  }
});
