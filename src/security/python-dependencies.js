import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir, devNull } from 'node:os';
import { join } from 'node:path';
import { hash, readSecurityFile, scrubSecurity } from './safety.js';
import { ensureWindowsPrivateAcl } from './windows-private-acl.js';

// Only literal pins are materialized. Includes, URLs, markers, editable installs,
// and index directives never reach pip-audit or a dependency resolver.
const PYTHON_PIN = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*([0-9]+(?:\.[0-9]+)*(?:(?:a|b|rc)[0-9]+)?(?:\.post[0-9]+)?(?:\.dev[0-9]+)?)$/i;
const MAX_PYTHON_PINS = 300;
const normalizedName = value => String(value).toLowerCase().replace(/[-_.]+/g, '-');
const pinKey = pin => `${normalizedName(pin.name)}==${pin.version}`;

export function parseSecurityPythonPins(source) {
  const pins = new Map();
  const lines = String(source).split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(PYTHON_PIN);
    if (!match || match[1].length > 214 || match[2].length > 128) return { issue: true, reason: `Line ${index + 1} needs manual review: only literal package==version entries are audited.`, pins: [] };
    const name = normalizedName(match[1]);
    const prior = pins.get(name);
    if (prior && prior.version !== match[2]) return { issue: true, reason: 'Conflicting package pins require manual review.', pins: [] };
    if (!prior) pins.set(name, { name, version: match[2], line: index + 1 });
    if (pins.size > MAX_PYTHON_PINS) return { issue: true, reason: `Requirements exceed the ${MAX_PYTHON_PINS}-package audit limit.`, pins: [] };
  }
  return { issue: false, pins: [...pins.values()] };
}

