// ============================================================
// Orbit â€” Approved shell execution flow (#7687)
// ============================================================
// Owns the post-approval contract for orbit_exec_shell's per-command approval
// card. server.js keeps the command policy (validateExecCommand/_buildShellExec),
// the renderer transport, the stash-state probe and the output redaction; this
// module owns what happens between an approval and a result:
//
//   * a request that cannot be delivered is never executed â€” the registry
//     rejects as non-approved and removes the record, and this module adds no
//     execution path for a rejection;
//   * a resolved record that is not approved is never executed, even if a
//     future registry change resolves one;
//   * status delivery is a notification: a transport that throws cannot strand
//     the record, turn a finished command into a failure, or trigger a rerun;
//   * the approval record is removed on every exit path, so a late response
//     can never match a live record and the command runs at most once.

import {
  buildApolloApprovalRecord,
  classifyApprovalMetadata,
  pendingApprovals,
  requestApolloApproval,
  sendApprovalStatus,
} from '../../electron/apollo-approval-registry.js';
import { withHeadlessNodeDescendants } from '../agent-browser-runtime.js';

export const APPROVED_SHELL_EXEC_TIMEOUT_MS = 30_000;

function isGitStashMutation(command) {
  return /\bgit\s+stash\s+(?:drop|pop|apply)\b/i.test(String(command || ''));
}

function resolveTransport(transport) {
  try {
    return transport() || null;
  } catch {
    return null;
  }
}

function splitShellCommand(command) {
  const tokens = [];
  let current = '';
  let inQuote = false;
  let quoteChar = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if ((ch === '"' || ch === "'") && !inQuote) {
      inQuote = true;
      quoteChar = ch;
      continue;
    }
    if (inQuote && ch === quoteChar) {
      inQuote = false;
      quoteChar = '';
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (inQuote) return { error: 'Unclosed quote in command.' };
  if (current) tokens.push(current);
  return { tokens };
}

/**
 * Build the approved-command runner for one server instance.
 *
 * @param {object} deps
 * @param {() => object} deps.transport approval transport factory
 * @param {(cwd: string) => Promise<string|null>} deps.gitStashFingerprint
 * @param {(text: string) => string} deps.redactPreview
 * @param {Function} deps.spawn synchronous spawn implementation; the caller
 *   owns instrumentation, so there is deliberately no node:child_process default
 * @param {(requestId: string) => void} [deps.clearApproval]
 * @param {Function} [deps.requestApproval]
 * @param {number} [deps.timeoutMs]
 * @param {(message: string) => void} [deps.log]
 */
export function createApprovedShellExecRunner({
  transport,
  gitStashFingerprint,
  redactPreview,
  spawn,
  clearApproval = (requestId) => { if (requestId) pendingApprovals.delete(requestId); },
  requestApproval = requestApolloApproval,
  timeoutMs = APPROVED_SHELL_EXEC_TIMEOUT_MS,
  log = () => {},
} = {}) {
  if (typeof transport !== 'function') throw new Error('An approval transport factory is required.');
  if (typeof gitStashFingerprint !== 'function') throw new Error('A git stash fingerprint reader is required.');
  if (typeof redactPreview !== 'function') throw new Error('An output redactor is required.');
  if (typeof spawn !== 'function') throw new Error('A synchronous spawn implementation is required.');

  return async function executeApprovedShellExec({ command, cwd, project, env = {} } = {}) {
    const metadata = classifyApprovalMetadata(command);
    const record = buildApolloApprovalRecord({ command, cwd, project });
    let approvedRecord;
    try {
      approvedRecord = await requestApproval(record, resolveTransport(transport));
    } catch (approvalErr) {
      // The registry removes the record before rejecting; clear again so a
      // request failure can never leave approval state behind in any path.
      clearApproval(record.requestId);
      if (approvalErr?.cancelled || approvalErr?.reason === 'user_cancelled') {
        return { ok: false, cancelled: true, reason: 'user_cancelled' };
      }
      return { ok: false, timedOut: true, reason: 'approval_timeout' };
    }

    if (!approvedRecord || approvedRecord.status !== 'approved') {
      // Approval is the only authority to execute. A record that resolved
      // without being approved is a controlled refusal, never a run.
      clearApproval(approvedRecord?.requestId || record.requestId);
      return { ok: false, timedOut: true, reason: 'approval_not_approved' };
    }

    if (isGitStashMutation(approvedRecord.command)) {
      let currentFp = '';
      try {
        currentFp = await gitStashFingerprint(approvedRecord.cwd);
      } catch {
        currentFp = null;
      }
      if (currentFp !== approvedRecord.gitFingerprint) {
        sendApprovalStatus(resolveTransport(transport), {
          requestId: approvedRecord.requestId,
          status: 'failed',
          message: 'Stash state changed since approval - command not run. Ask Apollo to retry.',
        });
        clearApproval(approvedRecord.requestId);
        return { ok: false, staleState: true, reason: 'git_state_changed' };
      }
    }

    // Status delivery past this point is a notification. sendApprovalStatus
    // never throws, so a renderer that goes away cannot abort the command or
    // rewrite its result.
    sendApprovalStatus(resolveTransport(transport), { requestId: approvedRecord.requestId, status: 'running' });
    try {
      const parsedCommand = splitShellCommand(approvedRecord.command);
      if (parsedCommand.error || !parsedCommand.tokens?.length) {
        throw new Error(parsedCommand.error || 'Approved command could not be parsed.');
      }
      const [file, ...args] = parsedCommand.tokens;
      const result = spawn(file, args, {
        cwd: approvedRecord.cwd,
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        // #8070: hidden windows for every Node descendant, not just this child.
        env: withHeadlessNodeDescendants({ ...process.env, ...env }),
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        const failed = new Error(result.stderr || `Command failed with exit code ${result.status}`);
        failed.stdout = result.stdout;
        failed.stderr = result.stderr;
        failed.status = result.status;
        throw failed;
      }
      const stdoutPreview = redactPreview(result.stdout);
      const response = { ok: true, exitCode: 0, stdoutPreview, stderrPreview: '' };
      sendApprovalStatus(resolveTransport(transport), {
        requestId: approvedRecord.requestId,
        status: 'done',
        message: 'Command finished.',
        stdoutPreview,
        stderrPreview: '',
      });
      log(`[shell-exec-approval] requestId=${approvedRecord.requestId} class=${metadata.description} exitCode=0`);
      return response;
    } catch (err) {
      const stdoutPreview = redactPreview(err?.stdout?.toString?.() || '');
      const stderrPreview = redactPreview(err?.stderr?.toString?.() || err?.message || '');
      const exitCode = Number.isFinite(err?.status) ? err.status : null;
      sendApprovalStatus(resolveTransport(transport), {
        requestId: approvedRecord.requestId,
        status: 'failed',
        message: 'Command failed.',
        stdoutPreview,
        stderrPreview,
      });
      log(`[shell-exec-approval] requestId=${approvedRecord.requestId} class=${metadata.description} exitCode=${exitCode ?? 'null'}`);
      return { ok: false, exitCode, stdoutPreview, stderrPreview };
    } finally {
      // The record must not outlive its execution, or a late approval response
      // could match it while the command is already finished.
      clearApproval(approvedRecord.requestId);
    }
  };
}
