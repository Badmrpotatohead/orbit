#!/usr/bin/env node
'use strict';

process.stdout.write(`ORBIT_ELECTRON_RUNTIME=${JSON.stringify({
  electronVersion: process.versions.electron,
  nodeVersion: process.versions.node,
  observedNodeModuleVersion: process.versions.modules,
  platform: process.platform,
  architecture: process.arch,
})}\n`);
