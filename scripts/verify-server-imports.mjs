import assert from 'node:assert/strict';

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE !== '1') {
  throw new Error(
    'Server import verification must run under Electron-as-Node. Use: npm run verify:server-imports',
  );
}

const imageStudioProcess = await import('../src/image-studio-process.js');
const requiredImageStudioExports = [
  'IMAGE_STUDIO_BACKEND_PORT',
  'IMAGE_STUDIO_PORTS',
  'ImageStudioLaunchError',
  'attachQuietImageStudioChildLogging',
  'buildImageStudioChildArgs',
  'buildImageStudioChildEnv',
  'checkImageStudioHealth',
  'describeImageStudioLaunchFailure',
  'getImageStudioPortOwner',
  'killImageStudioTree',
  'loadImageStudioWindowSafely',
  'prepareImageStudioLaunch',
  'runIsolatedImageStudioLaunch',
  'selectFreeImageStudioPort',
];

for (const exportName of requiredImageStudioExports) {
  assert.ok(
    Object.hasOwn(imageStudioProcess, exportName),
    `src/image-studio-process.js is missing required export: ${exportName}`,
  );
}

await import('../src/server.js');
console.log(
  `Server import verification passed under Electron ${process.versions.electron}; `
    + `${requiredImageStudioExports.length} Image Studio exports resolved.`,
);
process.exit(0);
