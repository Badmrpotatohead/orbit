/**
 * Serving a compute job's frozen artifacts (prompt #8622) — the job caller of
 * the transport-neutral chunked transfer.
 *
 * A request names a job id, an index into that job's frozen manifest and a
 * transfer id. This node resolves everything else from its own job row:
 *
 *   - the job must be completed and still within retain_until;
 *   - the authenticated sender must be the job's requester node or this node;
 *   - the index must be in the frozen manifest written by trusted packaging;
 *   - the file is resolved with lstat inside the frozen artifacts directory and
 *     refused if it (or the directory) is a link, junction, reparse point or
 *     multi-link file, or no longer has the recorded size; the bytes are read
 *     from one descriptor whose identity matches what lstat saw.
 *
 * Ack and cancel frames act only on the transfer whose authenticated sender,
 * job and transfer id all match.
 */
import { closeSync, fstatSync, lstatSync, openSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createChunkedSender, openDescriptorStream } from '../modules/chunked-transfer.js';
import { windowsReparseFlags } from './packaging.js';

const REQUEST_ID_RX = /^[A-Za-z0-9._:-]{6,200}$/;

export const JOB_ARTIFACT_ERRORS = Object.freeze({
  UNAUTHORIZED: 'unauthorized_transfer',
  NOT_READY: 'job_not_completed',
  EXPIRED: 'artifacts_expired',
  NOT_IN_MANIFEST: 'not_in_manifest',
  UNSAFE: 'unsafe_artifact',
  MISSING: 'artifact_missing',
});

function refusal(code, error) {
  return { ok: false, code, error };
}

/**
 * Pure-ish authorization and resolution. Returns {ok, fd, entry} with an open
 * descriptor the caller must stream or close, or {ok:false, code, error}.
 */
