import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { threadId } from 'node:worker_threads';

import { projectionCacheIoStats, readProjectionCacheJson, writeProjectionCacheJson } from '../src/projection-cache-io.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'orbit-projection-cache-io-'));
}

test('projection cache worker writes JSON atomically off the main thread', async () => {
  const root = tempRoot();
  const filePath = join(root, 'orbit.json');
  try {
    const payload = { schema: 7, slug: 'orbit', entries: [{ number: '1', status: 'completed' }] };
    const result = await writeProjectionCacheJson(filePath, payload);

    assert.notEqual(result.threadId, threadId);
    assert.equal(result.op, 'write');
    assert.ok(result.stageMs.stringify >= 0);
    assert.ok(result.stageMs.write >= 0);
    assert.ok(result.stageMs.rename >= 0);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), payload);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('projection cache reuses one persistent worker across operations', async () => {
  const root = tempRoot();
  const filePath = join(root, 'orbit.json');
  try {
    const first = await writeProjectionCacheJson(filePath, { schema: 7, value: 1 });
    const generation = projectionCacheIoStats().workerGeneration;
    const second = await writeProjectionCacheJson(filePath, { schema: 7, value: 2 });
    assert.equal(first.threadId, second.threadId);
    assert.equal(projectionCacheIoStats().workerGeneration, generation);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('projection cache worker reads and parses JSON off the main thread', async () => {
  const root = tempRoot();
  const filePath = join(root, 'orbit.json');
  try {
    const payload = { schema: 7, slug: 'orbit', entries: [{ number: '2', status: 'partial' }] };
    writeFileSync(filePath, JSON.stringify(payload), 'utf8');

    const result = await readProjectionCacheJson(filePath);

    assert.notEqual(result.threadId, threadId);
    assert.equal(result.op, 'read');
    assert.deepEqual(result.payload, payload);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('projection cache worker read propagates malformed JSON errors', async () => {
  const root = tempRoot();
  const filePath = join(root, 'orbit.json');
  try {
    writeFileSync(filePath, '{not json', 'utf8');

    await assert.rejects(
      () => readProjectionCacheJson(filePath),
      /projection-cache worker read failed:/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('projection cache worker timeout cleans temp files and leaves no partial cache', async () => {
  const root = tempRoot();
  const filePath = join(root, 'orbit.json');
  try {
    await assert.rejects(
      () => writeProjectionCacheJson(
        filePath,
        { schema: 7, slug: 'orbit', entries: [{ notes: 'x'.repeat(1024) }] },
        { timeoutMs: 50, workerOptions: { delayBeforeRenameMs: 500 } },
      ),
      /timed out/,
    );

    assert.deepEqual(readdirSync(root).filter((name) => name.includes('.tmp.')), []);
    assert.deepEqual(readdirSync(root).filter((name) => name === 'orbit.json'), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('slow cache write is abandoned with its stage and preserves the prior atomic cache', async () => {
  const root = tempRoot();
  const filePath = join(root, 'orbit.json');
  const original = { schema: 7, slug: 'orbit', value: 'valid' };
  writeFileSync(filePath, JSON.stringify(original), 'utf8');
  const warnings = [];
  const priorWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await assert.rejects(
      () => writeProjectionCacheJson(filePath, { ...original, value: 'replacement' }, {
        timeoutMs: 150,
        workerOptions: { delayBeforeRenameMs: 500 },
      }),
      // The write is parked 500ms before its rename, so the 150ms budget always
      // expires first — but WHICH stage the parent names depends on how far the
      // worker got before the timer fired. Alone, this run lands on stage=rename;
      // in the full suite, measured 2026-09-17, it lands on stage=handoff. The
      // guarantee is that the abandonment names its stage, so pin that, not which.
      /timed out after 150ms \(stage=[a-z]+\)/,
    );
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), original);
    assert.ok(warnings.some(line => /abandoned at stage=[a-z]+/.test(line)));
  } finally {
    console.warn = priorWarn;
    rmSync(root, { recursive: true, force: true });
  }
});

test('EPERM rename retries are bounded and leave the prior cache valid', async () => {
  const root = tempRoot();
  const filePath = join(root, 'orbit.json');
  const original = { schema: 7, value: 'valid' };
  writeFileSync(filePath, JSON.stringify(original), 'utf8');
  try {
    const started = Date.now();
    await assert.rejects(
      () => writeProjectionCacheJson(filePath, { schema: 7, value: 'new' }, {
        timeoutMs: 1000,
        workerOptions: { forceRenameErrorCode: 'EPERM', renameMaxAttempts: 3, renameBudgetMs: 100 },
      }),
      /atomic rename abandoned.*stage=rename/,
    );
    assert.ok(Date.now() - started < 800);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
