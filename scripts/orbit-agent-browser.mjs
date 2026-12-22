#!/usr/bin/env node

import '../src/managed-child-process.js';
// Use the composed facade: its Node preload includes both process ownership
// and browser governance. Calling the raw managed export skips the latter.
import { spawn } from 'node:child_process';

function fail(message) {
  process.stderr.write(`[orbit-browser] ${message}\n`);
  process.exitCode = 2;
}

if (process.env.ORBIT_AGENT_BROWSER_POLICY !== 'managed-headless-v1') {
  fail('This helper is available only inside an Orbit-managed agent run.');
} else {
  const separator = process.argv.indexOf('--');
  const command = separator >= 0 ? process.argv[separator + 1] : null;
  const args = separator >= 0 ? process.argv.slice(separator + 2) : [];
  if (!command) {
    fail('Usage: node "$env:ORBIT_AGENT_BROWSER_HELPER" -- <command> [args...]');
  } else {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: 'inherit',
      windowsHide: true,
      detached: false,
      shell: false,
    });
    child.once('error', error => fail(`launch failed: ${error.message}`));
    child.once('close', (code, signal) => {
      if (signal) fail(`command ended by ${signal}`);
      else process.exitCode = Number.isInteger(code) ? code : 1;
    });
  }
}
