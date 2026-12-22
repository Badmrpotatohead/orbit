/**
 * #8636 — native dialogs for the server child process.
 *
 * Electron main runs the Orbit server as a child process (server-manager.js,
 * stdio 'ipc'). The three owner-only native dialogs are registered in MAIN
 * (electron/main.js): "Allow this render?" (approval.js), the owner's sharing
 * confirmation (grant-actions.js) and the standing-job notice. The child's
 * copies of those modules had no presenter, so every compute job was denied
 * with approval_unavailable and no invite or "share on" could be confirmed.
 *
 * This forwards each request over the existing parent/child IPC channel to
 * main, which shows the SAME dialog it already registers and replies with the
 * button that was pressed. Nothing else can answer: the reply arrives only as a
 * message from the parent process, and the child still binds an approval to the
 * definition digest of the dialog it built.
 */
import { randomUUID } from 'node:crypto';
import {
  presentComputeApprovalDialog, presentComputeNotice,
  registerComputeApprovalPresenter, registerComputeNoticePresenter,
} from './approval.js';
import { presentOwnerConfirmation, registerOwnerConfirmationPresenter } from './grant-actions.js';

export const DIALOG_REQUEST = 'orbit:native-dialog';
export const DIALOG_RESULT = 'orbit:native-dialog:result';
/** server-manager sets this on the child it spawns; nothing else should. */
export const BRIDGE_ENV = 'ORBIT_NATIVE_DIALOG_BRIDGE';
const KINDS = new Set(['compute-approval', 'owner-confirmation', 'compute-notice']);

/**
 * Child side. Installs forwarding presenters only when this process was
 * spawned by server-manager with an IPC channel; otherwise (in-process server,
 * headless daemon, tests) nothing changes. Returns true when installed.
 */
export function installNativeDialogBridge(proc = process, env = process.env) {
  if (env[BRIDGE_ENV] !== '1' || typeof proc?.send !== 'function') return false;
  const pending = new Map();
  const settleAll = () => { for (const resolve of pending.values()) resolve(false); pending.clear(); };
  proc.on('message', (message) => {
    if (message?.type !== DIALOG_RESULT || typeof message.id !== 'string') return;
    const resolve = pending.get(message.id);
    if (!resolve) return;
    pending.delete(message.id);
    // Approval carries the pressed button's index; confirmations carry true/false.
    resolve(Number.isInteger(message.response) ? message.response : message.confirmed === true);
  });
  proc.on('disconnect', settleAll);
  const ask = (kind, payload) => new Promise((resolve) => {
    const id = randomUUID();
    pending.set(id, resolve);
    try {
      proc.send({ type: DIALOG_REQUEST, id, kind, payload });
    } catch {
      pending.delete(id);
      resolve(false);
    }
  });
  registerComputeApprovalPresenter(options => ask('compute-approval', { options }));
  registerOwnerConfirmationPresenter(request => ask('owner-confirmation', { request }));
  registerComputeNoticePresenter((notice) => {
    try { proc.send({ type: DIALOG_REQUEST, id: randomUUID(), kind: 'compute-notice', payload: { notice } }); } catch { /* never blocks */ }
  });
  return true;
}

/**
 * Main side. Call with every message from the server child. Shows the dialog
 * through the presenters electron/main.js registered and replies with the
 * answer. Returns true when the message was a dialog request.
 */
export function handleNativeDialogRequest(message, child) {
  if (message?.type !== DIALOG_REQUEST || typeof message.id !== 'string' || !KINDS.has(message.kind)) return false;
  const reply = (answer) => {
    const response = Number.isInteger(answer) ? answer : null;
    const confirmed = answer === true || response === 1 || response === 2;
    try {
      if (child?.connected) child.send({ type: DIALOG_RESULT, id: message.id, confirmed, ...(response !== null ? { response } : {}) });
    } catch { /* child gone */ }
  };
  const payload = message.payload || {};
  if (message.kind === 'compute-notice') {
    try { presentComputeNotice(payload.notice); } catch { /* a notice never blocks */ }
    return true;
  }
  const shown = message.kind === 'compute-approval'
    ? presentComputeApprovalDialog(payload.options)
    : presentOwnerConfirmation(payload.request);
  Promise.resolve(shown).then(reply, () => reply(0));
  return true;
}
