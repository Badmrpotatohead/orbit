import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVercelDeployBody } from './deploy.js';

test('buildVercelDeployBody omits orbitProject when slug is empty', () => {
  const body = buildVercelDeployBody({
    name: 'orbit-app',
    deploymentId: 'dpl_123',
    orbitSlug: '   ',
  });

  assert.deepEqual(body, {
    name: 'orbit-app',
    deploymentId: 'dpl_123',
    target: 'production',
    meta: {
      orbitTrigger: 'true',
    },
  });
  assert.equal(Object.hasOwn(body.meta, 'orbitProject'), false);
});

test('buildVercelDeployBody includes a trimmed orbitProject when present', () => {
  const body = buildVercelDeployBody({
    name: 'orbit-app',
    deploymentId: 'dpl_456',
    target: 'preview',
    orbitSlug: ' orbit ',
  });

  assert.deepEqual(body, {
    name: 'orbit-app',
    deploymentId: 'dpl_456',
    target: 'preview',
    meta: {
      orbitTrigger: 'true',
      orbitProject: 'orbit',
    },
  });
});
