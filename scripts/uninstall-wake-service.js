#!/usr/bin/env node
// ============================================================
// Orbit — Uninstall Wake Receiver Windows Service
// ============================================================

import { execSync } from '../src/managed-child-process.js';

async function uninstallLinux() {
  console.log('=== Orbit: Uninstall Wake Receiver Service (Linux) ===\n');
  const { removeWakeServiceUnit, WAKE_UNIT_NAME } = await import('../src/platform/systemd-user-installer.js');
  try {
    execSync(`systemctl --user disable --now ${WAKE_UNIT_NAME}`, { stdio: 'inherit', timeout: 15000 });
  } catch {
    console.log('      Service was not enabled or already stopped.');
  }
  const unitPath = removeWakeServiceUnit();
  try { execSync('systemctl --user daemon-reload', { stdio: 'ignore', timeout: 15000 }); } catch { /* ok */ }
  console.log(`      Removed ${unitPath}`);
  console.log('\n=== Wake Receiver service uninstalled. ===');
}

function main() {
  if (process.platform === 'linux') {
    uninstallLinux().catch(err => { console.error('[FAIL]', err.message); process.exit(1); });
    return;
  }
  console.log('=== Orbit: Uninstall Wake Receiver Service ===\n');

  // Stop the service
  console.log('[1/2] Stopping service ...');
  try {
    execSync('sc stop "Orbit Wake Receiver"', { stdio: 'inherit', timeout: 15000 });
    console.log('      Stopped.');
  } catch {
    console.log('      Service was not running or already stopped.');
  }

  // Delete the service
  console.log('[2/2] Removing service ...');
  try {
    execSync('sc delete "Orbit Wake Receiver"', { stdio: 'inherit', timeout: 15000 });
    console.log('      Removed.');
  } catch (err) {
    console.error('[WARN] sc delete may have failed:', err.message);
  }

  console.log('\n=== Wake Receiver service uninstalled. ===');
}

main();
