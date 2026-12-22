import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parentPort, threadId } from 'node:worker_threads';

const DEFAULT_RENAME_ATTEMPTS = 4;
const DEFAULT_RENAME_BUDGET_MS = 500;

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function elapsed(started) { return Math.round(performance.now() - started); }
function report(id, stage) { parentPort.postMessage({ id, stage }); }

async function boundedRename(tmpPath, filePath, options, id) {
  const attempts = Math.max(1, Math.min(10, Number(options.renameMaxAttempts) || DEFAULT_RENAME_ATTEMPTS));
  const budgetMs = Math.max(0, Math.min(2_000, Number(options.renameBudgetMs) || DEFAULT_RENAME_BUDGET_MS));
  const started = performance.now();
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    report(id, `rename:${attempt}/${attempts}`);
    try {
      if (options.forceRenameErrorCode) {
        const forced = new Error(`forced rename failure ${options.forceRenameErrorCode}`);
        forced.code = options.forceRenameErrorCode;
        throw forced;
      }
      renameSync(tmpPath, filePath);
      return { attempts: attempt, ms: elapsed(started) };
    } catch (err) {
      lastError = err;
      if (!['EPERM', 'EBUSY'].includes(err?.code)) throw err;
      const spent = elapsed(started);
      if (attempt >= attempts || spent >= budgetMs) break;
      await delay(Math.min(25 * (2 ** (attempt - 1)), Math.max(0, budgetMs - spent)));
    }
  }
  const err = new Error(`atomic rename abandoned after ${elapsed(started)}ms/${attempts} attempts: ${lastError?.message || 'locked'}`);
  err.code = lastError?.code || 'ERENAMECAP';
  throw err;
}

async function handleWrite({ id, filePath, tmpPath, payload, options = {} }) {
  mkdirSync(dirname(filePath), { recursive: true });
  let stage = 'stringify';
  const stageMs = {};
  try {
    report(id, stage);
    let started = performance.now();
    const json = JSON.stringify(payload);
    stageMs.stringify = elapsed(started);

    stage = 'write';
    report(id, stage);
    started = performance.now();
    writeFileSync(tmpPath, json, 'utf8');
    stageMs.write = elapsed(started);

    stage = 'rename';
    report(id, stage);
    if (options.delayBeforeRenameMs > 0) await delay(options.delayBeforeRenameMs);
    const renamed = await boundedRename(tmpPath, filePath, options, id);
    stageMs.rename = renamed.ms;
    const st = statSync(filePath);
    return { ok: true, op: 'write', threadId, bytes: Buffer.byteLength(json, 'utf8'), mtimeMs: st.mtimeMs, stageMs, renameAttempts: renamed.attempts };
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* best-effort */ }
    err.stage = stage;
    throw err;
  }
}

function handleRead({ id, filePath }) {
  report(id, 'read');
  const text = readFileSync(filePath, 'utf8');
  const payload = JSON.parse(text);
  const st = statSync(filePath);
  return { ok: true, op: 'read', threadId, payload, bytes: Buffer.byteLength(text, 'utf8'), mtimeMs: st.mtimeMs };
}

parentPort.on('message', async (message) => {
  try {
    const result = message.op === 'write' ? await handleWrite(message) : handleRead(message);
    parentPort.postMessage({ id: message.id, result });
  } catch (err) {
    parentPort.postMessage({ id: message.id, error: { name: err?.name || 'Error', message: err?.message || String(err), code: err?.code || null, stage: err?.stage || null } });
  }
});