export async function resolveJobArtifact({ job, msg, sourceNodeId, localNodeId, now = Date.now(), reparseProbe = windowsReparseFlags }) {
  if (!job) return refusal(JOB_ARTIFACT_ERRORS.UNAUTHORIZED, 'This node has no record of that job.');
  if (sourceNodeId !== job.requester_node_id && sourceNodeId !== localNodeId) {
    return refusal(JOB_ARTIFACT_ERRORS.UNAUTHORIZED, 'Only the node that submitted this job can fetch its results.');
  }
  if (job.status !== 'completed') return refusal(JOB_ARTIFACT_ERRORS.NOT_READY, `The job is ${job.status}, not completed.`);
  if (!Number.isFinite(job.retain_until) || now > job.retain_until) {
    return refusal(JOB_ARTIFACT_ERRORS.EXPIRED, 'The job results are past their retention time and were deleted.');
  }
  const manifest = Array.isArray(job.artifact_manifest) ? job.artifact_manifest : [];
  const index = Number(msg.index);
  if (!Number.isInteger(index) || index < 0 || index >= manifest.length) {
    return refusal(JOB_ARTIFACT_ERRORS.NOT_IN_MANIFEST, 'That result is not in the job manifest.');
  }
  const entry = manifest[index];
  const name = String(entry?.name || '');
  if (!name || basename(name) !== name || name === '.' || name === '..' || /[\\/:]/.test(name)) {
    return refusal(JOB_ARTIFACT_ERRORS.UNSAFE, 'The manifest entry is not a plain file name.');
  }
  const dir = String(job.artifacts_dir || '');
  if (!dir) return refusal(JOB_ARTIFACT_ERRORS.MISSING, 'The job has no artifacts directory.');
  const path = join(dir, name);
  let dirStat;
  let fileStat;
  try {
    dirStat = lstatSync(dir, { bigint: true });
    fileStat = lstatSync(path, { bigint: true });
  } catch {
    return refusal(JOB_ARTIFACT_ERRORS.MISSING, `${name} is no longer on this machine.`);
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return refusal(JOB_ARTIFACT_ERRORS.UNSAFE, 'The artifacts directory is not a plain directory.');
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1n) {
    return refusal(JOB_ARTIFACT_ERRORS.UNSAFE, `${name} is a link or not a regular file.`);
  }
  if (fileStat.size !== BigInt(entry.bytes ?? -1)) return refusal(JOB_ARTIFACT_ERRORS.UNSAFE, `${name} no longer has its recorded size.`);
  const flags = await reparseProbe([dir, path]);
  if (flags.some(Boolean)) return refusal(JOB_ARTIFACT_ERRORS.UNSAFE, `${name} is a reparse point.`);
  let fd;
  try { fd = openSync(path, 'r'); } catch {
    return refusal(JOB_ARTIFACT_ERRORS.MISSING, `${name} could not be opened.`);
  }
  const opened = fstatSync(fd, { bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== fileStat.ino || opened.dev !== fileStat.dev || opened.size !== fileStat.size) {
    closeSync(fd);
    return refusal(JOB_ARTIFACT_ERRORS.UNSAFE, `${name} changed while it was opened.`);
  }
  return { ok: true, fd, entry: { index, name, bytes: Number(entry.bytes), sha512: entry.sha512 } };
}

export function createJobArtifactSource({ getJob, localNodeId, send, log = () => {}, now = () => Date.now(),
  reparseProbe = windowsReparseFlags, chunkBytes, ackWindow, ackTimeoutMs } = {}) {
  const sender = createChunkedSender({ chunkBytes, ackWindow, ackTimeoutMs, log, logPrefix: '[compute-artifacts]' });
  const keyOf = (sourceNodeId, jobId, requestId) => JSON.stringify([sourceNodeId, jobId, requestId]);

  return {
    async handleRequest(msg = {}) {
      const requestId = String(msg.requestId || '').trim();
      const jobId = String(msg.jobId || '').trim();
      const sourceNodeId = String(msg.sourceNodeId || '').trim();
      if (!REQUEST_ID_RX.test(requestId) || !jobId || !sourceNodeId) return;
      const key = keyOf(sourceNodeId, jobId, requestId);
      if (sender.has(key)) return;
      let job = null;
      try { job = getJob(jobId); } catch { job = null; }
      const resolved = await resolveJobArtifact({ job, msg, sourceNodeId, localNodeId: localNodeId(), now: now(), reparseProbe });
      const base = { jobId, requestId, index: Number(msg.index) };
      if (!resolved.ok) {
        send(sourceNodeId, { type: 'job:artifact:error', ...base, errorCode: resolved.code, error: resolved.error });
        return;
      }
      const started = sender.start(key, {
        label: `${jobId}#${resolved.entry.index}`,
        meta: { sourceNodeId, jobId },
        open: openDescriptorStream(resolved.fd),
        sendChunk: (seq, data) => send(sourceNodeId, { type: 'job:artifact:chunk', ...base, seq, data }),
        sendComplete: chunks => send(sourceNodeId, { type: 'job:artifact:complete', ...base, chunks,
          size: resolved.entry.bytes, sha512: resolved.entry.sha512, name: resolved.entry.name }),
        sendError: error => send(sourceNodeId, { type: 'job:artifact:error', ...base, errorCode: JOB_ARTIFACT_ERRORS.MISSING,
          error: `${resolved.entry.name} could not be read: ${error?.message || error}` }),
      });
      if (!started) closeSync(resolved.fd);
    },
    handleAck(msg = {}) {
      return sender.ack(keyOf(String(msg.sourceNodeId || '').trim(), String(msg.jobId || '').trim(), String(msg.requestId || '').trim()), msg.seq);
    },
    handleCancel(msg = {}) {
      const key = keyOf(String(msg.sourceNodeId || '').trim(), String(msg.jobId || '').trim(), String(msg.requestId || '').trim());
      const had = sender.has(key);
      sender.cancel(key);
      return had;
    },
    activeTransfers() {
      return sender.size();
    },
  };
}
