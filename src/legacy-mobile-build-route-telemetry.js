import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { logsDir } from './paths.js';

export const LEGACY_MOBILE_BUILD_TELEMETRY_PATH = join(logsDir, 'legacy-mobile-build-route-usage.jsonl');

export const LEGACY_MOBILE_RELEASE_RETIRED_CODE = 'legacy_mobile_release_retired';

export function legacyMobileReleaseRetiredPayload(route) {
  return {
    ok: false,
    code: LEGACY_MOBILE_RELEASE_RETIRED_CODE,
    error: 'This legacy mobile release route is read-only. Start and manage releases in Dispatch.',
    route,
    dispatch: {
      label: 'Dispatch',
      tab: 'builds_1',
    },
  };
}

export function rejectLegacyMobileReleaseStart(route) {
  return (_req, res) => res.status(410).json(legacyMobileReleaseRetiredPayload(route));
}

function header(req, name) {
  const value = req?.get?.(name) ?? req?.headers?.[String(name).toLowerCase()];
  return typeof value === 'string' ? value.slice(0, 500) : '';
}

export function legacyMobileBuildRouteEvent(route, req, now = () => new Date().toISOString()) {
  return {
    schemaVersion: 1,
    observedAt: now(),
    route,
    method: String(req?.method || '').toUpperCase(),
    project: String(req?.params?.slug || req?.params?.projectSlug || ''),
    client: header(req, 'x-orbit-client') || null,
    userAgent: header(req, 'user-agent') || null,
    referer: header(req, 'referer') || null,
  };
}

export function recordLegacyMobileBuildRouteEvent(event, {
  telemetryPath = LEGACY_MOBILE_BUILD_TELEMETRY_PATH,
  append = appendFileSync,
} = {}) {
  mkdirSync(logsDir, { recursive: true });
  append(telemetryPath, `${JSON.stringify(event)}\n`, 'utf8');
  return event;
}

export function createLegacyMobileBuildRouteTelemetry({
  record = recordLegacyMobileBuildRouteEvent,
  now,
} = {}) {
  return route => (req, _res, next) => {
    try { record(legacyMobileBuildRouteEvent(route, req, now)); } catch {}
    next();
  };
}
