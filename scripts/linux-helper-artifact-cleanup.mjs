// Standalone so the publish job can load only this file from its trusted
// workflow revision, without checking out or executing release-candidate code.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { get as httpsGet } from 'node:https';
import { pathToFileURL } from 'node:url';

export const SOURCE_REPO = 'Badmrpotatohead/code-orbit';
export const RELEASE_REPO = 'Badmrpotatohead/orbit-releases';
const WORKFLOW_PATH = '.github/workflows/linux-helper.yml';
const PUBLISH_JOB = 'Attach authorized helper to its release';
const PUBLISH_STEP = 'Attach the helper to the release';
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function requireEvidence(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

export function cleanupIdentity({ artifactId, runId, version }) {
  requireEvidence(Number.isSafeInteger(artifactId) && artifactId > 0, 'invalid_artifact_id');
  requireEvidence(Number.isSafeInteger(runId) && runId > 0, 'invalid_run_id');
  requireEvidence(typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version), 'invalid_version');
  return { artifactId, runId, version, tag: `v${version}`, artifactName: `orbit-linux-helper-${version}`,
    archive: `orbit-linux-helper-${version}-linux-x64.tar.gz`,
    manifest: `orbit-linux-helper-${version}-linux-x64.manifest.json` };
}

export function approvalPhrase(identity) {
  return `DELETE ${SOURCE_REPO}#${identity.artifactId} FROM RUN ${identity.runId}`;
}

export async function prepareCleanup(adapter, options, cachedInspection = null) {
  const identity = cleanupIdentity(options);
  const base = `repos/${SOURCE_REPO}/actions`;
  const run = await adapter.get(`${base}/runs/${identity.runId}`);
  requireEvidence(run.id === identity.runId && run.repository?.full_name === SOURCE_REPO
    && run.head_repository?.full_name === SOURCE_REPO && run.path === WORKFLOW_PATH
    && run.head_branch === 'master' && run.event === 'workflow_dispatch', 'untrusted_source_run');
  const artifact = await adapter.get(`${base}/artifacts/${identity.artifactId}`);
  requireEvidence(artifact.id === identity.artifactId && artifact.name === identity.artifactName
    && artifact.workflow_run?.id === identity.runId
    && artifact.workflow_run?.repository_id === run.repository.id
    && artifact.expired === false && DIGEST.test(artifact.digest), 'artifact_identity_mismatch');
  const inventory = await adapter.get(`${base}/runs/${identity.runId}/artifacts?per_page=100`);
  requireEvidence(inventory.total_count === inventory.artifacts?.length, 'incomplete_run_artifact_inventory');
  const named = inventory.artifacts.filter(item => item.name === identity.artifactName);
  requireEvidence(named.length === 1 && named[0].id === identity.artifactId
    && named[0].digest === artifact.digest, 'ambiguous_run_artifact');
  const jobs = await adapter.get(`${base}/runs/${identity.runId}/jobs?filter=latest&per_page=100`);
  requireEvidence(jobs.total_count === jobs.jobs?.length, 'incomplete_run_job_inventory');
  const publishers = jobs.jobs.filter(job => job.name === PUBLISH_JOB);
  requireEvidence(publishers.length === 1, 'ambiguous_publish_job');
  const publishStep = publishers[0].steps?.filter(step => step.name === PUBLISH_STEP) || [];
  requireEvidence(publishStep.length === 1 && publishStep[0].conclusion === 'success', 'publication_not_successful');
  const release = await adapter.get(`repos/${RELEASE_REPO}/releases/tags/${identity.tag}`);
  requireEvidence(release.tag_name === identity.tag && release.draft === false && release.published_at
    && Number.isSafeInteger(release.id), 'release_not_published');
  const assets = [identity.archive, identity.manifest].map(name => {
    const matches = release.assets?.filter(asset => asset.name === name) || [];
    requireEvidence(matches.length === 1, 'missing_or_ambiguous_release_asset');
    const asset = matches[0];
    requireEvidence(Number.isSafeInteger(asset.id) && asset.state === 'uploaded'
      && Number.isSafeInteger(asset.size) && asset.size > 0 && DIGEST.test(asset.digest), 'invalid_release_asset_evidence');
    return { id: asset.id, name: asset.name, size: asset.size, digest: asset.digest };
  });
  const inspection = cachedInspection || await adapter.inspectArtifact(identity.artifactId);
  requireEvidence(inspection.zipDigest === artifact.digest && inspection.zipBytes === artifact.size_in_bytes,
    'artifact_zip_integrity_mismatch');
  requireEvidence(inspection.files?.length === 2, 'unexpected_artifact_payload');
  for (const asset of assets) {
    const files = inspection.files.filter(file => file.name === asset.name);
    requireEvidence(files.length === 1 && files[0].regular === true
      && files[0].size === asset.size && files[0].digest === asset.digest, 'release_payload_checksum_mismatch');
  }
  const manifest = inspection.manifest;
  requireEvidence(manifest?.applicationVersion === identity.version && manifest.releaseTag === identity.tag
    && manifest.archiveBytes === assets[0].size
    && `sha256:${manifest.archiveSha256}` === assets[0].digest, 'manifest_identity_mismatch');
  const eligible = run.status === 'completed' && run.conclusion === 'success'
    && publishers[0].status === 'completed' && publishers[0].conclusion === 'success';
  const state = eligible ? 'verified_requires_per_artifact_approval'
    : run.status === 'completed' ? 'source_run_failed_preserve_for_retry' : 'await_source_run_completion';
  const evidence = { identity, artifactDigest: artifact.digest, bytes: artifact.size_in_bytes,
    releaseId: release.id, assets };
  const fingerprint = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
  return { state, eligible, deletionEnabled: false, ...evidence, fingerprint,
    releaseUrl: release.html_url, approval: approvalPhrase(identity), inspection };
}

