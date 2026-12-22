#!/usr/bin/env node
// ============================================================
// Orbit — Uninstall Cloudflare Tunnel Windows Service
// ============================================================
// Stops the service, then uninstalls it.

import { execSync } from '../src/managed-child-process.js';

function main() {
  console.log('=== Orbit: Uninstall Cloudflare Tunnel Service ===\n');

  // Stop the service
  console.log('[1/2] Stopping cloudflared service ...');
  try {
    execSync('sc stop cloudflared', { stdio: 'inherit', timeout: 15000 });
    console.log('      Stopped.');
  } catch {
    console.log('      Service was not running or already stopped.');
  }

  // Uninstall
  console.log('[2/2] Running `cloudflared service uninstall` ...');
  try {
    execSync('cloudflared service uninstall', { stdio: 'inherit', timeout: 15000 });
    console.log('      Uninstalled.');
  } catch (err) {
    console.error('[WARN] Uninstall may have failed:', err.message);
  }

  console.log('\n=== Cloudflare Tunnel service uninstalled. ===');
}

main();
