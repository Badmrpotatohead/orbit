#!/usr/bin/env node

import { WebSocket } from 'ws';

const portArg = process.argv.find((arg) => arg.startsWith('--port='));
const port = Number(portArg?.slice('--port='.length) || 9223);

const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
  signal: AbortSignal.timeout(2_000),
});
if (!response.ok) throw new Error(`CDP target list returned HTTP ${response.status}`);

const targets = await response.json();
const dashboardTargets = targets.filter((entry) => (
  /^https?:\/\/(?:127\.0\.0\.1|localhost):4853\//.test(entry.url)
));
const target = dashboardTargets.find((entry) => /[?&]_t=/.test(entry.url)) || dashboardTargets[0];
if (!target?.webSocketDebuggerUrl) {
  throw new Error(`No Orbit dashboard renderer is available on CDP port ${port}`);
}

const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.once('open', resolve);
  socket.once('error', reject);
});

const result = await new Promise((resolve, reject) => {
  const id = 1;
  const timer = setTimeout(() => reject(new Error('CDP Runtime.evaluate timed out')), 5_000);
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.id !== id) return;
    clearTimeout(timer);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  socket.send(JSON.stringify({
    id,
    method: 'Runtime.evaluate',
    params: {
      returnByValue: true,
      expression: `(() => {
        const navigation = performance.getEntriesByType('navigation')[0];
        const paints = Object.fromEntries(
          performance.getEntriesByType('paint').map((entry) => [entry.name, entry.startTime]),
        );
        return {
          url: location.href,
          readyState: document.readyState,
          responseStartMs: navigation?.responseStart ?? null,
          domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? null,
          loadEventEndMs: navigation?.loadEventEnd ?? null,
          firstPaintMs: paints['first-paint'] ?? null,
          firstContentfulPaintMs: paints['first-contentful-paint'] ?? null,
        };
      })()`,
    },
  }));
});

socket.close();
console.log(JSON.stringify(result.result.value));
