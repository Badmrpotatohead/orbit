import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from '../src/managed-child-process.js';
import test from 'node:test';
import { helperAssetNames } from '../src/linux-helper-release-asset.js';
import {
  SOURCE_REPO, RELEASE_REPO, approvalPhrase, cleanupIdentity, executeApprovedCleanup,
  inspectLocalArtifactZip, main, parseCleanupArguments, prepareCleanup,
} from '../scripts/linux-helper-artifact-cleanup.mjs';

const identity = { artifactId: 1001, runId: 2001, version: '2.163.61' };
const names = helperAssetNames(identity.version);
const digest = value => `sha256:${value.repeat(64)}`;
const source = `repos/${SOURCE_REPO}/actions`;

function fixture() {
  const run = { id: identity.runId, repository: { id: 123, full_name: SOURCE_REPO },
    head_repository: { full_name: SOURCE_REPO }, path: '.github/workflows/linux-helper.yml',
    head_branch: 'master', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', run_attempt: 1 };
  const artifact = { id: identity.artifactId, name: `orbit-linux-helper-${identity.version}`,
    workflow_run: { id: identity.runId, repository_id: 123 }, digest: digest('a'), size_in_bytes: 999, expired: false };
  const inventory = { total_count: 1, artifacts: [artifact] };
  const jobs = { total_count: 1, jobs: [{ name: 'Attach authorized helper to its release', status: 'completed', conclusion: 'success',
    steps: [{ name: 'Attach the helper to the release', conclusion: 'success' }] }] };
  const release = { id: 3001, tag_name: `v${identity.version}`, draft: false, published_at: '2026-10-06T00:00:00Z',
    html_url: 'https://github.com/'+RELEASE_REPO+'/releases/tag/v'+identity.version,
    assets: [{ id: 4001, name: names.archive, size: 1000, digest: digest('b'), state: 'uploaded' },
      { id: 4002, name: names.manifest, size: 200, digest: digest('c'), state: 'uploaded' }] };
  const inspection = { zipDigest: artifact.digest, zipBytes: artifact.size_in_bytes,
    files: [{ name: names.archive, size: 1000, digest: digest('b'), regular: true },
      { name: names.manifest, size: 200, digest: digest('c'), regular: true }],
    manifest: { applicationVersion: identity.version, releaseTag: `v${identity.version}`, archiveBytes: 1000, archiveSha256: 'b'.repeat(64) } };
  const reads = []; const deletes = []; let inspections = 0;
  const adapter = {
    get: async path => {
      reads.push(path);
      if (path === `${source}/runs/${identity.runId}`) return run;
      if (path === `${source}/artifacts/${identity.artifactId}`) return artifact;
      if (path === `${source}/runs/${identity.runId}/artifacts?per_page=100`) return inventory;
      if (path === `${source}/runs/${identity.runId}/jobs?filter=latest&per_page=100`) return jobs;
      if (path === `repos/${RELEASE_REPO}/releases/tags/v${identity.version}`) return release;
      throw new Error(`unexpected read ${path}`);
    },
    inspectArtifact: async artifactId => { assert.equal(artifactId, identity.artifactId); inspections += 1; return inspection; },
    delete: async path => { deletes.push(path); return { status: 204 }; },
    getAllowMissing: async path => { assert.equal(path, `${source}/artifacts/${identity.artifactId}`); return { status: 404 }; },
  };
  return { adapter, run, artifact, inventory, jobs, release, inspection, reads, deletes, inspectionCount: () => inspections };
}

test('default plan verifies both payloads but performs no deletion', async () => {
  const f = fixture(); const plan = await prepareCleanup(f.adapter, identity);
  assert.equal(plan.eligible, true); assert.equal(plan.deletionEnabled, false);
  assert.equal(plan.state, 'verified_requires_per_artifact_approval');
  assert.deepEqual(plan.assets.map(a => a.name), [names.archive, names.manifest]);
  assert.deepEqual(f.deletes, []);
  assert.equal(parseCleanupArguments(['--run-id', '2001', '--artifact-id', '1001', '--version', identity.version]).execute, false);
});

test('per-artifact approval deletes only the verified ID and confirms its absence', async () => {
  const f = fixture();
  const result = await executeApprovedCleanup(f.adapter, identity, async plan => plan.approval);
  assert.equal(result.state, 'deleted');
  assert.deepEqual(f.deletes, [`${source}/artifacts/${identity.artifactId}`]);
  assert.equal(f.inspectionCount(), 1, 'immutable ZIP is hash-bound while all API evidence is refreshed');
  assert.equal(f.reads.filter(p => p === `${source}/runs/${identity.runId}`).length, 2);
  assert.ok(!f.deletes.some(p => p.includes('releases') || p.includes('performance')));
});

test('unattended execution is refused before API access', async () => {
  await assert.rejects(main(['--delete', '--run-id', '2001', '--artifact-id', '1001', '--version', identity.version]), /interactive_per_artifact_approval_required/);
  for (const args of [['--yes'], ['--artifact-id','1001','--artifact-id','1002'], ['--delete','--delete']]) {
    assert.throws(() => parseCleanupArguments(args));
  }
});

test('approval names the exact source repository, artifact and run; blanket consent is rejected', async () => {
  const f = fixture();
  assert.equal(approvalPhrase(cleanupIdentity(identity)), `DELETE ${SOURCE_REPO}#1001 FROM RUN 2001`);
  for (const answer of ['yes', `DELETE ${SOURCE_REPO}#1002 FROM RUN 2001`, `DELETE ${SOURCE_REPO}#1001 FROM RUN 2002`, undefined]) {
    await assert.rejects(executeApprovedCleanup(f.adapter, identity, async () => answer), /per_artifact_approval_required/);
  }
  await assert.rejects(executeApprovedCleanup(f.adapter, identity), /per_artifact_approval_required/);
  assert.deepEqual(f.deletes, []);
});

const blockedCases = [
  ['foreign repository', f => { f.run.repository.full_name = 'someone/else'; }, 'untrusted_source_run'],
  ['fork source', f => { f.run.head_repository.full_name = 'someone/else'; }, 'untrusted_source_run'],
  ['untrusted workflow revision', f => { f.run.head_branch = 'v2.163.61'; }, 'untrusted_source_run'],
  ['wrong workflow', f => { f.run.path = '.github/workflows/performance-release-authority.yml'; }, 'untrusted_source_run'],
  ['artifact belongs to another run', f => { f.artifact.workflow_run.id = 2002; }, 'artifact_identity_mismatch'],
  ['wrong artifact identity', f => { f.artifact.id = 1002; }, 'artifact_identity_mismatch'],
  ['artifact expired', f => { f.artifact.expired = true; }, 'artifact_identity_mismatch'],
  ['missing artifact digest', f => { delete f.artifact.digest; }, 'artifact_identity_mismatch'],
  ['ambiguous retry artifact', f => { f.inventory.artifacts.push({ ...f.artifact, id: 1002 }); f.inventory.total_count += 1; }, 'ambiguous_run_artifact'],
  ['incomplete artifact page', f => { f.inventory.total_count = 101; }, 'incomplete_run_artifact_inventory'],
  ['failed publication step', f => { f.jobs.jobs[0].steps[0].conclusion = 'failure'; }, 'publication_not_successful'],
  ['missing publisher', f => { f.jobs = { total_count: 0, jobs: [] }; }, 'ambiguous_publish_job'],
  ['draft release', f => { f.release.draft = true; }, 'release_not_published'],
  ['wrong release tag', f => { f.release.tag_name = 'v9.9.9'; }, 'release_not_published'],
  ['missing release file', f => { f.release.assets.pop(); }, 'missing_or_ambiguous_release_asset'],
  ['ambiguous release file', f => { f.release.assets.push({ ...f.release.assets[0], id: 4003 }); }, 'missing_or_ambiguous_release_asset'],
  ['release digest unavailable', f => { delete f.release.assets[0].digest; }, 'invalid_release_asset_evidence'],
  ['release not uploaded', f => { f.release.assets[0].state = 'new'; }, 'invalid_release_asset_evidence'],
  ['ZIP digest mismatch', f => { f.inspection.zipDigest = digest('d'); }, 'artifact_zip_integrity_mismatch'],
  ['ZIP size mismatch', f => { f.inspection.zipBytes += 1; }, 'artifact_zip_integrity_mismatch'],
  ['unexpected third file', f => { f.inspection.files.push({name:'other'}); }, 'unexpected_artifact_payload'],
  ['archive checksum mismatch', f => { f.inspection.files[0].digest = digest('d'); }, 'release_payload_checksum_mismatch'],
  ['manifest checksum mismatch', f => { f.inspection.files[1].digest = digest('d'); }, 'release_payload_checksum_mismatch'],
  ['file size mismatch', f => { f.inspection.files[0].size += 1; }, 'release_payload_checksum_mismatch'],
  ['non-regular payload', f => { f.inspection.files[0].regular = false; }, 'release_payload_checksum_mismatch'],
  ['manifest version mismatch', f => { f.inspection.manifest.applicationVersion = '9.9.9'; }, 'manifest_identity_mismatch'],
  ['manifest archive mismatch', f => { f.inspection.manifest.archiveSha256 = 'd'.repeat(64); }, 'manifest_identity_mismatch'],
];
for (const [name, mutate, reason] of blockedCases) {
  test(`fail closed: ${name}`, async () => {
    const f = fixture(); mutate(f);
    // A replaced jobs object must also be reflected by the injected transport.
    if (name === 'missing publisher') f.adapter.get = async path => path.includes('/jobs?') ? f.jobs : fixture().adapter.get(path);
    await assert.rejects(executeApprovedCleanup(f.adapter, identity, async plan => plan.approval), new RegExp(reason));
    assert.deepEqual(f.deletes, []);
  });
}

test('missing API evidence preserves the artifact', async () => {
  const f = fixture(); f.adapter.get = async () => { throw new Error('not found'); };
  await assert.rejects(executeApprovedCleanup(f.adapter, identity, async plan => plan.approval), /not found/);
  assert.deepEqual(f.deletes, []);
});

test('publication report waits for a completed run; failed/cancelled runs retain retry artifacts', async () => {
  for (const [status, conclusion] of [['in_progress',null], ['completed','failure'], ['completed','cancelled']]) {
    const f = fixture(); f.run.status = status; f.run.conclusion = conclusion;
    const plan = await prepareCleanup(f.adapter, identity);
    assert.equal(plan.eligible, false);
    await assert.rejects(executeApprovedCleanup(f.adapter, identity, async p => p.approval), /source_run_not_successfully_completed/);
    assert.deepEqual(f.deletes, []);
  }
});

test('successful publish retry still targets only its run-owned ID', async () => {
  const f = fixture(); f.run.run_attempt = 2;
  await executeApprovedCleanup(f.adapter, identity, async p => p.approval);
  assert.deepEqual(f.deletes, [`${source}/artifacts/1001`]);
  assert.ok(f.reads.some(path => path.includes('filter=latest')));
});

test('changed evidence after approval prevents deletion', async () => {
  const f = fixture();
  await assert.rejects(executeApprovedCleanup(f.adapter, identity, async p => {
    f.release.id = 3002; return p.approval;
  }), /evidence_changed_after_approval/);
  assert.deepEqual(f.deletes, []);
});

test('mutation failure and failed absence check are reported; no broad retry or fallback delete', async () => {
  const f = fixture(); f.adapter.delete = async path => { f.deletes.push(path); return { status: 403 }; };
  await assert.rejects(executeApprovedCleanup(f.adapter, identity, async p=>p.approval), /artifact_delete_not_confirmed/);
  assert.deepEqual(f.deletes, [`${source}/artifacts/1001`]);
  const g = fixture(); g.adapter.getAllowMissing = async () => ({status:200});
  await assert.rejects(executeApprovedCleanup(g.adapter, identity, async p=>p.approval), /artifact_absence_not_confirmed/);
  assert.equal(g.deletes.length, 1);
});

test('actual ZIP inspector hashes two files and rejects traversal, extra files and symlinks', () => {
  const directory = mkdtempSync(join(tmpdir(), 'helper-cleanup-test-'));
  try {
    const python = String.raw`import json, sys, zipfile
path,mode=sys.argv[1:]
with zipfile.ZipFile(path,'w') as z:
 name='archive.tar.gz' if mode=='ok' else '../archive.tar.gz' if mode=='traversal' else 'archive.tar.gz'
 if mode=='symlink':
  info=zipfile.ZipInfo(name); info.create_system=3; info.external_attr=0o120777 << 16; z.writestr(info,b'payload')
 else: z.writestr(name,b'payload')
 z.writestr('archive.manifest.json',json.dumps({'applicationVersion':'2.163.61'}))
 if mode=='extra': z.writestr('extra',b'no')
`;
    for (const mode of ['ok','traversal','extra','symlink']) {
      const path = join(directory,mode+'.zip');
      assert.equal(spawnSync('python3',['-c',python,path,mode]).status,0);
      if (mode !== 'ok') assert.throws(()=>inspectLocalArtifactZip(path), /payload_inspection_failed/);
      else {
        const result=inspectLocalArtifactZip(path);
        assert.equal(result.files[0].digest,'sha256:'+createHash('sha256').update('payload').digest('hex'));
        assert.equal(result.zipDigest,'sha256:'+createHash('sha256').update(readFileSync(path)).digest('hex'));
      }
    }
  } finally { rmSync(directory,{recursive:true,force:true}); }
});

test('workflow binds the upload ID, stays read-only, and loads trusted code without release-token exposure', () => {
  const workflow = readFileSync(new URL('../.github/workflows/linux-helper.yml',import.meta.url),'utf8');
  const report = workflow.slice(workflow.indexOf('      - name: Report verified staging cleanup evidence'));
  assert.match(workflow,/artifact-id: \$\{\{ steps\.helper-artifact\.outputs\.artifact-id \}\}/);
  assert.match(workflow,/artifact-ids: \$\{\{ needs\.package\.outputs\.artifact-id \}\}/);
  assert.match(workflow,/artifact-ids:[^\n]+\n\s+merge-multiple: true/);
  assert.match(workflow,/if: needs\.package\.outputs\.artifact-id != ''/);
  assert.match(workflow,/retention-days: 7/);
  assert.match(report,/WORKFLOW_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(report,/\?ref=\$WORKFLOW_SHA/);
  assert.doesNotMatch(report,/--delete|ORBIT_RELEASES_TOKEN|actions\/checkout|npm (?:ci|run)/);
  assert.doesNotMatch(workflow,/actions: write|environment:|workflow_run:/);
  const performance = readFileSync(new URL('../.github/workflows/performance-release-authority.yml',import.meta.url),'utf8');
  assert.match(performance,/retention-days: 30/);
});
