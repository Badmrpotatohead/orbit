import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isBaselineColdStart, JOURNEY_PERF_FILE } from '../src/journey-perf-log.js';

const COLD_START_WAIT_KINDS = {
  server_online_wait: 'poll',
  server_online_retry_sleep: 'sleep',
  server_adopt_health_probe: 'timeout',
  port_reclaim_sleep: 'sleep',
  electron_cache_clear: 'timeout',
  relay_subdomain_poll: 'poll',
  relay_subdomain_retry_sleep: 'sleep',
};

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

function formatMs(value) {
  return value == null ? '—' : `${value.toFixed(1)} ms`;
}

function phaseKind(samples, name) {
  for (const sample of samples) {
    const kind = sample?.phaseKinds?.[name];
    if (kind === 'sleep' || kind === 'timeout' || kind === 'poll') return kind;
  }
  return COLD_START_WAIT_KINDS[name] || null;
}

export function formatJourneyPerfReport(rows) {
  const lines = [];
  for (const journey of ['cold_start', 'open_project', 'queue_prompt', 'load_completions']) {
    let samples = rows.filter(row => row.journey === journey);
    let excludedNote = '';
    if (journey === 'cold_start') {
      const baseline = samples.filter(isBaselineColdStart);
      const excluded = samples.length - baseline.length;
      samples = baseline;
      excludedNote = `, ${excluded} non-user restarts excluded`;
    }
    lines.push(`${journey} (${samples.length} samples${excludedNote})`);
    for (const field of ['totalMs', 'clientMs', 'serverIpcMs', ...(journey === 'cold_start' ? ['mainProcessMs', 'rendererMs'] : [])]) {
      const values = samples.map(row => row[field]).filter(value => Number.isFinite(value) && value >= 0);
      lines.push(`  ${field}: p50 ${formatMs(percentile(values, 0.5))}, p75 ${formatMs(percentile(values, 0.75))}`);
    }
    if (journey !== 'cold_start') continue;
    const names = new Set();
    for (const sample of samples) {
      if (!sample?.phases || typeof sample.phases !== 'object') continue;
      for (const name of Object.keys(sample.phases)) names.add(name);
    }
    if (!names.size) {
      lines.push('  phases: no phase samples');
      continue;
    }
    const ranked = [...names].map(name => {
      const values = samples.map(sample => sample?.phases?.[name]).filter(value => Number.isFinite(value) && value >= 0);
      return { name, values, p50: percentile(values, 0.5) ?? Number.NEGATIVE_INFINITY, kind: phaseKind(samples, name) };
    }).sort((left, right) => right.p50 - left.p50 || left.name.localeCompare(right.name));
    lines.push('  phases, slowest p50 first:');
    for (const phase of ranked) {
      const flag = phase.kind ? ` [${phase.kind}]` : '';
      lines.push(`    ${phase.name}${flag}: p50 ${formatMs(percentile(phase.values, 0.5))}, p75 ${formatMs(percentile(phase.values, 0.75))}`);
    }
  }
  return lines.join('\n');
}

async function readRows(path) {
  try {
    return (await readFile(path, 'utf8')).split(/\r?\n/).filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  const rows = await readRows(process.argv[2] || JOURNEY_PERF_FILE);
  console.log(formatJourneyPerfReport(rows));
}
