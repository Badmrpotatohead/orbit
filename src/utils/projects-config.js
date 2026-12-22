import { loadConfig, loadProjectEntry, loadProjects, loadSettings } from '../config.js';

/**
 * Return the current on-disk Orbit config.
 *
 * Keep this as an accessor rather than a captured object: project registration
 * and settings changes made after startup must be visible to every caller.
 */
export function getLiveConfig() {
  return loadConfig() || {};
}

/**
 * Return one live project entry without cloning the whole config (#7220).
 *
 * Same freshness guarantee as getLiveConfig(), same mutation safety (the caller
 * owns the returned object), but it does not deep-copy every other project on
 * every call. Use it on per-request paths that only need a single project.
 */
export function getLiveProjectEntry(slug) {
  return loadProjectEntry(slug);
}

/**
 * Return every live project entry without cloning the whole config (#7217a).
 *
 * Same freshness guarantee as getLiveConfig(), same mutation safety, but it
 * never parses settings, model tiers, or any other config section. Use it on
 * any path that runs per request or on a poll interval and only needs the
 * projects map, e.g. `getLiveConfig().projects`.
 */
export function getLiveProjects() {
  return loadProjects() || {};
}

/**
 * Return the live `settings` section without cloning the whole config
 * (#7217a). Same freshness guarantee as getLiveConfig(). Use it on any path
 * that only needs `getLiveConfig().settings`.
 */
export function getLiveSettings() {
  return loadSettings() || {};
}
