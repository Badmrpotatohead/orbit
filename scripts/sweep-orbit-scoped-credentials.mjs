#!/usr/bin/env node
// Lists only account names; it never prints or persists credential values.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { sweepScopedOrbitCredentials } from '../src/orbit-credential-maintenance.js';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const deleteOrphans = args.includes('--delete');
const configDirs = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--config-dir' && args[index + 1]) configDirs.push(resolve(args[++index]));
}
if (process.env.ORBIT_CONFIG_DIR && existsSync(process.env.ORBIT_CONFIG_DIR)) configDirs.push(resolve(process.env.ORBIT_CONFIG_DIR));
let keytar;
try { keytar = require('keytar'); } catch (error) {
  console.error(`Cannot enumerate Orbit credentials: ${error?.message || 'keytar unavailable'}`);
  process.exitCode = 1;
}
if (keytar) {
  const result = await sweepScopedOrbitCredentials({ keytar, configDirs, deleteOrphans, logger: console.warn });
  if (!result.ok) {
    console.error(`Sweep aborted: ${result.reason}. No further credentials were deleted.`);
    console.error(JSON.stringify(result.classification || {}, null, 2));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ dryRun: result.dryRun, classification: result.classification, deleted: result.deleted }, null, 2));
  }
}
