import { localServiceUrl } from './local-origin.js';
import { MEDIA_MAX_PARALLEL } from './benchmark-schema.js';
import { randomUUID } from 'node:crypto';
import { exactGenerationIdentifiers } from './benchmark-media-cost.js';

let active = 0;
const waiting = [];
let uncertainGeneration = false;

async function acquire() {
  if (active >= MEDIA_MAX_PARALLEL) await new Promise((resolve) => waiting.push(resolve));
  else active++;
  return () => { const next = waiting.shift(); if (next) next(); else active--; };
}

/** Read only this POST's SSE response. No subscription to the mirrored bus. */
export async function callGenerator({ provider, model, media, outputDir, projectId,
  baseUrl, fetchImpl = fetch, timeoutMs = 120_000, isCancelled = () => false,
  onProgress = () => {},
} = {}) {
  const release = await acquire();
  const controller = new AbortController();
  let timer;
  let reader;
  let submitted = false;
  let ended = false;
  const requestId = randomUUID();
  const identifiers = new Set([requestId]);
  try {
    if (isCancelled()) throw new Error('media run cancelled');
    if (uncertainGeneration) throw new Error('Image Studio generation state is uncertain after an interrupted stream; media launches are blocked until service state is reconciled');
    if (!outputDir) throw new Error('media outputDir is required');
    timer = setTimeout(() => controller.abort(new Error('media generation timed out')), timeoutMs);
    const endpoint = media.mediaKind === 'video' ? '/api/generate-video' : '/api/generate';
    submitted = true;
    const response = await fetchImpl(baseUrl ? new URL(endpoint, baseUrl) : localServiceUrl(4854, endpoint), {
      method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: media.mediaKind === 'video' && provider === 'fal' ? model : provider, model, prompt: media.prompt, aspectRatio: media.aspectRatio,
        size: `${media.resolution.width}x${media.resolution.height}`,
        resolution: media.generatorResolution, duration: media.durationSec,
        variationCount: 1, outputDir, projectId,
        // This is the exact cross-system key used for later reconciliation.
        // Image Studio may additionally return its own generationId in SSE.
        requestId, idempotencyKey: requestId }),
    });
    if (!response.ok) { ended = true; throw new Error(`Image Studio HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`); }
    if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('Image Studio did not return an SSE stream');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done = false;
    let failure = null;
    const paths = new Set();
    const consume = (frame) => {
      const lines = frame.split('\n');
      const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data) return;
      const event = JSON.parse(data);
      exactGenerationIdentifiers(event, identifiers);
      const type = event.type || lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
      if (['error', 'item-error', 'error-global', 'cancelled'].includes(type)) failure = String(event.error || event.message || type).slice(0, 2000);
      if (type === 'done') {
        if (done) failure = 'duplicate done event';
        done = true;
        const results = Array.isArray(event.results) ? event.results : (event.filePath ? [event] : []);
        if (results.length !== 1) failure = 'media run must produce exactly one artifact';
        for (const item of results) if (typeof item.filePath === 'string') paths.add(item.filePath);
      }
      if (type === 'item-done' && typeof event.filePath === 'string') paths.add(event.filePath);
      if (!isCancelled()) {
        try { onProgress({ type: String(type || 'progress').slice(0, 80), message: String(event.message || '').slice(0, 500), progress: Number.isFinite(event.progress) ? event.progress : null }); } catch { /* display only */ }
      }
    };
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) { ended = true; buffer += decoder.decode(); break; }
      buffer += decoder.decode(chunk.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      if (buffer.length > 256 * 1024) throw new Error('media SSE frame exceeds limit');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        consume(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
      }
    }
    if (buffer.trim()) consume(buffer);
    if (isCancelled()) throw new Error('media run cancelled; late artifacts discarded');
    if (failure) throw new Error(failure);
    if (!done) throw new Error('media stream closed without done');
    if (paths.size !== 1) throw new Error('media run must produce exactly one artifact');
    return { ok: true, filePath: [...paths][0], submitted, requestId, identifiers: [...identifiers], diagnostics: { done: true, artifactCount: 1 } };
  } catch (err) {
    // An aborted POST does not prove that the provider stopped generating.
    if (submitted && !ended) uncertainGeneration = true;
    return { ok: false, error: String(controller.signal.aborted ? 'media generation timed out' : err.message).slice(0, 2000), submitted, requestId, identifiers: [...identifiers], diagnostics: { done: false } };
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => {});
    release();
  }
}
