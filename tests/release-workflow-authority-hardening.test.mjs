import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = relative => readFileSync(new URL('../' + relative, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

function between(source, start, end = null) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing section: ${start}`);
  const to = end ? source.indexOf(end, from + start.length) : source.length;
  assert.notEqual(to, -1, `missing section boundary: ${end}`);
  return source.slice(from, to);
}

test('CI keeps candidate execution read-only and records authority in an isolated job', () => {
  const workflow = read('.github/workflows/ci.yml');
  const header = between(workflow, 'permissions:', '\njobs:');
  const candidateJobs = between(workflow, '  changes:', '  record-tested-commit:');
  const recorder = between(workflow, '  record-tested-commit:', '  weekly-electron-abi-suite:');

  assert.match(header, /contents: read/);
  assert.doesNotMatch(header, /contents: write/);
  assert.doesNotMatch(candidateJobs, /contents: write/);
  assert.match(candidateJobs, /persist-credentials: false/);
  assert.match(candidateJobs, /actual_sha="\$\(git rev-parse HEAD\)"/);
  assert.match(candidateJobs, /git tag --points-at "\$REQUESTED_FULL_SUITE_REF"/);
  assert.match(candidateJobs, /full_suite_ref must be the exact commit of a version tag/);
  assert.match(candidateJobs, /git show "\$REQUESTED_FULL_SUITE_REF:package\.json"/);
  assert.match(recorder, /permissions:\n\s+contents: write/);
  assert.match(recorder, /github\.ref == 'refs\/heads\/master'/);
  assert.doesNotMatch(recorder, /actions\/checkout|npm (?:ci|run)|git push/);
  assert.match(recorder, /gh api --method POST .*git\/refs/);
});

test('Linux helper uses trusted workflow code, binds the exact tag commit, and isolates its release token', () => {
  const workflow = read('.github/workflows/linux-helper.yml');
  const authorize = between(workflow, '  authorize:', '  package:');
  const packageJob = between(workflow, '  package:', '  publish:');
  const publish = between(workflow, '  publish:');

  assert.match(workflow, /tag:\n\s+description:[^\n]+\n\s+required: true/);
  assert.match(authorize, /WORKFLOW_REF.*github\.ref/);
  assert.match(authorize, /refs\/heads\/master/);
  assert.match(authorize, /\^v\[0-9\]\+\\\.\[0-9\]\+/);
  assert.match(authorize, /git\/ref\/tags\/\$REQUESTED_TAG/);
  assert.match(authorize, /requires an annotated release tag/);
  assert.match(authorize, /compare\/\$resolved_sha\.\.\.master/);
  assert.doesNotMatch(authorize, /ci-full-suite\/\$resolved_sha/);
  assert.match(packageJob, /ref: \$\{\{ needs\.authorize\.outputs\.sha \}\}/);
  assert.match(packageJob, /persist-credentials: false/);
  assert.doesNotMatch(packageJob, /ORBIT_RELEASES_TOKEN/);
  assert.match(publish, /ORBIT_RELEASES_TOKEN/);
  assert.match(publish, /REPO: Badmrpotatohead\/orbit-releases/);
  assert.doesNotMatch(publish, /actions\/checkout|npm (?:ci|run)/);

  const publisher = read('scripts/publish-release.mjs');
  assert.match(publisher, /'--ref', 'master'/);
  assert.match(publisher, /`tag=\$\{tag\}`/);
});

test('macOS pull-request candidate code cannot read a persisted checkout credential', () => {
  const workflow = read('.github/workflows/mac-native.yml');
  const changes = between(workflow, '  changes:', '  native-dependency-bootstrap:');
  const checkoutCount = (workflow.match(/uses: actions\/checkout@v4/g) || []).length;
  const credentialCount = (workflow.match(/persist-credentials: false/g) || []).length;
  assert.equal(checkoutCount, 2);
  assert.equal(credentialCount, checkoutCount);
  assert.doesNotMatch(changes, /git fetch/);
  assert.match(changes, /git cat-file -e.*run_native=true/s);
});

test('release authority binds a trusted workflow, version tag, performance run, and candidate SHA', () => {
  const workflow = read('.github/workflows/release.yml');
  const resolve = between(workflow, '  resolve-release:', '  full-suite-authority:');
  const suite = between(workflow, '  full-suite-authority:', '  performance-authority:');
  const performance = between(workflow, '  performance-authority:');

  assert.match(workflow, /permissions:\n\s+actions: read\n\s+contents: read/);
  assert.match(resolve, /WORKFLOW_REF.*github\.ref/);
  assert.match(resolve, /refs\/heads\/master/);
  assert.match(resolve, /commits\/\$RELEASE_TAG/);
  assert.match(resolve, /git\/ref\/tags\/\$RELEASE_TAG/);
  assert.match(resolve, /Tag \$RELEASE_TAG does not match package version/);
  assert.match(suite, /permissions:\n\s+actions: write\n\s+contents: read/);
  assert.doesNotMatch(suite, /actions\/checkout|npm (?:ci|run)/);
  assert.match(performance, /\.github\/workflows\/performance-release-authority\.yml/);
  assert.match(performance, /head_branch -ne "master"/);
  assert.match(performance, /head_sha -ne \$env:EXPECTED_AUTHORITY_SHA/);
  assert.match(performance, /ref: \$\{\{ needs\.resolve-release\.outputs\.release_sha \}\}/);
  assert.match(performance, /authority\/scripts\/performance-release-authority-gate\.mjs/);
  assert.match(performance, /--candidate-root/);
});

test('performance workflow qualifies an immutable candidate then revalidates with trusted code', () => {
  const workflow = read('.github/workflows/performance-release-authority.yml');
  const authorize = between(workflow, '  authorize:', '  qualify-windows:');
  const qualify = between(workflow, '  qualify-windows:', '  trusted-revalidation:');
  const revalidate = between(workflow, '  trusted-revalidation:');
  const gate = read('scripts/performance-release-authority-gate.mjs');

  assert.match(authorize, /WORKFLOW_REF.*github\.ref/);
  assert.match(authorize, /refs\/heads\/master/);
  assert.match(authorize, /commits\/\$CANDIDATE_TAG/);
  assert.match(authorize, /git\/ref\/tags\/\$CANDIDATE_TAG/);
  assert.match(qualify, /ref: \$\{\{ needs\.authorize\.outputs\.sha \}\}/);
  assert.match(qualify, /persist-credentials: false/);
  assert.match(revalidate, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(revalidate, /path: authority/);
  assert.match(revalidate, /path: candidate/);
  assert.match(revalidate, /--candidate-root/);
  assert.match(gate, /ORBIT_PERFORMANCE_CANDIDATE_ROOT/);
  assert.match(gate, /captureCandidateIdentity\(\{ root: candidateRoot \}\)/);
});