function pythonAuditEnvironment() {
  const env = {};
  // runBoundedCommand merges overrides with the host environment. Undefined
  // removes inherited pip output/index and Python import configuration.
  for (const key of Object.keys(process.env)) if (/^(?:PIP_|PIP_AUDIT_|PYTHON)/i.test(key)) env[key] = undefined;
  return { ...env, PIP_CONFIG_FILE: devNull, NETRC: devNull, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' };
}

function pipAuditGap(descriptor) {
  const status = descriptor?.status || 'missing';
  if (status === 'missing') return "Python dependency auditing didn't run: pip-audit is not installed.";
  if (status === 'python-missing') return "Python dependency auditing didn't run: pip-audit needs a supported Python installation.";
  if (status === 'unsupported-version') return "Python dependency auditing didn't run: pip-audit has an unsupported version.";
  if (status === 'unsupported-platform') return "Python dependency auditing didn't run: pip-audit is unsupported on this platform.";
  return "Python dependency auditing didn't run: pip-audit failed readiness checks.";
}

export async function auditPythonRequirements({ root, relativePath, signal, limits, runCommand, temporaryRoot = tmpdir(), executionDescriptor = null }) {
  const findings = [];
  const metadata = { engine: 'pip-audit', ecosystem: 'PyPI', registryNetwork: false, dependencyResolution: 'disabled', scope: 'Only package versions listed in this requirements file; unlisted dependencies are not checked.' };
  const finish = (status, reason, cancelled = false) => ({ findings, coverage: [{ scanner: 'dependencies', path: relativePath, status, ...(reason ? { reason } : {}), metadata }], issue: status === 'gap', cancelled });
  if (signal?.aborted) return finish('gap', 'Cancelled before Python dependency audit.', true);
  let source;
  try { source = await readSecurityFile(root, relativePath, { maxBytes: limits.maxFileBytes }); }
  catch { return finish('gap', 'Requirements could not be read within the scan boundary.'); }
  const parsed = parseSecurityPythonPins(source.content);
  if (parsed.issue) return finish('gap', parsed.reason);
  if (!parsed.pins.length) return finish('not_applicable', 'No package pins were listed.');
  if (executionDescriptor && executionDescriptor.status !== 'ready') return finish('gap', pipAuditGap(executionDescriptor));
  let workspace;
  try {
    workspace = await mkdtemp(join(temporaryRoot, 'orbit-security-python-'));
    // Windows ignores the POSIX modes below; make the workspace DACL private
    // before any file is materialized in it, or stop with a coverage gap.
    if (process.platform === 'win32') ensureWindowsPrivateAcl(workspace, { directory: true, label: 'Python audit workspace' });
    const inputPath = join(workspace, 'requirements.txt');
    const cachePath = join(workspace, 'cache');
    await mkdir(cachePath, { mode: 0o700 });
    await writeFile(inputPath, parsed.pins.map(pinKey).join('\n') + '\n', { mode: 0o600 });
    const args = ['--requirement', inputPath, '--no-deps', '--disable-pip', '--strict', '--format', 'json', '--vulnerability-service', 'pypi', '--progress-spinner', 'off', '--desc', 'on', '--aliases', 'on', '--cache-dir', cachePath];
    const command = executionDescriptor?.command || 'pip-audit';
    const prefix = executionDescriptor?.prefix || [];
    if (executionDescriptor?.version) metadata.version = executionDescriptor.version;
    const result = await runCommand({ command, args: [...prefix, ...args], cwd: workspace, env: pythonAuditEnvironment(), signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: limits.maxCommandOutputBytes, label: 'security:pip-audit' });
    metadata.registryNetwork = !result.error || result.error.code !== 'ENOENT';
    metadata.exitCode = result.code ?? result.status ?? null;
    if (result.cancelled || signal?.aborted) return finish('gap', 'Python dependency audit was cancelled.', true);
    if (result.error || result.timedOut || ![0, 1].includes(metadata.exitCode)) return finish('gap', "Python dependency auditing didn't run: pip-audit failed during the scan.");
    let output;
    try { output = JSON.parse(String(result.stdout || '')); } catch { return finish('gap', 'pip-audit returned malformed output.'); }
    if (!output || !Array.isArray(output.dependencies)) return finish('gap', 'pip-audit returned malformed output.');
    const expected = new Map(parsed.pins.map(pin => [pinKey(pin), pin]));
    const seen = new Set();
    let incomplete = output.dependencies.length > MAX_PYTHON_PINS;
    for (const dependency of output.dependencies.slice(0, MAX_PYTHON_PINS)) {
      if (!dependency || typeof dependency.name !== 'string' || typeof dependency.version !== 'string') { incomplete = true; continue; }
      const key = pinKey(dependency);
      const pin = expected.get(key);
      if (!pin || seen.has(key) || !Array.isArray(dependency.vulns) || dependency.skip_reason) { incomplete = true; continue; }
      seen.add(key);
      const seenAdvisories = new Set();
      if (dependency.vulns.length > 200) incomplete = true;
      for (const vulnerability of dependency.vulns.slice(0, 200)) {
        if (!vulnerability || typeof vulnerability.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,160}$/.test(vulnerability.id)) { incomplete = true; continue; }
        if (seenAdvisories.has(vulnerability.id)) continue;
        seenAdvisories.add(vulnerability.id);
        if (findings.length >= 2000) { incomplete = true; continue; }
        const ruleId = `pypi:${vulnerability.id}`;
        const fingerprint = hash(['cve', ruleId, relativePath, pin.name]);
        const fixVersions = (Array.isArray(vulnerability.fix_versions) ? vulnerability.fix_versions : []).filter(value => typeof value === 'string' && value.length <= 128 && PYTHON_PIN.test(`${pin.name}==${value}`)).slice(0, 20);
        findings.push(scrubSecurity({ id: fingerprint, fingerprint, type: 'cve', ruleId, path: relativePath, container: pin.name,
          title: `${pin.name} has a known dependency vulnerability`, impact: String(vulnerability.description || 'This package version has a published security advisory. Review the advisory and its affected behavior.').slice(0, 800), severity: 'important',
          occurrences: [{ path: relativePath, line: pin.line, evidence: `${pin.name}==${pin.version} — ${vulnerability.id}` }],
          remediation: { ecosystem: 'PyPI', currentVersion: pin.version, fixVersions, advisory: `https://osv.dev/vulnerability/${encodeURIComponent(vulnerability.id)}`,
            summary: 'Review the advisory and update the pinned Python dependency.', steps: ['Choose a compatible release that fixes the advisory.', 'Update the requirements pin and regenerate related lockfiles if this project uses them.', 'Run the Python regression tests and re-audit the requirements file.'] },
        }));
      }
    }
    if (seen.size !== expected.size || incomplete) return finish('gap', 'pip-audit did not report all listed packages and advisories within the scan limits.');
    metadata.packages = seen.size;
    return finish('scanned', 'Checked listed Python pins; dependency resolution and installation were disabled.');
  } catch { return finish('gap', signal?.aborted ? 'Python dependency audit was cancelled.' : 'Python dependency audit could not complete.', Boolean(signal?.aborted)); }
  finally { if (workspace) await rm(workspace, { recursive: true, force: true }).catch(() => {}); }
}
