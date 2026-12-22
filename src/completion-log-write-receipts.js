import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const RECEIPT_SCHEMA_VERSION = 1;
const RECEIPT_FILE = 'completion-log-write-receipts.json';

export function completionLogContentHash(content) {
  return createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');
}

function normalizeRelativePath(projectRoot, filePath) {
  return relative(resolve(projectRoot), resolve(filePath)).replace(/\\/g, '/');
}

function receiptPath(projectRoot) {
  return join(resolve(projectRoot), '.orbit', RECEIPT_FILE);
}

function readStore(projectRoot) {
  const path = receiptPath(projectRoot);
  if (!existsSync(path)) return { schemaVersion: RECEIPT_SCHEMA_VERSION, files: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed?.schemaVersion !== RECEIPT_SCHEMA_VERSION || !parsed?.files || typeof parsed.files !== 'object') {
      return { schemaVersion: RECEIPT_SCHEMA_VERSION, files: {} };
    }
    return parsed;
  } catch {
    return { schemaVersion: RECEIPT_SCHEMA_VERSION, files: {} };
  }
}

function writeStore(projectRoot, store) {
  const path = receiptPath(projectRoot);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd = null;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temporary, path);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    try { unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}

export function completionLogReceiptActor(classification, explicitActor = null) {
  if (explicitActor === 'operator' || explicitActor === 'orbit') return explicitActor;
  return ['user_edit', 'context_editor', 'import_export', 'mcp_tool'].includes(String(classification || ''))
    ? 'operator'
    : 'orbit';
}

export function recordCompletionLogWriteReceipt({
  projectRoot,
  filePath,
  beforeContent,
  afterContent,
  classification,
  operation,
  reason = null,
  actor = null,
} = {}) {
  const root = resolve(projectRoot);
  const relativePath = normalizeRelativePath(root, filePath);
  if (!relativePath || relativePath.startsWith('../') || relativePath === '..') {
    throw new Error(`Completion-log receipt path escaped project root: ${filePath}`);
  }
  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    receiptId: randomUUID(),
    actor: completionLogReceiptActor(classification, actor),
    writer: String(classification || 'unknown'),
    operation: String(operation || 'write'),
    reason: reason ? String(reason).slice(0, 500) : null,
    relativePath,
    beforeHash: completionLogContentHash(beforeContent),
    afterHash: completionLogContentHash(afterContent),
    writtenAt: new Date().toISOString(),
  };
  const store = readStore(root);
  store.files[relativePath] = receipt;
  writeStore(root, store);
  return receipt;
}

export function findCompletionLogWriteReceipt({ projectRoot, relativePath, afterHash } = {}) {
  const normalizedPath = String(relativePath || '').replace(/\\/g, '/');
  const receipt = readStore(projectRoot).files[normalizedPath] || null;
  if (!receipt || receipt.afterHash !== afterHash) return null;
  return receipt;
}

export const __completionLogWriteReceiptInternals = {
  RECEIPT_FILE,
  readStore,
  receiptPath,
};
