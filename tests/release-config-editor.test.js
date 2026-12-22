import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { validateEditableReleaseConfig, writeEditableReleaseConfig } from '../src/modules/release-config.js';

function tempProject() {
  return mkdtempSync(join(process.cwd(), '.tmp-release-config-editor-'));
}

function baseConfig(patch = {}) {
  return {
    displayName: 'Release editor test',
    targets: {
      win: {
        label: 'Windows',
        platform: 'win',
        buildCommand: 'npm run build:win',
        artifacts: ['dist/*.exe'],
        kind: 'exe',
      },
    },
    publish: { provider: 'github', repo: 'owner/repo', draft: true },
    ...patch,
  };
}

test('editable release config writes vault references without secret values', () => {
  const root = tempProject();
  try {
    const result = writeEditableReleaseConfig(root, baseConfig({
      signing: {
        win: {
          env: {
            AZURE_CLIENT_SECRET: 'azure-client-secret',
            AZURE_TENANT_ID: 'azure-tenant-id',
          },
        },
      },
    }), {
      projectSlug: 'release-editor-test',
      vaultServices: ['azure-client-secret', 'azure-tenant-id'],
    });

    assert.equal(result.enabled, true);
    const raw = readFileSync(join(root, 'orbit-release.json'), 'utf8');
    assert.match(raw, /"schemaVersion": 3/);
    assert.match(raw, /"AZURE_CLIENT_SECRET": "azure-client-secret"/);
    assert.doesNotMatch(raw, /actual-secret-value|super-secret|client-secret-value/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('editable release config rejects invalid config without overwriting existing file', () => {
  const root = tempProject();
  try {
    const configPath = join(root, 'orbit-release.json');
    writeFileSync(configPath, '{"sentinel":true}\n', 'utf8');

    assert.throws(() => writeEditableReleaseConfig(root, baseConfig({
      publish: { provider: 'github', repo: 'not-a-repo', draft: true },
      signing: { win: { env: { BAD_SECRET: 'missing-service' } } },
    }), {
      projectSlug: 'release-editor-test',
      vaultServices: ['some-other-service'],
    }), /publish\.repo|missing vault service/);

    assert.equal(readFileSync(configPath, 'utf8'), '{"sentinel":true}\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('editable release config normalizes legacy signing source objects to env vault mappings', () => {
  const result = validateEditableReleaseConfig(baseConfig({
    signing: {
      win: {
        env: {
          AZURE_CLIENT_SECRET: { vault: 'azure-client-secret' },
        },
      },
    },
  }), {
    projectSlug: 'release-editor-test',
    vaultServices: ['azure-client-secret'],
  });

  assert.equal(result.enabled, true);
  assert.deepEqual(result.config.signing, {
    win: {
      env: {
        AZURE_CLIENT_SECRET: 'azure-client-secret',
      },
    },
  });
});

test('editable release config warns for remote signing services but keeps local signing strict', () => {
  const remote = validateEditableReleaseConfig(baseConfig({
    signing: {
      win: { env: { AZURE_CLIENT_SECRET: 'azure-client-secret' } },
      mac: { env: { APPLE_API_KEY: 'apple-api-key' } },
    },
  }), {
    projectSlug: 'release-editor-test',
    vaultServices: ['azure-client-secret'],
    remotePlatforms: { mac: 'Build Mac' },
  });

  assert.equal(remote.enabled, true);
  assert.deepEqual(remote.config.signing.mac.env, { APPLE_API_KEY: 'apple-api-key' });
  assert.deepEqual(remote.warnings, [
    "signing.mac.env.APPLE_API_KEY references vault service 'apple-api-key' not present on this machine; will resolve on Build Mac at build time.",
  ]);

  const localMissing = validateEditableReleaseConfig(baseConfig({
    signing: { win: { env: { AZURE_CLIENT_SECRET: 'missing-service' } } },
  }), {
    projectSlug: 'release-editor-test',
    vaultServices: [],
    remotePlatforms: { mac: 'Build Mac' },
  });
  assert.equal(localMissing.enabled, false);
  assert.match(localMissing.details.join(' '), /missing vault service 'missing-service'/);
});

test('editable release config still rejects empty and invalid remote signing references', () => {
  const result = validateEditableReleaseConfig(baseConfig({
    signing: {
      mac: {
        env: {
          'NOT-VALID!': 'apple-api-key',
          APPLE_TEAM_ID: '',
        },
      },
    },
  }), {
    projectSlug: 'release-editor-test',
    remotePlatforms: { mac: 'Build Mac' },
  });

  assert.equal(result.enabled, false);
  assert.match(result.details.join(' '), /valid environment variable name/);
  assert.match(result.details.join(' '), /must reference a vault service/);
});
