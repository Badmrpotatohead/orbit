// Orbit — readSSE idle-timeout + signal-honoring tests (audit #2334 / prompt #2344)
//
// Guards the Apollo mid-response hang fix: readSSE must bound every network
// read, surface a stall as a TimeoutError (routed to onError, never onDone),
// and honor its abort signal — instead of blocking forever.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readSSE } from './chat.js';

// A response whose reader.read() never settles on its own — simulates an
// upstream (Gemini proxy / Google streaming endpoint) that stalls mid-stream.
// cancel() resolves any pending read with { done: true }, mirroring a real
// ReadableStreamDefaultReader.
function makeStalledResponse() {
  let cancelled = false;
  let resolvePending = null;
  const reader = {
    read() {
      return new Promise((resolve) => { resolvePending = resolve; });
    },
    cancel() {
      cancelled = true;
      if (resolvePending) { resolvePending({ done: true, value: undefined }); resolvePending = null; }
      return Promise.resolve();
    },
    releaseLock() {},
  };
  return {
    body: { getReader: () => reader },
    wasCancelled: () => cancelled,
  };
}

test('readSSE idle timeout fires and throws TimeoutError when the source never yields', async () => {
  const response = makeStalledResponse();
  const lines = [];
  let thrown = null;

  const started = Date.now();
  try {
    // 100ms idle budget stands in for the 60s production default.
    await readSSE(response, (line) => { lines.push(line); }, undefined, 100);
  } catch (err) {
    thrown = err;
  }

  assert.ok(thrown, 'readSSE must throw rather than hang on a stalled source');
  assert.equal(thrown.name, 'TimeoutError');
  assert.equal(lines.length, 0, 'no SSE lines should have been emitted');
  assert.equal(response.wasCancelled(), true, 'the reader must be cancelled on timeout');
  assert.ok(Date.now() - started < 5000, 'readSSE must not hang waiting for the source');
});

test('a stalled-read TimeoutError routes to onError, never to onDone (adapter catch contract)', async () => {
  // Mirrors the catch block shared verbatim by all four streaming adapters:
  //   catch (err) { if (err.name === 'AbortError') onDone(...); else onError(err); }
  const response = makeStalledResponse();
  let onErrorArg = null;
  let onDoneCalled = false;

  try {
    await readSSE(response, () => {}, undefined, 80);
  } catch (err) {
    if (err.name === 'AbortError') onDoneCalled = true;
    else onErrorArg = err;
  }

  assert.ok(onErrorArg, 'a stall must surface through onError');
  assert.equal(onErrorArg.name, 'TimeoutError');
  assert.equal(onDoneCalled, false, 'a stall must never be treated as a clean done');
});

test('readSSE honors an already-aborted signal and returns without throwing', async () => {
  const response = makeStalledResponse();
  const ac = new AbortController();
  ac.abort();
  const lines = [];

  // Must not hang and must not throw — the loop bails on signal.aborted.
  await readSSE(response, (line) => { lines.push(line); }, ac.signal, 5000);

  assert.equal(lines.length, 0, 'an aborted request emits no lines');
});

test('readSSE cancels the reader when the signal aborts mid-stream', async () => {
  const response = makeStalledResponse();
  const ac = new AbortController();
  const lines = [];

  const readPromise = readSSE(response, (line) => { lines.push(line); }, ac.signal, 5000);
  // Abort while readSSE is parked on reader.read().
  setTimeout(() => ac.abort(), 20);

  await readPromise;
  assert.equal(response.wasCancelled(), true, 'the abort listener must cancel the reader');
  assert.equal(lines.length, 0);
});
