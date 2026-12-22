import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  SIGNING_STATUS,
  normalizeSignerIdentity,
  readSigningReport,
  recordArtifactSigningOutcomes,
  signingStatusUserLabel,
  stampArtifactSigning,
  summarizeArtifactSigning,
} from '../src/modules/artifact-signing-outcome.js';

const installer = { relativePath: 'dist/Orbit-by-Sivants-Setup-1.0.0.exe', path: 'C:/build/dist/Orbit-by-Sivants-Setup-1.0.0.exe' };
const helper = { relativePath: 'dist/elevate.exe', path: 'C:/build/dist/elevate.exe' };
const yml = { relativePath: 'dist/latest.yml', path: 'C:/build/dist/latest.yml' };
const blockmap = { relativePath: 'dist/Orbit-by-Sivants-Setup-1.0.0.exe.blockmap', path: 'C:/build/dist/Orbit-by-Sivants-Setup-1.0.0.exe.blockmap' };

test('mixed installer and helper outcomes stay independent and do not collapse', () => {
  const outcomes = recordArtifactSigningOutcomes({
    artifacts: [installer, helper, yml, blockmap],
    platform: 'win',
    signingConfigured: true,
    report: {
      signer: { kind: 'label', value: 'SivantsLLCCodeSigning' },
      files: [
        { path: installer.path, outcome: SIGNING_STATUS.SIGNED },
      ],
    },
  });
  const byName = Object.fromEntries(outcomes.map(item => [item.name, item]));
  assert.equal(byName['Orbit-by-Sivants-Setup-1.0.0.exe'].status, SIGNING_STATUS.SIGNED);
  assert.equal(byName['Orbit-by-Sivants-Setup-1.0.0.exe'].signer.value, 'SivantsLLCCodeSigning');
  assert.equal(byName['elevate.exe'].status, SIGNING_STATUS.UNSIGNED_BY_DESIGN);
  assert.equal(byName['elevate.exe'].signer, null);
  assert.equal(byName['latest.yml'].status, SIGNING_STATUS.NOT_APPLICABLE);
  assert.equal(byName['Orbit-by-Sivants-Setup-1.0.0.exe.blockmap'].status, SIGNING_STATUS.NOT_APPLICABLE);

  const summary = summarizeArtifactSigning(outcomes);
  assert.equal(summary.mixed, true);
  assert.equal(summary.label, "Signed; Unsigned by design");
  assert.doesNotMatch(summary.label, /unsigned-degraded/);
  assert.doesNotMatch(JSON.stringify(outcomes), /unsigned-degraded/);
});

test('missing Windows signing credentials are recorded per applicable artifact', () => {
  const outcomes = recordArtifactSigningOutcomes({
    artifacts: [installer, yml],
    platform: 'win',
    signingConfigured: true,
    droppedSecrets: [{ name: 'AZURE_CLIENT_SECRET', service: 'azure' }],
  });
  assert.equal(outcomes[0].status, SIGNING_STATUS.UNSIGNED_CREDENTIALS_UNAVAILABLE);
  assert.equal(outcomes[1].status, SIGNING_STATUS.NOT_APPLICABLE);
  assert.equal(
    summarizeArtifactSigning(outcomes).label,
    "Unsigned - signing credentials weren't available",
  );
  assert.equal(signingStatusUserLabel(outcomes[0].status).includes('unsigned-degraded'), false);
});

test('Mac dropped vault secrets are not recorded as unsigned without a signing report', () => {
  const dmg = { relativePath: 'dist/Orbit.dmg' };
  const outcomes = recordArtifactSigningOutcomes({
    artifacts: [dmg, { relativePath: 'dist/latest-mac.yml' }],
    platform: 'mac',
    signingConfigured: true,
    droppedSecrets: [{ name: 'APPLE_API_KEY', service: 'missing-apple-vault-service' }],
  });
  assert.equal(outcomes[0].status, SIGNING_STATUS.NOT_APPLICABLE);
  assert.equal(summarizeArtifactSigning(outcomes), null);
});

test('signer identity keeps a safe label and rejects dumps or vault identity', () => {
  assert.deepEqual(
    normalizeSignerIdentity({ kind: 'label', value: 'SivantsLLCCodeSigning' }),
    { kind: 'label', value: 'SivantsLLCCodeSigning' },
  );
  assert.deepEqual(
    normalizeSignerIdentity({ kind: 'teamId', value: 'ABCD123456' }),
    { kind: 'teamId', value: 'ABCD123456' },
  );
  assert.equal(normalizeSignerIdentity('-----BEGIN CERTIFICATE-----\nMIIB'), null);
  assert.equal(normalizeSignerIdentity({ kind: 'label', value: 'vault:azure_client_secret' }), null);
  assert.equal(normalizeSignerIdentity({ value: 'AZURE_CLIENT_SECRET=super-secret' }), null);
});

test('signing reports ignore dumped material and unknown statuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-signing-report-'));
  const path = join(dir, 'signing.json');
  writeFileSync(path, JSON.stringify({
    signer: { kind: 'label', value: '-----BEGIN CERTIFICATE-----abc' },
    files: [
      { path: 'C:/dist/app.exe', outcome: 'signed' },
      { path: 'C:/dist/helper.exe', outcome: 'unsigned-degraded' },
      { path: 'C:/dist/secret.pem', outcome: 'signed', certificate: '-----BEGIN CERTIFICATE-----' },
    ],
  }), 'utf8');
  try {
    const report = readSigningReport(path);
    assert.equal(report.signer, null);
    assert.deepEqual(report.files.map(file => file.name), ['app.exe', 'secret.pem']);
    assert.ok(report.files.every(file => file.outcome === 'signed' && !file.certificate));
    assert.equal(report.files.some(file => file.outcome === 'unsigned-degraded'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stamping preserves per-artifact evidence on the publish manifest', () => {
  const outcomes = recordArtifactSigningOutcomes({
    artifacts: [installer, helper],
    platform: 'win',
    signingConfigured: true,
    report: { files: [{ path: installer.path, outcome: SIGNING_STATUS.SIGNED }] },
  });
  const stamped = stampArtifactSigning([installer], outcomes);
  assert.equal(stamped[0].signing.status, SIGNING_STATUS.SIGNED);
  assert.equal(stamped.length, 1);
  assert.equal(outcomes.length, 2);
});
