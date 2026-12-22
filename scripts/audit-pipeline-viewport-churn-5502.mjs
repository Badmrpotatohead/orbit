#!/usr/bin/env node
// Prompt #5502 — read-only live queue/SSE churn capture for the viewport audit.
// This does not open or automate the dashboard. It records event and poll deltas
// that can be correlated with the renderer-side viewport probe.

const baseUrl = String(process.env.ORBIT_AUDIT_BASE_URL || 'http://127.0.0.1:4853').replace(/\/$/, '');
const durationMs = Math.max(10_000, Number.parseInt(process.argv[2] || '180000', 10) || 180_000);
const pollMs = Math.max(1_000, Number.parseInt(process.argv[3] || '5000', 10) || 5_000);
const startedAt = performance.now();
const abortController = new AbortController();
const result = {
  durationMs,
  pollMs,
  polls: [],
  sseEvents: [],
  itemTransitions: [],
  labelWidthCandidates: [],
  errors: [],
};

let previousItems = new Map();

function elapsedMs() {
  return Math.round(performance.now() - startedAt);
}

function itemKey(item) {
  return String(item?.queueRowId ?? item?.queue_row_id ?? item?.id ?? `${item?.project || ''}:${item?.promptNumber || ''}`);
}

function widthFields(item) {
  return {
    status: String(item?.status || ''),
    verdict: String(item?.verdict || ''),
    model: String(item?.model || item?.resolvedModel || ''),
    provider: String(item?.provider || item?.resolvedProvider || ''),
    complexity: String(item?.complexity || ''),
    project: String(item?.projectName || item?.project || ''),
  };
}

async function pollQueue() {
  try {
    const response = await fetch(`${baseUrl}/queue/all`, { signal: abortController.signal });
    if (!response.ok) throw new Error(`queue poll ${response.status}`);
    const payload = await response.json();
    const items = Array.isArray(payload) ? payload : (payload.items || []);
    const nextItems = new Map(items.map(item => [itemKey(item), item]));
    const statusCounts = {};
    for (const item of items) statusCounts[item.status || 'unknown'] = (statusCounts[item.status || 'unknown'] || 0) + 1;
    const changed = [];
    for (const [key, item] of nextItems) {
      const previous = previousItems.get(key);
      if (!previous) {
        changed.push({ key, change: 'added', status: item.status || null });
        continue;
      }
      const beforeWidth = widthFields(previous);
      const afterWidth = widthFields(item);
      if (JSON.stringify(beforeWidth) !== JSON.stringify(afterWidth)) {
        const fields = Object.keys(afterWidth).filter(field => beforeWidth[field] !== afterWidth[field]);
        changed.push({ key, change: 'fields', fields, status: item.status || null });
        result.labelWidthCandidates.push({
          offsetMs: elapsedMs(),
          key,
          fields: Object.fromEntries(fields.map(field => [field, {
            before: beforeWidth[field],
            after: afterWidth[field],
            charDelta: afterWidth[field].length - beforeWidth[field].length,
          }])),
        });
      }
      if (previous.status !== item.status || previous.verdict !== item.verdict) {
        result.itemTransitions.push({
          offsetMs: elapsedMs(),
          key,
          project: item.project || null,
          promptNumber: item.promptNumber || null,
          beforeStatus: previous.status || null,
          afterStatus: item.status || null,
          beforeVerdict: previous.verdict || null,
          afterVerdict: item.verdict || null,
        });
      }
    }
    for (const [key, item] of previousItems) {
      if (!nextItems.has(key)) changed.push({ key, change: 'removed', status: item.status || null });
    }
    result.polls.push({ offsetMs: elapsedMs(), itemCount: items.length, statusCounts, changed });
    previousItems = nextItems;
  } catch (error) {
    if (error?.name !== 'AbortError') result.errors.push({ offsetMs: elapsedMs(), source: 'poll', error: String(error?.message || error) });
  }
}

async function captureSse() {
  try {
    const response = await fetch(`${baseUrl}/events/stream`, {
      headers: { Accept: 'text/event-stream' },
      signal: abortController.signal,
    });
    if (!response.ok || !response.body) throw new Error(`SSE ${response.status}`);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary).replace(/\r/g, '');
        buffer = buffer.slice(boundary + 2);
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (!data) continue;
        try {
          const event = JSON.parse(data);
          result.sseEvents.push({
            offsetMs: elapsedMs(),
            type: event.type || 'message',
            project: event.project || event.slug || null,
            queueRowId: event.queueRowId || event.queue_row_id || null,
            promptNumber: event.promptNumber || event.promptNum || event.number || null,
            status: event.status || null,
          });
        } catch {
          result.sseEvents.push({ offsetMs: elapsedMs(), type: 'non-json' });
        }
      }
    }
  } catch (error) {
    if (error?.name !== 'AbortError') result.errors.push({ offsetMs: elapsedMs(), source: 'sse', error: String(error?.message || error) });
  }
}

const ssePromise = captureSse();
await pollQueue();
const pollTimer = setInterval(pollQueue, pollMs);
await new Promise(resolve => setTimeout(resolve, durationMs));
clearInterval(pollTimer);
abortController.abort();
await Promise.allSettled([ssePromise]);

const sseCounts = {};
for (const event of result.sseEvents) sseCounts[event.type] = (sseCounts[event.type] || 0) + 1;
result.summary = {
  pollCount: result.polls.length,
  sseCount: result.sseEvents.length,
  sseCounts,
  itemTransitionCount: result.itemTransitions.length,
  labelWidthCandidateCount: result.labelWidthCandidates.length,
  errorCount: result.errors.length,
};

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
