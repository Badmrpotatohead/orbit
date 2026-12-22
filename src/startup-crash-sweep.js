import { promises as fs } from 'node:fs';
import { join } from 'node:path';

const MAX_RENDERER_LOG_BYTES = 1024 * 1024;

async function readTail(path, maxBytes = MAX_RENDERER_LOG_BYTES) {
  const handle = await fs.open(path, 'r');
  try {
    const stat = await handle.stat();
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, stat.size - length));
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

export async function sweepStartupCrashLogs({
  orbitDir,
  dismissedCrashesPath,
  now = Date.now(),
  yieldToLoop = () => new Promise(resolve => setImmediate(resolve)),
} = {}) {
  let dismissedIds = [];
  try { dismissedIds = JSON.parse(await fs.readFile(dismissedCrashesPath, 'utf8')); } catch { /* optional */ }
  const dismissed = new Set(Array.isArray(dismissedIds) ? dismissedIds : []);
  const loaded = [];
  let entries = [];
  try { entries = await fs.readdir(orbitDir); } catch { return loaded; }
  for (const filename of entries) {
    if (!/^crash-report-\d+\.json$/.test(filename)) continue;
    try {
      const filepath = join(orbitDir, filename);
      const report = JSON.parse(await fs.readFile(filepath, 'utf8'));
      if (!dismissed.has(report.id)) loaded.push(report);
      await fs.unlink(filepath);
    } catch { /* malformed or concurrently consumed */ }
    await yieldToLoop();
  }

  try {
    const raw = await readTail(join(orbitDir, 'renderer-crash.log'));
    const cutoff = now - (5 * 60 * 1000);
    const crashRe = /\[([^\]]+)\] RENDERER CRASH \(([^)]+)\)\nHeap:\s*([^\n]*)\nMessage:\s*([^\n]*)\nStack:\n([\s\S]*?)(?:\n─{60}\n?|$)/g;
    let match;
    while ((match = crashRe.exec(raw))) {
      const ts = Date.parse(match[1]);
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      loaded.push({
        id: `renderer-crash-${ts}-${loaded.length}`,
        type: match[2] || 'renderer-crash',
        timestamp: new Date(ts).toISOString(),
        heap: match[3] || 'unknown',
        url: null,
        error: { message: match[4] || '(no message)', stack: match[5] || '' },
      });
    }
  } catch { /* renderer log optional */ }
  return loaded;
}