export async function executeApprovedCleanup(adapter, options, requestApproval) {
  const plan = await prepareCleanup(adapter, options);
  requireEvidence(plan.eligible, 'source_run_not_successfully_completed');
  requireEvidence(typeof requestApproval === 'function', 'per_artifact_approval_required');
  const answer = await requestApproval(plan);
  requireEvidence(answer === plan.approval, 'per_artifact_approval_required');
  // Re-read all API evidence after approval. The cached payload is bound to the
  // unchanged immutable ZIP digest; changed IDs, digests, or publication fail closed.
  const fresh = await prepareCleanup(adapter, options, plan.inspection);
  requireEvidence(fresh.eligible && fresh.fingerprint === plan.fingerprint, 'evidence_changed_after_approval');
  const target = `repos/${SOURCE_REPO}/actions/artifacts/${plan.identity.artifactId}`;
  const response = await adapter.delete(target);
  requireEvidence(response.status === 204, 'artifact_delete_not_confirmed');
  const remaining = await adapter.getAllowMissing(target);
  requireEvidence(remaining.status === 404, 'artifact_absence_not_confirmed');
  return { state: 'deleted', id: plan.identity.artifactId, runId: plan.identity.runId, bytes: plan.bytes };
}

// ZIP payloads are inspected, never extracted or executed. Reject traversal,
// encrypted entries and symbolic links, and stream hashes without loading the tarball.
export const ZIP_INSPECTOR = String.raw`
import hashlib, json, os, stat, sys, zipfile
def digest(stream):
 h=hashlib.sha256()
 while True:
  chunk=stream.read(1024*1024)
  if not chunk: break
  h.update(chunk)
 return 'sha256:'+h.hexdigest()
path=sys.argv[1]
with open(path,'rb') as f: zip_digest=digest(f)
files=[]; manifest=None
with zipfile.ZipFile(path) as z:
 infos=z.infolist()
 if len(infos)!=2: raise ValueError('expected exactly two payload files')
 for info in infos:
  if info.is_dir() or '/' in info.filename or chr(92) in info.filename or info.flag_bits & 1 or stat.S_ISLNK(info.external_attr >> 16): raise ValueError('unsafe ZIP entry')
  with z.open(info) as f: sha=digest(f)
  files.append({'name':info.filename,'size':info.file_size,'digest':sha,'regular':True})
  if info.filename.endswith('.manifest.json'):
   if info.file_size>65536: raise ValueError('unexpected manifest size')
   manifest=json.loads(z.read(info))
print(json.dumps({'zipDigest':zip_digest,'zipBytes':os.path.getsize(path),'files':files,'manifest':manifest}))
`;

