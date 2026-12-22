'use strict';
// Cache only static panel shell files. Tool/API responses and meeting data are never cached.
const CACHE = 'apollo-live-static-v8';
const shell = new Set(['mobile.html', 'mobile.css', 'panel.css', 'panel.js', 'mobile.js', 'manifest.webmanifest']);
const root = new URL(self.registration.scope);
const allowed = new Set([...shell].map((name) => new URL(name, root).href));
const expectedType = new Map([...allowed].map((href) => [href,
  href.endsWith('.html') ? 'text/html' : href.endsWith('.css') ? 'text/css'
    : href.endsWith('.webmanifest') ? 'json' : 'javascript']));
function staticResponse(request, response) {
  const type = response.headers?.get?.('content-type') || '';
  return response.ok && !response.redirected && type.includes(expectedType.get(request.url));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    for (const href of allowed) {
      const request = new Request(href, { credentials: 'same-origin', cache: 'reload' });
      const response = await fetch(request);
      if (!staticResponse(request, response)) throw new Error('Static shell unavailable');
      await cache.put(request, response);
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('apollo-live-static-') && key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || !allowed.has(request.url) || new URL(request.url).origin !== root.origin) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (staticResponse(request, response)) {
        const cache = await caches.open(CACHE);
        await cache.put(request, response.clone());
      }
      return response;
    } catch (error) {
      const cached = await caches.match(request, { cacheName: CACHE });
      if (cached) return cached;
      throw error;
    }
  })());
});
