/**
 * Whether this computer shares compute with other people (prompt #8623).
 *
 * Off by default. Turning it on is the owner's choice in the native dialog
 * (tray or Settings); it takes effect only while this platform's isolation
 * proof holds: the launcher's contained self-test passed, the capability probe
 * recorded an isolation layer and at least one passing device, and the
 * platform is one whose boundary has a proof. The flag is stored in Orbit's
 * data folder, never in a project.
 *
 * #8624: macOS and Linux have launchers too (dedicated user plus sandbox-exec,
 * dedicated user plus bwrap). Their proof additionally needs the hostile-scene
 * suite to have passed every case on this computer against the installed
 * launcher (isolation-suite-proof.js); until then compute there is the owner's
 * only. The owner's "Pause while I'm using this PC" choice lives here too.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { orbitDir } from '../paths.js';
import { currentProjectProbe } from './capability-probe.js';
import { SUITE_PROOF_PLATFORMS, suiteProves } from './isolation-suite-proof.js';

/** Platforms whose execution boundary passed its proof (spec, Execution boundary). */
export const PROVEN_PLATFORMS = Object.freeze(['win32']);
/** #8624: platforms with a launcher whose proof is the full hostile suite on that computer. */
export const SUITE_PROVEN_PLATFORMS = SUITE_PROOF_PLATFORMS;

export function defaultSharingPath() {
  return join(orbitDir, 'compute', 'sharing.json');
}

export function createSharingState({ path = defaultSharingPath(), now = () => Date.now() } = {}) {
  let state = { shareCompute: false, changedAt: null, ownerActive: false, pausedAt: null, trustOwnProjects: false, browserWorker: false, trustOwnBrowserTests: false };
  if (path) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      state = { shareCompute: parsed?.shareCompute === true, changedAt: Number(parsed?.changedAt) || null,
        ownerActive: parsed?.ownerActive === true, pausedAt: Number(parsed?.pausedAt) || null,
        trustOwnProjects: parsed?.trustOwnProjects === true,
        browserWorker: parsed?.browserWorker === true,
        trustOwnBrowserTests: parsed?.trustOwnBrowserTests === true };
    } catch { /* first run: off */ }
  }
  function persist() {
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
  }
  return {
    wanted: () => state.shareCompute,
    set(on) {
      state = { ...state, shareCompute: on === true, changedAt: now() };
      persist();
      return state.shareCompute;
    },
    /** #8624 — "Pause while I'm using this PC": while on, no job starts here. */
    paused: () => state.ownerActive === true,
    setPaused(on) {
      state = { ...state, ownerActive: on === true, pausedAt: on === true ? now() : null };
      persist();
      return state.ownerActive;
    },
    /** Node project jobs from this account's own computers start without the dialog. Off by default. */
    trustsOwnProjects: () => state.trustOwnProjects === true,
    setTrustOwnProjects(on) {
      state = { ...state, trustOwnProjects: on === true };
      persist();
      return state.trustOwnProjects;
    },
    /** Own-computers-only headless browser test worker. Off by default. */
    browserWorkerEnabled: () => state.browserWorker === true,
    setBrowserWorker(on) {
      state = { ...state, browserWorker: on === true };
      persist();
      return state.browserWorker;
    },
    /** Own-account browser test jobs start without the dialog. Off by default. */
    trustsOwnBrowserTests: () => state.trustOwnBrowserTests === true,
    setTrustOwnBrowserTests(on) {
      state = { ...state, trustOwnBrowserTests: on === true };
      persist();
      return state.trustOwnBrowserTests;
    },
    snapshot: () => ({ ...state }),
  };
}

/** The isolation proof for cross-account jobs on this computer. */
export function isolationProven({ platform = process.platform, launcherAvailable = false, record = null, suite = null, launcher = null } = {}) {
  const suitePlatform = SUITE_PROVEN_PLATFORMS.includes(platform);
  if (!PROVEN_PLATFORMS.includes(platform) && !suitePlatform) return { ok: false, reason: 'platform_unproven' };
  if (!launcherAvailable) return { ok: false, reason: 'isolation_unavailable' };
  if (!record || record.available === false || !record.layer) return { ok: false, reason: 'isolation_unavailable' };
  const passed = Array.isArray(record.results) && record.results.some(result => result?.passed === true);
  if (!passed && !currentProjectProbe(record, launcher, platform)) return { ok: false, reason: 'probe_not_passed' };
  if (suitePlatform) {
    // The probe record must also be from the launcher the suite ran against.
    const proven = suiteProves(suite, { platform, launcher: launcher || { version: record.launcherVersion, layer: record.layer, configDigest: record.configDigest } });
    if (!proven.ok) return proven;
  }
  return { ok: true, reason: null };
}
