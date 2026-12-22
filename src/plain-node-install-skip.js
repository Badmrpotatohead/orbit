// ============================================================================
// Orbit — opt-in "no Electron" install (#8519)
// ----------------------------------------------------------------------------
// `npm install` runs package.json's postinstall, which rebuilds the declared
// native modules (better-sqlite3, node-pty, keytar) against the bundled
// Electron. Someone who only wants the plain-Node server does not need that,
// and on a machine without Electron or a C++ toolchain it is the step that
// fails. Setting ORBIT_SKIP_ELECTRON=1 makes Orbit's own install step exit 0
// early with one line saying what was skipped and what to run next.
//
// Unset (the default) this decision returns { skip: false, message: null } and
// the install behaves exactly as before. Electron's own postinstall download
// is separate: it honours ELECTRON_SKIP_BINARY_DOWNLOAD=1.
//
// Pure: env and runtime versions are injected so the rule is unit-testable.
// ============================================================================

export const ORBIT_SKIP_ELECTRON_ENV = 'ORBIT_SKIP_ELECTRON';
export const ELECTRON_SKIP_DOWNLOAD_ENV = 'ELECTRON_SKIP_BINARY_DOWNLOAD';
export const PLAIN_NODE_SETUP_COMMAND = 'node src/index.js setup';

/** Only an explicit "1" or "true" opts in; anything else (including unset) is the default install. */
export function isSkipValue(value) {
  return ['1', 'true'].includes(String(value ?? '').trim().toLowerCase());
}

/**
 * @param {object} [inputs]
 * @param {Record<string, string|undefined>} [inputs.env]
 * @param {{ electron?: string }} [inputs.versions]
 * @param {string[]} [inputs.modules] the native modules the rebuild would have built
 * @returns {{ skip: boolean, reason: 'not-requested'|'electron-runtime'|'requested', message: string|null }}
 */
export function decideElectronInstallSkip({ env = process.env, versions = process.versions, modules = [] } = {}) {
  if (!isSkipValue(env?.[ORBIT_SKIP_ELECTRON_ENV])) {
    return { skip: false, reason: 'not-requested', message: null };
  }
  if (versions?.electron) {
    // A rebuild driven from inside Electron is the desktop build itself; never skip it.
    return {
      skip: false,
      reason: 'electron-runtime',
      message: `${ORBIT_SKIP_ELECTRON_ENV}=1 is ignored under Electron ${versions.electron}; rebuilding native modules for the desktop app as usual.`,
    };
  }
  const list = modules.length ? modules.join(', ') : 'the declared native modules';
  const downloadHint = isSkipValue(env?.[ELECTRON_SKIP_DOWNLOAD_ENV])
    ? ''
    : ` (set ${ELECTRON_SKIP_DOWNLOAD_ENV}=1 as well to skip Electron's own download)`;
  return {
    skip: true,
    reason: 'requested',
    message: `${ORBIT_SKIP_ELECTRON_ENV}=1: skipped rebuilding ${list} for Electron, so the desktop app will not run from this install${downloadHint}. Next: run \`${PLAIN_NODE_SETUP_COMMAND}\` with plain Node.`,
  };
}
