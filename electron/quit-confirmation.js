// ============================================================================
// Orbit — confirm before quitting while prompts are running (#7491)
// ----------------------------------------------------------------------------
// Quitting Orbit stops every running agent. The operator asked for a warning
// when a user-initiated quit (tray "Quit Orbit", the dashboard quit control,
// or closing the window with closeToTray off) would do that. Internal quits —
// relaunch, fresh relaunch, sandbox transitions — never ask.
//
// Only rows that are actually executing count. Queued/pending rows survive a
// restart, so warning about them would make the prompt noise.
//
// Fail-open: if the queue cannot be read (server offline, booting, probe
// timeout) the quit proceeds. A dead or starting server must never trap the
// operator behind a dialog.
// ============================================================================

export const RUNNING_PROMPT_STATUSES = Object.freeze(new Set([
  'launching',
  'running',
  'executing',
  'awaiting_input',
  'needs_input',
]));

export function countRunningPrompts(items) {
  if (!Array.isArray(items)) return 0;
  let count = 0;
  for (const row of items) {
    if (RUNNING_PROMPT_STATUSES.has(String(row?.status || '').trim().toLowerCase())) count += 1;
  }
  return count;
}

export function quitConfirmationDialogOptions(count) {
  const noun = count === 1 ? 'prompt is' : 'prompts are';
  return {
    type: 'warning',
    title: 'Prompts are running',
    message: `${count} ${noun} still running.`,
    detail: 'Quitting Orbit stops them. Quit anyway?',
    buttons: ['Quit anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/**
 * @param {object} deps
 * @param {() => Promise<Array<object>|null>} deps.loadActiveItems  null = queue unreadable
 * @param {(options: object) => Promise<{response: number}>} deps.showMessageBox
 * @param {() => void} deps.quit
 * @param {(message: string) => void} [deps.log]
 */
export function createQuitConfirmation({ loadActiveItems, showMessageBox, quit, log = () => {} }) {
  let pending = null;

  async function run(source) {
    let items = null;
    try {
      items = await loadActiveItems();
    } catch (error) {
      log(`[quit-confirm] queue read failed (${source}): ${error?.message || error}; quitting without confirmation`);
    }
    const count = countRunningPrompts(items);
    if (count === 0) {
      quit();
      return { quit: true, count, asked: false };
    }
    const { response } = await showMessageBox(quitConfirmationDialogOptions(count));
    if (response === 0) {
      log(`[quit-confirm] operator confirmed quit with ${count} running prompt(s) (${source})`);
      quit();
      return { quit: true, count, asked: true };
    }
    log(`[quit-confirm] quit cancelled with ${count} running prompt(s) (${source})`);
    return { quit: false, count, asked: true };
  }

  // A second quit request while the dialog is open joins the first instead of
  // stacking another dialog.
  return function requestQuit(source = 'unknown') {
    if (!pending) pending = run(source).finally(() => { pending = null; });
    return pending;
  };
}
