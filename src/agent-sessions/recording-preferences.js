// Agent Session recording is ON unless the user turns it off. This module is the
// only place that interprets the durable global default.
// Call `resolveRecordingPreference()` for every launch; do not cache its result.
//
// RECORDED DECISION, 2026-09-03, Chris Rupp: recording defaults to ON with 30-day
// retention, like every other GUI that keeps history. This REVERSES the #7000
// decision recorded in audit-028 ("off unless chosen") and removes its per-project
// list; there is exactly one global switch, plus the per-Session Stop the spec
// requires. Absent config therefore means ON, not OFF.
//
// This changes only the DEFAULT. It does not change what may be recorded: the
// capture gate (auth-boundary.js, authenticated at start) still decides whether a
// Session CAN be recorded at all, the launch disclosure still states the truth for
// that Session, and capture still never resumes once stopped.

import { loadConfig, mutateConfig } from '../config.js';

export const RECORDING_DEFAULTS = Object.freeze({ OFF: 'off', ON: 'on' });
export const PROJECT_RECORDING_MODES = Object.freeze({ GLOBAL: 'global', ALWAYS: 'always', NEVER: 'never' });

// Absent means ON. Only an explicit 'off' turns it off, so a user who has never
// touched the setting gets a transcript rather than silence.
function normalizedDefault(value) {
  return value === RECORDING_DEFAULTS.OFF ? RECORDING_DEFAULTS.OFF : RECORDING_DEFAULTS.ON;
}

function projectOverride(config, projectId) {
  if (!projectId) return null;
  const value = config?.projects?.[projectId]?.settings?.agentSessions?.recording?.default;
  return value === RECORDING_DEFAULTS.ON || value === RECORDING_DEFAULTS.OFF ? value : null;
}

export function resolveRecordingPreference(projectId, { config = loadConfig() } = {}) {
  const globalDefault = normalizedDefault(config?.agentSessions?.recording?.default);
  const override = projectOverride(config, String(projectId || '').trim());
  const effectiveDefault = override || globalDefault;
  return {
    globalDefault,
    projectOverride: override,
    effectiveDefault,
    recordingRequested: effectiveDefault === RECORDING_DEFAULTS.ON,
    source: override ? 'project' : 'global',
  };
}

export function recordingPreferences({ config = loadConfig() } = {}) {
  const global = resolveRecordingPreference('', { config });
  const projects = Object.entries(config?.projects || {}).map(([projectId, project]) => {
    const preference = resolveRecordingPreference(projectId, { config });
    return {
      projectId,
      projectName: project?.display_name || project?.name || projectId,
      projectOverride: preference.projectOverride,
      effectiveDefault: preference.effectiveDefault,
    };
  });
  return { globalDefault: global.globalDefault, projects };
}

export function setGlobalRecordingDefault(value) {
  if (value !== RECORDING_DEFAULTS.ON && value !== RECORDING_DEFAULTS.OFF) {
    return { ok: false, reason: 'recording-default-invalid' };
  }
  const { config } = mutateConfig((next) => {
    if (!next.agentSessions || typeof next.agentSessions !== 'object' || Array.isArray(next.agentSessions)) next.agentSessions = {};
    if (!next.agentSessions.recording || typeof next.agentSessions.recording !== 'object' || Array.isArray(next.agentSessions.recording)) next.agentSessions.recording = {};
    next.agentSessions.recording.default = value;
  });
  return { ok: true, ...recordingPreferences({ config }) };
}

export function setProjectRecordingMode(projectId, mode) {
  const id = String(projectId || '').trim();
  if (!id) return { ok: false, reason: 'project-identity-required' };
  if (!Object.values(PROJECT_RECORDING_MODES).includes(mode)) return { ok: false, reason: 'project-recording-mode-invalid' };
  const { config, result } = mutateConfig((next) => {
    const project = next.projects?.[id];
    if (!project || typeof project !== 'object') return false;
    if (!project.settings || typeof project.settings !== 'object' || Array.isArray(project.settings)) project.settings = {};
    if (mode === PROJECT_RECORDING_MODES.GLOBAL) {
      if (project.settings.agentSessions?.recording) {
        delete project.settings.agentSessions.recording.default;
        if (!Object.keys(project.settings.agentSessions.recording).length) delete project.settings.agentSessions.recording;
        if (!Object.keys(project.settings.agentSessions).length) delete project.settings.agentSessions;
      }
      return true;
    }
    if (!project.settings.agentSessions || typeof project.settings.agentSessions !== 'object' || Array.isArray(project.settings.agentSessions)) project.settings.agentSessions = {};
    if (!project.settings.agentSessions.recording || typeof project.settings.agentSessions.recording !== 'object' || Array.isArray(project.settings.agentSessions.recording)) project.settings.agentSessions.recording = {};
    project.settings.agentSessions.recording.default = mode === PROJECT_RECORDING_MODES.ALWAYS ? RECORDING_DEFAULTS.ON : RECORDING_DEFAULTS.OFF;
    return true;
  });
  if (!result) return { ok: false, reason: 'project-not-found' };
  return { ok: true, ...recordingPreferences({ config }) };
}
