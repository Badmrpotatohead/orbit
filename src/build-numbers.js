// ============================================================
// Orbit — Build Number Counter
// ============================================================
// Manages per-project, per-platform build number counters.
// Source of truth for versionCode (Android) and build number (iOS).
// Stored at the canonical build-numbers directory

import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { buildNumbersDir } from './paths.js';

function counterPath(slug) {
  return join(buildNumbersDir, `${slug}.json`);
}

function readCounter(slug) {
  const p = counterPath(slug);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function writeCounter(slug, data) {
  mkdirSync(buildNumbersDir, { recursive: true });
  data.last_updated = new Date().toISOString();
  writeFileSync(counterPath(slug), JSON.stringify(data, null, 2), 'utf8');
}

function ensureCounter(slug) {
  let data = readCounter(slug);
  if (!data) {
    data = { android: 1, ios: 1, last_updated: new Date().toISOString() };
    writeCounter(slug, data);
  }
  return data;
}

export function getBuildNumber(slug, platform) {
  const data = ensureCounter(slug);
  return data[platform] || 1;
}

export function incrementBuildNumber(slug, platform) {
  const data = ensureCounter(slug);
  data[platform] = (data[platform] || 1) + 1;
  writeCounter(slug, data);
  return data[platform];
}

export function decrementBuildNumber(slug, platform) {
  const data = ensureCounter(slug);
  if (data[platform] > 1) data[platform]--;
  writeCounter(slug, data);
  return data[platform];
}

export function setBuildNumber(slug, platform, value) {
  const data = ensureCounter(slug);
  data[platform] = Math.max(1, Math.floor(value));
  writeCounter(slug, data);
  return data[platform];
}

export function getBuildNumbers(slug) {
  return ensureCounter(slug);
}