export function inspectLocalArtifactZip(path) {
  const result = spawnSync('python3', ['-c', ZIP_INSPECTOR, path], { encoding: 'utf8' });
  requireEvidence(result.status === 0, 'payload_inspection_failed');
  return JSON.parse(result.stdout);
}

export function createGitHubAdapter() {
  // Public evidence must not depend on a source-repository token having
  // cross-repository access. No credential is sent on this request.
  function publicRelease(path) {
    return new Promise((resolveResponse, reject) => {
      const request = httpsGet(`https://api.github.com/${path}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'orbit-helper-cleanup-verification' },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          try {
            requireEvidence(response.statusCode === 200, 'public_release_evidence_unavailable');
            resolveResponse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) { reject(error); }
        });
        response.on('error', reject);
      });
      request.on('error', reject);
    });
  }
  function request(method, path, allowMissing = false) {
    const result = spawnSync('gh', ['api', '--include', '--method', method, path], { encoding: 'utf8' });
    const status = Number(result.stdout?.match(/^HTTP\/\S+\s+(\d+)/m)?.[1]);
    requireEvidence((result.status === 0 && (status === 200 || status === 204))
      || (allowMissing && status === 404), 'github_request_failed');
    const separator = result.stdout.search(/\r?\n\r?\n/);
    const body = separator < 0 ? '' : result.stdout.slice(separator).trim();
    return { status, body: body ? JSON.parse(body) : null };
  }
  return {
    get: async path => path.startsWith(`repos/${RELEASE_REPO}/releases/tags/`)
      ? publicRelease(path) : request('GET', path).body,
    getAllowMissing: async path => request('GET', path, true),
    delete: async path => request('DELETE', path),
    inspectArtifact: async artifactId => {
      const scratch = join(process.cwd(), '.orbit', 'tmp');
      mkdirSync(scratch, { recursive: true });
      const directory = mkdtempSync(join(scratch, 'helper-cleanup-'));
      const archive = join(directory, 'artifact.zip');
      try {
        const fd = openSync(archive, 'w');
        let result;
        try { result = spawnSync('gh', ['api', `repos/${SOURCE_REPO}/actions/artifacts/${artifactId}/zip`], { stdio: ['ignore', fd, 'pipe'] }); }
        finally { closeSync(fd); }
        requireEvidence(result.status === 0, 'artifact_download_failed');
        return inspectLocalArtifactZip(archive);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    },
  };
}

export function parseCleanupArguments(argv) {
  const options = {}; let execute = false;
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--delete') { requireEvidence(!execute, 'duplicate_argument'); execute = true; continue; }
    const field = { '--artifact-id': 'artifactId', '--run-id': 'runId', '--version': 'version' }[key];
    requireEvidence(field && options[field] === undefined && argv[index + 1], 'invalid_argument');
    options[field] = field === 'version' ? argv[++index] : Number(argv[++index]);
  }
  return { options: cleanupIdentity(options), execute };
}

export async function main(argv = process.argv.slice(2)) {
  const { options, execute } = parseCleanupArguments(argv);
  // No noninteractive flag or environment variable can authorize a deletion.
  requireEvidence(!execute || (process.stdin.isTTY && process.stdout.isTTY), 'interactive_per_artifact_approval_required');
  const adapter = createGitHubAdapter();
  if (!execute) {
    const { inspection, ...plan } = await prepareCleanup(adapter, options);
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const result = await executeApprovedCleanup(adapter, options, async plan => {
    console.log(JSON.stringify({ ...plan, inspection: undefined }, null, 2));
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { return await prompt.question(`Permanently delete only this artifact? Type ${plan.approval}: `); }
    finally { prompt.close(); }
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(JSON.stringify({ state: 'blocked_artifact_preserved', reason: error.code || 'verification_failed' })); process.exitCode = 1; });
}
