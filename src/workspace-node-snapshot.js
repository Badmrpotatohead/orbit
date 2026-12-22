import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

// The existing Node MCP response cap is 1MB. Leave room for JSON, queue state,
// and both file slices; this adds no retained event store or background timer.
const MCP_RESULT_CAP = 1024 * 1024;
const EVENT_SLICE_CAP = MCP_RESULT_CAP / 4;
const FILE_SLICE_CAP = MCP_RESULT_CAP / 8;

function validOffset(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

async function insideAnyRoot(path, roots) {
  const candidate = await realpath(path);
  for (const root of roots) {
    let canonicalRoot;
    try { canonicalRoot = await realpath(root); } catch { continue; }
    const rel = relative(canonicalRoot, candidate);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel))) return candidate;
  }
  return null;
}

function completeUtf8Length(bytes) {
  let start = bytes.length - 1;
  while (start >= 0 && start >= bytes.length - 4 && (bytes[start] & 0xc0) === 0x80) start--;
  if (start < 0) return 0;
  const lead = bytes[start];
  const expected = lead < 0x80 ? 1 : lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xc2 && lead <= 0xdf ? 2 : 1;
  return start + expected > bytes.length ? start : bytes.length;
}

export async function readWorkspaceFileSlice(path, { roots = [], offset = 0, fileId = null, revision = null, resetOnRevision = false, field = 'text' } = {}) {
  if (!path) return null;
  const canonicalPath = await insideAnyRoot(path, roots);
  if (!canonicalPath) return { error: 'File is outside registered workspace output roots.' };
  const handle = await open(canonicalPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { error: 'Workspace output is not a file.' };
    const id = createHash('sha256').update(`${canonicalPath}:${stat.ino}:${stat.birthtimeMs}`).digest('hex').slice(0, 24);
    const requestedOffset = validOffset(offset);
    const revisionChanged = resetOnRevision && revision != null && Number(revision) !== stat.mtimeMs;
    const gap = (fileId != null && fileId !== id) || requestedOffset > stat.size || revisionChanged;
    const start = gap ? 0 : requestedOffset;
    const length = Math.min(FILE_SLICE_CAP, stat.size - start);
    const bytes = Buffer.alloc(length);
    const result = length ? await handle.read(bytes, 0, length, start) : { bytesRead: 0 };
    const received = bytes.subarray(0, result.bytesRead);
    const consumed = completeUtf8Length(received);
    const nextOffset = start + consumed;
    return { fileId: id, offset: start, nextOffset, size: stat.size, [field]: received.subarray(0, consumed).toString('utf8'), gap, complete: nextOffset >= stat.size, revision: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

export function workspaceSequenceSnapshot(hub, { project, afterSeq = null, instanceId = null } = {}) {
  const seq = hub.seq;
  const floorSeq = hub.floorSeq;
  const hasCursor = afterSeq != null && afterSeq !== '';
  const cursor = Number(afterSeq);
  const gap = !hasCursor || !Number.isSafeInteger(cursor) || cursor < 0 || cursor > seq
    || (instanceId != null && instanceId !== hub.instanceId)
    || cursor < floorSeq - 1;
  const events = [];
  if (!gap) {
    let bytes = 0;
    for (const event of hub.buffer) {
      if (event.seq <= cursor || (project && (event.project || event.slug) !== project)) continue;
      const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      if (bytes + eventBytes > EVENT_SLICE_CAP) {
        return { events: [], sequence: { instanceId: hub.instanceId, seq, floorSeq, gap: true, reconcile: 'reconcile:full', reason: 'response_limit' } };
      }
      bytes += eventBytes;
      events.push(event);
    }
  }
  return {
    events,
    sequence: {
      instanceId: hub.instanceId, seq, floorSeq, gap,
      reconcile: gap ? 'reconcile:full' : null,
      reason: gap ? (!hasCursor ? 'initial' : 'cursor_lost') : null,
    },
  };
}

export async function createWorkspaceNodeSnapshot({ hub, project, row = null, logPath = null, logRoots = [], diaryEntry = null, afterSeq = null, instanceId = null, logOffset = 0, logId = null, diaryOffset = 0, diaryId = null, diaryRevision = null } = {}) {
  const { events, sequence } = workspaceSequenceSnapshot(hub, { project, afterSeq, instanceId });
  let metadata = {};
  try { metadata = typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : row?.metadata || {}; }
  catch { metadata = {}; }
  const queue = row ? {
    id: row.id, project: row.project, status: row.status, promptNumber: row.prompt_number,
    model: row.model, verdict: row.verdict, branch: row.push_ref || null,
    worktree: row.expected_worktree || null,
    commit: row.commit_verified_hash || row.integrated_commit_hash || row.reported_commit_hash || null,
    startedAt: row.started_at || null, updatedAt: row.updated_at || null,
    needsInputQuestion: row.needs_input_question || null,
    originNodeId: metadata.originNodeId || metadata.sourceNodeId || null,
    originNodeLabel: metadata.originNodeLabel || metadata.sourceNode || null,
    executionNodeId: metadata.executionNodeId || null,
    executionNodeLabel: metadata.executionNodeLabel || null,
    relayPromptId: metadata.relayPromptId || null,
  } : null;
  let log = null;
  if (row && logPath) {
    try { log = await readWorkspaceFileSlice(logPath, { roots: logRoots, offset: logOffset, fileId: logId }); }
    catch (error) { log = { error: error?.message || 'Log unavailable.' }; }
  }
  let diary = null;
  if (diaryEntry?.filePath) {
    try {
      diary = await readWorkspaceFileSlice(diaryEntry.filePath, {
        roots: [diaryEntry.projectRoot], offset: diaryOffset, fileId: diaryId, revision: diaryRevision, resetOnRevision: true, field: 'html',
      });
      if (diary) diary.runId = diaryEntry.runId;
    } catch (error) { diary = { runId: diaryEntry.runId, error: error?.message || 'Diary unavailable.' }; }
  }
  return { ok: true, project, events, sequence, queue, log, diary };
}
