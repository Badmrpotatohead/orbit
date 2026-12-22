// ============================================================
// Orbit — server runtime native-module check (#8510)
// ============================================================
// Pure decisions for startOrbit()'s runtime guard. Inputs are injected so the
// rules can be tested with fake ABI values and a fake load probe.
//
// Electron (desktop, Electron-as-Node, the wsl-node helper — all of which have
// process.versions.electron set, ELECTRON_RUN_AS_NODE included) keeps the
// #2170 rule: the running module ABI must equal the bundled Electron's.
// Plain Node (process.versions.electron unset) instead proves better-sqlite3
// actually loads here; a binary built for another runtime fails loudly at
// start, and the Electron-targeted auto-repair is never used.

/** True when this process is plain Node.js rather than any Electron runtime. */
export function isPlainNodeRuntime(versions = process.versions) {
  return !versions?.electron;
}

/** Error thrown when better-sqlite3 cannot load under plain Node. */
export function plainNodeNativeLoadError(versions, cause) {
  const detail = (cause && cause.message) || String(cause);
  return new Error(
    `Orbit's server is running on plain Node.js ${versions?.node ? `v${versions.node} ` : ''}` +
      `(module ABI ${versions?.modules}), but better-sqlite3 failed to load in this runtime: ${detail} ` +
      '— its native module was built for a different runtime (usually Electron). ' +
      // #8516: never suggest `npm rebuild better-sqlite3` here; that rebuilds
      // build/Release, the Electron addon the desktop app is using.
      'Fix: run `npm run sqlite:plain-node` with this same node binary (it places a separate plain-Node copy ' +
      'and leaves the Electron build untouched), then start the server again; ' +
      'or launch Orbit under Electron with `npm start`. The Electron auto-repair is not used under plain Node.',
  );
}

/**
 * Startup runtime guard. Throws when the server must not start here.
 * @param {object} inputs
 * @param {{ electron?: string, modules?: string, node?: string }} inputs.versions
 * @param {() => { abi: number, source: string }} inputs.getExpectedElectronAbi consulted only under Electron
 * @param {() => void} inputs.probeNativeLoad opens an in-memory database; consulted only under plain Node
 * @returns {{ runtime: 'electron'|'node' }}
 */
export function assertServerRuntimeNativeCompatible({ versions, getExpectedElectronAbi, probeNativeLoad }) {
  if (!isPlainNodeRuntime(versions)) {
    const _expectedAbi = getExpectedElectronAbi();
    const _runningAbi = parseInt(versions.modules, 10);
    if (_runningAbi !== _expectedAbi.abi) {
      throw new Error(
        `Orbit's server must run under Electron's Node (module ABI ${_expectedAbi.abi}, ${_expectedAbi.source}) ` +
          // Kept byte-identical to the pre-#8510 inline guard (its dash is mojibake in source).
          `but is running under ABI ${_runningAbi} â€” launch Orbit with \`npm start\`, not \`node src/index.js\` / \`npm run orbit\`.`,
      );
    }
    return { runtime: 'electron' };
  }
  try {
    probeNativeLoad();
  } catch (err) {
    throw plainNodeNativeLoadError(versions, err);
  }
  return { runtime: 'node' };
}

/** The Electron-targeted better-sqlite3 rebuild is only valid under Electron. */
export function mayAutoHealBetterSqlite3(versions = process.versions) {
  return !isPlainNodeRuntime(versions);
}
