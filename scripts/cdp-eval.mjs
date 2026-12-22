#!/usr/bin/env node
// scripts/cdp-eval.mjs
//
// Direct CDP-eval helper for debugging Orbit's renderer without needing
// the Orbit MCP server to be connected to a Claude session. Use this when
// the orbit_devtools MCP tool is unreachable (e.g. after Orbit restarts
// the MCP-client/server handshake hasn't re-occurred).
//
// Usage:
//   node scripts/cdp-eval.mjs "<expression>"
//   node scripts/cdp-eval.mjs --list                  # list all CDP targets
//   node scripts/cdp-eval.mjs --target=<substring> "<expr>"
//                                                     # filter by URL substring
//                                                     # (defaults to hashless dashboard URL)
//
// Requires: orbit config has devtools.remoteDebugging = true, Orbit running.
// Reads ~/.orbit/config.json for the active CDP port (falls back to 9222).
//
// Examples:
//   node scripts/cdp-eval.mjs "document.title"
//   node scripts/cdp-eval.mjs "document.querySelectorAll('*').length"
//   node scripts/cdp-eval.mjs --target='#apollo' "document.title"
//   node scripts/cdp-eval.mjs --list
//
// Exit codes:
//   0 success
//   1 usage error
//   2 CDP unreachable (Orbit not running, remoteDebugging off, wrong port)
//   3 no suitable page target found
//   4 expression threw

import CDP from 'chrome-remote-interface';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
let listMode = false;
let targetFilter = null;
let expression = null;
for (const a of args) {
  if (a === '--list') listMode = true;
  else if (a.startsWith('--target=')) targetFilter = a.slice('--target='.length);
  else if (a.startsWith('--port=')) { /* handled below */ }
  else if (expression === null) expression = a;
}

if (!listMode && !expression) {
  console.error('Usage: node scripts/cdp-eval.mjs "<expression>"');
  console.error('       node scripts/cdp-eval.mjs --list');
  console.error('       node scripts/cdp-eval.mjs --target=<urlSubstring> "<expression>"');
  process.exit(1);
}

// Read Orbit's config for the active CDP port. Honor remoteDebuggingPortActive
// (set when Orbit binds a non-default port) before the configured static value.
// --port=N wins; then ORBIT_CONFIG_DIR (how the sandbox launchers point Orbit at
// ~/.orbit-sandbox) so this helper can debug a sandbox run instead of always reading the
// real ~/.orbit and connecting to the wrong port.
const portArg = process.argv.find((a) => a.startsWith('--port='));
let port = 9222;
if (portArg) {
  port = Number(portArg.slice('--port='.length)) || 9222;
} else {
  try {
    const cfgDir = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
    const cfg = JSON.parse(readFileSync(join(cfgDir, 'config.json'), 'utf8'));
    port = cfg.devtools?.remoteDebuggingPortActive
        ?? cfg.devtools?.remoteDebuggingPort
        ?? 9222;
  } catch {
    // config missing — try the default port anyway
  }
}

// List CDP targets.
let targets;
try {
  targets = await CDP.List({ host: 'localhost', port });
} catch (err) {
  console.error(`Failed to reach CDP on port ${port}: ${err?.message || err}`);
  console.error('Is Orbit running with devtools.remoteDebugging = true in config?');
  process.exit(2);
}

if (listMode) {
  // Pretty-print all targets.
  console.log(JSON.stringify(targets.map(t => ({
    id: t.id,
    type: t.type,
    title: t.title,
    url: t.url,
  })), null, 2));
  process.exit(0);
}

// Pick a target. Same logic as the orbit_devtools MCP tool:
//   - Skip devtools:// internal targets
//   - Keep only type=page
//   - If user supplied --target=<substring>, match the URL by substring
//   - Otherwise prefer the hashless dashboard URL (the main window — Apollo's
//     hidden window registers as #apollo and would otherwise mislead).
const pageTargets = targets.filter(t => t.type === 'page' && !t.url.startsWith('devtools://'));
let target;
if (targetFilter) {
  target = pageTargets.find(t => t.url.includes(targetFilter));
} else {
  target = pageTargets.find(t => {
    try { return !new URL(t.url).hash; } catch { return false; }
  }) || pageTargets[0];
}

if (!target) {
  console.error(`No matching page target found${targetFilter ? ` for filter '${targetFilter}'` : ''}.`);
  console.error('Available targets:');
  for (const t of pageTargets) console.error(`  - ${t.title}: ${t.url}`);
  process.exit(3);
}

// Connect and evaluate.
const client = await CDP({ target, host: 'localhost', port });
try {
  const { Runtime } = client;
  const result = await Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: true,
    timeout: 30000,
  });
  if (result.exceptionDetails) {
    console.error('Expression threw:');
    console.error(JSON.stringify(result.exceptionDetails, null, 2));
    process.exit(4);
  }
  // Print the result as JSON. For undefined results, print nothing (consistent
  // with REPL behavior). Otherwise, pretty-printed JSON for readability.
  if (result.result.type !== 'undefined') {
    console.log(JSON.stringify(result.result.value, null, 2));
  }
} finally {
  await client.close();
}
