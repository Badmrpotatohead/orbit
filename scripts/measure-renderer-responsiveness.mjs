#!/usr/bin/env node

import { WebSocket } from 'ws';

const portArg = process.argv.find((arg) => arg.startsWith('--port='));
const durationArg = process.argv.find((arg) => arg.startsWith('--duration='));
const port = Number(portArg?.slice('--port='.length) || 9223);
const durationMs = Math.max(1_000, Number(durationArg?.slice('--duration='.length) || 30_000));

const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
  signal: AbortSignal.timeout(2_000),
});
const targets = await response.json();
const dashboardTargets = targets.filter((entry) => (
  /^https?:\/\/(?:127\.0\.0\.1|localhost):4853\//.test(entry.url)
));
const target = dashboardTargets.find((entry) => /[?&]_t=/.test(entry.url)) || dashboardTargets[0];
if (!target?.webSocketDebuggerUrl) throw new Error('No primary Orbit renderer is available');

const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.once('open', resolve);
  socket.once('error', reject);
});

const result = await new Promise((resolve, reject) => {
  const id = 1;
  const timer = setTimeout(() => reject(new Error('responsiveness measurement timed out')), durationMs + 10_000);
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
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const durationMs = ${durationMs};
        const intervalMs = 50;
        let last = performance.now();
        let maxGapMs = 0;
        let samples = 0;
        const clicks = [];
        const timer = setInterval(() => {
          const current = performance.now();
          maxGapMs = Math.max(maxGapMs, current - last);
          last = current;
          samples += 1;
        }, intervalMs);
        const click = (selector) => {
          const element = document.querySelector(selector);
          if (!element) return false;
          element.click();
          clicks.push(selector);
          return true;
        };
        click('#sidebar-global-activity-btn');
        await new Promise(resolve => setTimeout(resolve, 750));
        click('#coord-mode-btn-mc');
        await new Promise(resolve => setTimeout(resolve, Math.max(0, durationMs - 750)));
        clearInterval(timer);
        return { durationMs, intervalMs, samples, maxGapMs, clicks };
      })()`,
    },
  }));
});

socket.close();
console.log(JSON.stringify(result.result.value));
