import fs from 'node:fs';
import { parseCompletionReport } from './completion-log.js';
import { normalizeCompletionReport } from './completion-report-ingestion.js';
import { MAX_RUN_REPORT_BYTES, publishRunReport, readRunReport } from './run-report-file.js';
import { registeredOwnershipProcessProof } from './ownership-grant-comparator.js';

// Registration binds a process to the attempt file even after terminal cleanup
// has cleared prompts.owner_pid/run_token. Neither missing fields nor PID alone
// establish that link.
export function deliveredReportOwnershipProof(row, owner, delivered) {
  const proof = registeredOwnershipProcessProof(owner);
  if (!proof || !delivered?.ok || row?.cancelled_by_user) return null;
  const { grant } = proof;
  const identity = delivered.identity;
  let canonical;
  try { canonical = (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata)?.canonicalRunIdentity; }
  catch { return null; }
  if (canonical && (canonical.project !== grant.project || Number(canonical.queueRowId) !== grant.queueRowId
      || canonical.launchAttemptId !== grant.launchAttemptId || canonical.runToken !== grant.runToken)) return null;
  if (grant.queueRowId !== Number(row.id) || grant.project !== row.project
      || grant.launchAttemptId !== row.launch_attempt_id
      || grant.runToken !== identity.runToken
      || (row.owner_pid != null && Number(row.owner_pid) !== grant.pid)
      || (row.owner_session_id && row.owner_session_id !== grant.sessionId)) return null;
  // #8009 — absence was already established by the process ownership authority.
  // Re-probing a recycled numeric PID cannot revoke that fact. A generic release
  // or an inconclusive inspection is not death evidence; this specific reason is
  // written only after a positive DEAD observation and cleared on registration.
  return { ...proof, processAbsentObserved: owner.ownership_state === 'released'
    && owner.termination_reason === 'observed_gone_without_signal_evidence' };
}

export function reportDeliveryFromRow(row) {
  try { return (typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : row?.metadata)?.reportDelivery || null; }
  catch { return null; }
}

// The delivered attempt file is the runner's terminal commit point.  It must be
// readable after a process has exited or a row has been parked, when the live
// file watcher is no longer able to populate `deliveredRunReport` metadata.
// Keep the validation here, beside the watcher and publisher, so every later
// recovery path gets the same row/attempt/token fence.
export function readDeliveredRunReportForRow(row) {
  const identity = reportDeliveryFromRow(row);
  const reject = reason => ({ ok: false, reason, identity: identity || null });
  if (!identity || !identity.path) return reject('run-has-no-delivery-contract');
  if (Number(row?.id) !== Number(identity.queueRowId)
      || String(row?.project || '').trim().toLowerCase() !== String(identity.project || '').trim().toLowerCase()
      || String(row?.launch_attempt_id || '').trim() !== String(identity.launchAttemptId || '').trim()
      || (row?.run_token != null && String(row.run_token).trim() !== String(identity.runToken || '').trim())) {
    return reject('attempt-envelope-mismatch');
  }
  const envelope = readRunReport(identity.path);
  if (!envelope) return reject('attempt-file-unavailable');
  if (Number(envelope.queueRowId) !== Number(identity.queueRowId)
      || envelope.launchAttemptId !== identity.launchAttemptId
      || String(envelope.project || '').trim().toLowerCase() !== String(identity.project || '').trim().toLowerCase()
      || envelope.runToken !== identity.runToken) {
    return reject('attempt-file-envelope-mismatch');
  }
  const parsed = parseCompletionReport(envelope.text);
  if (!parsed?.found || parsed.trusted !== true) return reject('attempt-file-malformed-report');
  const report = normalizeCompletionReport(parsed.report);
  if (!report?.status) return reject('attempt-file-malformed-status');
  return { ok: true, identity, envelope, parsed, report, text: envelope.text };
}

// Both MCP and file intake use this boundary. It records declared completion,
// never a Git verdict. The existing process-exit finalizer owns adjudication.
export function deliverRunReport({ queueRowId, launchAttemptId, project, runToken, source, text }, {
  getRow, onAccepted = () => {}, publish = false, log = () => {},
} = {}) {
  const row = getRow(queueRowId);
  const current = reportDeliveryFromRow(row);
  const reject = reason => { log(`[report-delivery] q${queueRowId}: ${reason}`); return { accepted: false, reason }; };
  if (!current || !['launching', 'running', 'awaiting_input'].includes(row.status)
      || Number(row.id) !== Number(queueRowId) || row.project !== project
      || row.launch_attempt_id !== launchAttemptId || current.launchAttemptId !== launchAttemptId
      || current.runToken !== runToken || current.project !== project) return reject('attempt-envelope-mismatch');
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_RUN_REPORT_BYTES) return reject('report-size');
  const parsed = parseCompletionReport(text);
  if (!parsed.found || parsed.trusted !== true) return reject('malformed-report');
  const report = normalizeCompletionReport(parsed.report);
  if (!report?.status) return reject('malformed-status');
  if (publish) publishRunReport(current.path, text, { queueRowId, launchAttemptId, project, runToken });
  try { onAccepted({ row, report, text, source, identity: current }); }
  catch (error) { return reject(`acceptance-failed: ${error.message}`); }
  return { accepted: true, queueRowId, launchAttemptId };
}

export function watchRunReport({ identity, getRow, onAccepted, log = () => {}, watch = fs.watch }) {
  let watcher = null;
  let closed = false;
  let accepted = false;
  const close = () => { if (closed) return; closed = true; watcher?.close(); };
  const check = () => {
    if (accepted) return true;
    const row = getRow(identity.queueRowId);
    const current = reportDeliveryFromRow(row);
    if (!current || !['launching', 'running', 'awaiting_input'].includes(row.status)
        || current.launchAttemptId !== identity.launchAttemptId || current.runToken !== identity.runToken
        || !fs.existsSync(identity.directory)) { close(); return false; }
    const envelope = readRunReport(identity.path);
    if (!envelope) return false;
    if (Number(envelope.queueRowId) !== Number(identity.queueRowId)
        || envelope.launchAttemptId !== identity.launchAttemptId
        || envelope.project !== identity.project || envelope.runToken !== identity.runToken) {
      log(`[report-delivery] q${identity.queueRowId}: file envelope does not match watched attempt`);
      return false;
    }
    const result = deliverRunReport({ ...envelope, source: 'attempt-file' }, {
      getRow, log, onAccepted: delivery => { onAccepted(delivery); accepted = true; close(); },
    });
    return result.accepted;
  };
  fs.mkdirSync(identity.directory, { recursive: true });
  watcher = watch(identity.directory, () => { if (!closed) check(); });
  watcher.on?.('error', error => log(`[report-delivery] watch failed: ${error.message}`));
  watcher.unref?.();
  // Watch first, then read: handles publication before start/recovery and the
  // subscribe/read race. Events (including .tmp) only wake the exact-path read.
  check();
  return { check, close, get accepted() { return accepted; } };
}
