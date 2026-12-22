import fs from 'node:fs';
import { runReportPaths, reportHelperPath } from './run-report-file.js';
import { deliverRunReport, watchRunReport, reportDeliveryFromRow, readDeliveredRunReportForRow } from './run-report-delivery.js';
import { ensureGitExcludeEntry } from './git-exclude.js';

const live = new Map();
export function prepareRunReport({ root, queueRowId, launchAttemptId, project, runToken }) {
  ensureGitExcludeEntry(root, '.orbit/runs/');
  const identity = { ...runReportPaths(root, queueRowId, launchAttemptId), queueRowId, launchAttemptId, project, runToken };
  fs.mkdirSync(identity.directory, { recursive: true });
  fs.writeFileSync(`${identity.path}.identity.json`, JSON.stringify({ queueRowId, launchAttemptId, project, runToken }), { flag: 'wx' });
  return identity;
}

export function runReportContract(identity, { ultracode = false } = {}) {
  const helper = reportHelperPath('deliver-report');
  const draft = `${identity.directory}/report-draft.md`;
  return `\n\nFINAL DELIVERY - after all commits, integration, and verification, write the full completion report block to \`${draft}\`, then deliver it with \`node "${helper}" "${identity.path}" --from "${draft}"\`, then exit. The command prints \`ORBIT REPORT DELIVERED\`; if that line is not in the output, the report was not delivered, so run the deliver command again on its own. Include any required visual-verification block in the delivered text.${ultracode ? ' For ultracode runs, do not deliver the run report until every workflow you started has finished. The tier runtime ceiling still applies.' : ''} Delivering the report is your terminal commit point: no project mutations after it. Do not rely on printing the report to the terminal. If the command says the report was not delivered, fix exactly what it names in the draft and run it again.\n`;
}

export function heartbeatHookSettings() {
  const helper = reportHelperPath('touch-run-heartbeat');
  return JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: `node "${helper}"` }] }] } });
}

export function checkRunReportOnExit({ row, getRow, mergeMetadata, log = () => {} }) {
  const deliveredFile = readDeliveredRunReportForRow(row);
  if (!deliveredFile.ok) return null;
  const { identity, envelope } = deliveredFile;
  let result = null;
  deliverRunReport({ ...envelope, source: 'process-exit-file' }, { getRow, log, onAccepted: ({ report, text, source }) => {
    result = { report, text, source, launchAttemptId: identity.launchAttemptId };
    mergeMetadata(row.id, { deliveredRunReport: result });
  } });
  return result;
}

export function attachRunReport({ entry, child = entry?._child, row, getRow, mergeMetadata, terminate, log = () => {} }) {
  const identity = reportDeliveryFromRow(row);
  if (!identity || !entry) return null;
  const key = String(row.id);
  live.get(key)?.close();
  let watcher;
  // Delivery is the terminal commit point, including after broker adoption.
  // Replace the Ctrl-D + delayed escalation controller here with the existing
  // verified owner. Its real exit event drives the normal exit finalizer.
  const endDeliveredSession = async () => {
    const current = reportDeliveryFromRow(getRow(row.id));
    if (entry.exitCode == null && current?.launchAttemptId === identity.launchAttemptId && current?.runToken === identity.runToken) {
      try {
        const result = await terminate(entry, 'delivered terminal report', 'report-delivery');
        const after = reportDeliveryFromRow(getRow(row.id));
        if (after?.launchAttemptId !== identity.launchAttemptId || after?.runToken !== identity.runToken) return;
        if (result?.ok) entry._ptyDetectorCloseRequested = true;
        else log(`[run-report] q${row.id} delivered report retained; verified termination refused (${result?.reason || 'termination not confirmed'}); process exit remains pending`);
      } catch (error) {
        log(`[run-report] q${row.id} delivered report retained; verified termination failed (${error?.message || error}); process exit remains pending`);
      }
    }
  };
  const close = () => { watcher?.close(); if (live.get(key)?.close === close) live.delete(key); };
  const accept = ({ report, text, source }) => {
    const delivered = { report, text, source, launchAttemptId: identity.launchAttemptId };
    mergeMetadata(row.id, { deliveredRunReport: delivered });
    entry._deliveredRunReport = delivered;
    if (child) child._deliveredRunReport = entry._deliveredRunReport;
    child?._setCapturedCompletionReport?.(text);
    entry._latchedCompletionReport = { parsedReport: report, rawReport: text, source };
    if (child?._ptyRunState) child._ptyRunState.latchedCompletionReport = entry._latchedCompletionReport;
    if (entry.exitCode == null) {
      entry._ptyDetectorCloseReason = 'delivered-terminal-report';
      entry._ptyDetectorExitCode = 0;
      // Let intake close its watcher before a synchronous broker exit callback.
      void Promise.resolve().then(endDeliveredSession);
    }
  };
  watcher = watchRunReport({ identity, getRow, onAccepted: accept, log });
  const handle = { close, check: watcher.check };
  live.set(key, handle);
  if (child) {
    child._checkDeliveredRunReport = watcher.check;
    child.once?.('exit', () => { watcher.check(); close(); });
    child.once?.('close', close);
  }
  entry._runReportWatcher = handle;
  return handle;
}

export function closeRunReports() { for (const handle of [...live.values()]) handle.close(); }
