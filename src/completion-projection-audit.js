import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultRunGit } from './worktree-run-isolation.js';
import { findCompletionLogWriteReceipt } from './completion-log-write-receipts.js';

export const COMPLETION_PROJECTION_AUDIT_SCHEMA_VERSION = 1;

const normalizePath = value => String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
const hashBytes = value => createHash('sha256').update(value).digest('hex');

function git(projectPath, args) {
  return defaultRunGit(projectPath, args, {
    trimOutput: false,
    retainFullOutput: true,
    env: { GIT_OPTIONAL_LOCKS: '0' },
  });
}

function safeTarget(projectPath, relativePath) {
  const normalized = normalizePath(relativePath);
  if (!normalized || normalized.split('/').includes('..')) throw new Error(`Unsafe completion-log path: ${relativePath}`);
  const root = resolve(projectPath);
  const absolute = resolve(root, ...normalized.split('/'));
  const comparableRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const comparableAbsolute = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  if (comparableAbsolute !== comparableRoot && !comparableAbsolute.startsWith(`${comparableRoot}${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error(`Completion-log path escapes project root: ${relativePath}`);
  }
  return { normalized, absolute };
}

function currentHash(path) {
  return existsSync(path) ? hashBytes(readFileSync(path)) : null;
}

function headHash(projectPath, relativePath) {
  const result = git(projectPath, ['show', `HEAD:${relativePath}`]);
  return result.ok ? hashBytes(Buffer.from(result.stdout, 'utf8')) : null;
}

function receiptHashes(db, project) {
  if (!db) return new Map();
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompts'").get();
  if (!table) return new Map();
  const hashes = new Map();
  const rows = db.prepare('SELECT id, metadata FROM prompts WHERE project = ? AND metadata IS NOT NULL').all(project);
  for (const row of rows) {
    let metadata;
    try { metadata = JSON.parse(row.metadata || '{}'); } catch { continue; }
    const receipt = metadata?.worktreeProjection?.receipt;
    for (const [path, hash] of Object.entries(receipt?.afterHashes || {})) {
      if (!hash) continue;
      const key = normalizePath(path);
      const owners = hashes.get(key) || [];
      owners.push({ queueRowId: Number(row.id), projectionCommit: receipt.projectionCommit || null, hash });
      hashes.set(key, owners);
    }
  }
  return hashes;
}

function terminalRecords(db, project) {
  if (!db) return [];
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_terminal_records'").get();
  if (!table) return [];
  return db.prepare(`
    SELECT identity_key, queue_row_id, prompt_number, status, semantic, commit_hash, source, revision
      FROM prompt_terminal_records WHERE project = ? ORDER BY queue_row_id, revision
  `).all(project);
}

function projectedStatusFor(content, promptNumber) {
  const escaped = String(promptNumber || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const compact = new RegExp(`^\\|\\s*#${escaped}\\s*\\|\\s*([^|]+)\\|`, 'im').exec(content);
  if (compact) return compact[1].trim();
  const block = new RegExp(`^##(?:\\s+PROMPT)?\\s+#${escaped}(?![a-z\\d~])[\\s\\S]*?(?=^##|(?![\\s\\S]))`, 'im').exec(content);
  return block?.[0].match(/^\*\*Status:\*\*\s*([^\r\n]+)/im)?.[1]?.trim() || null;
}

function semanticMismatches(records, content) {
  const negative = new Set(['failed', 'partial', 'superseded', 'cancelled']);
  const mismatches = [];
  for (const record of records) {
    const status = projectedStatusFor(content, record.prompt_number);
    if (!status) {
      mismatches.push({ type: 'missing-projection', identityKey: record.identity_key, promptNumber: record.prompt_number });
      continue;
    }
    if (negative.has(record.semantic) && /(?:✅|shipped|completed)/i.test(status)) {
      mismatches.push({
        type: 'negative-record-rendered-success',
        identityKey: record.identity_key,
        promptNumber: record.prompt_number,
        authoritativeSemantic: record.semantic,
        projectedStatus: status,
      });
    }
    if (record.semantic === 'commitless-success' && record.commit_hash && record.commit_hash !== 'none') {
      mismatches.push({ type: 'commitless-record-has-commit', identityKey: record.identity_key, commit: record.commit_hash });
    }
  }
  return mismatches;
}

export function auditCompletionProjection({
  db = null,
  project,
  projectPath,
  logRelativePath = 'COMPLETION_LOG.md',
} = {}) {
  if (!project || !projectPath) throw new Error('project and projectPath are required');
  const main = safeTarget(projectPath, logRelativePath);
  const archive = safeTarget(projectPath, logRelativePath.replace(/\.md$/i, '.archive.md'));
  const targets = [main, archive];
  const status = git(projectPath, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...targets.map(item => item.normalized),
  ]);
  if (!status.ok) throw new Error(`Git status failed: ${status.stderr || status.status}`);
  const dirtyText = String(status.stdout || '');
  const receipts = receiptHashes(db, project);
  const files = targets.map(target => {
    const workingHash = currentHash(target.absolute);
    const committedHash = headHash(projectPath, target.normalized);
    const owners = (receipts.get(target.normalized) || []).filter(receipt => receipt.hash === workingHash);
    const writeReceipt = findCompletionLogWriteReceipt({
      projectRoot: projectPath,
      relativePath: target.normalized,
      afterHash: workingHash,
    });
    if (writeReceipt?.actor === 'orbit') owners.push(writeReceipt);
    const dirty = dirtyText.includes(target.normalized) || dirtyText.includes(target.normalized.replace(/\//g, '\\'));
    const ownership = !dirty
      ? 'clean'
      : (owners.length
          ? 'orbit-owned-exact-bytes'
          : (writeReceipt?.actor === 'operator' ? 'operator-owned-exact-bytes' : 'unattributed-residue'));
    return {
      path: target.normalized,
      dirty,
      workingHash,
      headHash: committedHash,
      ownership,
      receipts: owners,
    };
  });
  const content = targets.map(target => existsSync(target.absolute) ? readFileSync(target.absolute, 'utf8') : '').join('\n');
  const records = terminalRecords(db, project);
  return {
    schemaVersion: COMPLETION_PROJECTION_AUDIT_SCHEMA_VERSION,
    mode: 'dry-run',
    mutationPerformed: false,
    project,
    projectPath: resolve(projectPath),
    files,
    semanticMismatches: semanticMismatches(records, content),
    authoritativeRecordCount: records.length,
    safeToProject: files.every(file => !file.dirty || file.ownership === 'orbit-owned-exact-bytes'),
  };
}
