#!/usr/bin/env node
// Generated denominator for the staged removal of synchronous Git and
// completion-log work. Call-graph construction lives in the performance gate;
// this file only classifies the graph it returns.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCallGraph, collectSourceFiles, fingerprint } from './performance-hotpath-gate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIT_CALLS = new Set(['execSync', 'spawnSync', 'execFileSync', 'exec', 'spawn', 'fork']);
const COMPLETION_LOG_BOUNDARIES = new Set([
  'src/completion-projection-cache.js',
  'src/parser.js',
  'src/server.js',
  'src/watcher.js',
]);

function rootKind(root) {
  // Fingerprints are consumed by the performance gate.  Do not translate its
  // vocabulary here: a translated root can never match the gate's finding.
  return root?.kind || 'unreachable';
}

function subsystem(file) {
  const parts = file.split('/');
  return parts.length > 2 ? parts[1] : parts[0];
}

function isGitCommand(site) {
  const command = String(site.arguments[0] || '').trim();
  if (site.name === 'exec' || site.name === 'execSync') return /^git(?:\s|$)/i.test(command);
  return /^git(?:\.exe)?$/i.test(command);
}

function isWorkerBoundary(file) {
  // These files are the off-event-loop subprocess endpoints (including the
  // git-executor implementation), not callers on Orbit's shared runtime loop.
  return /(?:^|\/)[^/]*worker(?:-[^/]*)?\.js$/i.test(file);
}

function reachableRoots(graph) {
  const roots = new Map();
  const queue = graph.roots.map(({ record, root }) => ({ record, root }));
  const visited = new Set();
  while (queue.length) {
    const { record, root } = queue.shift();
    const key = `${record.id}|${root.kind}|${root.label}`;
    if (visited.has(key)) continue;
    visited.add(key);
    if (!roots.has(record.id)) roots.set(record.id, new Map());
    roots.get(record.id).set(root.kind, root);
    for (const edge of record.calls) {
      if (edge.root) continue;
      for (const target of graph.resolveTargets(record, edge)) queue.push({ record: target, root });
    }
  }
  return roots;
}

function completionLogReaders(graph, roots) {
  const entries = [];
  for (const unit of graph.units) {
    if (!COMPLETION_LOG_BOUNDARIES.has(unit.file)) continue;
    const record = unit.records.find((candidate) => candidate.callSites.some(
      (site) => site.name === 'readCompletionLog',
    ));
    const site = record?.callSites.find((candidate) => candidate.name === 'readCompletionLog');
    if (!record || !site) continue;
    for (const root of roots.get(record.id)?.values() || [null]) {
      const entry = {
        file: unit.file,
        function: record.name,
        line: site.line,
        kind: 'completion-log-read',
        rootKind: rootKind(root),
        rootDetail: root?.label || null,
        subsystem: subsystem(unit.file),
        removalPhase: null,
      };
      entry.fingerprint = fingerprint({ rule: entry.kind, root: { kind: entry.rootKind }, sink: entry });
      entries.push(entry);
    }
  }
  return entries;
}

function summarize(entries) {
  const countBy = (key) => Object.fromEntries([...entries.reduce((counts, entry) => {
    counts.set(entry[key], (counts.get(entry[key]) || 0) + 1);
    return counts;
  }, new Map())].sort(([left], [right]) => left.localeCompare(right)));
  const distinctFilesByKind = Object.fromEntries([...new Set(entries.map((entry) => entry.kind))].sort().map((kind) => [
    kind,
    new Set(entries.filter((entry) => entry.kind === kind).map((entry) => entry.file)).size,
  ]));
  return {
    totalEntries: entries.length,
    byKind: countBy('kind'),
    byRootKind: countBy('rootKind'),
    bySubsystem: countBy('subsystem'),
    distinctFilesByKind,
  };
}

export function generateTruthSurfaceInventory(files = collectSourceFiles().filter((file) => !/(?:^|\/)(?:tests?\/|[^/]+\.test\.)/i.test(file))) {
  const graph = analyzeCallGraph(files);
  if (graph.parseErrors.length) {
    const error = graph.parseErrors[0];
    throw new Error(`${error.file}:${error.line}:${error.column}: ${error.message}`);
  }
  const roots = reachableRoots(graph);
  const entries = [];
  for (const record of graph.records) {
    if (isWorkerBoundary(record.file)) continue;
    for (const site of record.callSites) {
      if (!GIT_CALLS.has(site.name) || !isGitCommand(site)) continue;
      for (const root of roots.get(record.id)?.values() || [null]) {
        const entry = {
          file: record.file,
          function: record.name,
          line: site.line,
          kind: 'direct-git',
          rootKind: rootKind(root),
          rootDetail: root?.label || null,
          subsystem: subsystem(record.file),
          removalPhase: null,
        };
        entry.fingerprint = fingerprint({ rule: entry.kind, root: { kind: entry.rootKind }, sink: entry });
        entries.push(entry);
      }
    }
  }
  entries.push(...completionLogReaders(graph, roots));
  entries.sort((left, right) => left.file.localeCompare(right.file)
    || left.line - right.line || left.kind.localeCompare(right.kind) || left.function.localeCompare(right.function)
    || left.rootKind.localeCompare(right.rootKind));
  return {
    scope: {
      roots: ['src/', 'electron/'],
      sourceExtensions: ['.js', '.mjs'],
      excludes: ['*.test.*', 'tests/', 'scripts/'],
      notes: 'Uses the performance hot-path gate source discovery and call graph; its JavaScript scope excludes .cjs files and worker subprocess endpoints.',
    },
    entries,
    summary: summarize(entries),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifact = generateTruthSurfaceInventory();
  writeFileSync(path.join(REPO_ROOT, 'truth-surface-inventory.json'), `${JSON.stringify(artifact, null, 2)}\n`);
  console.log('truth-surface-inventory summary');
  console.log(JSON.stringify(artifact.summary, null, 2));
}
