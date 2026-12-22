// Built-in Windows Authenticode verifier (#7509).
//
// Part 2 of the per-kind verification sequence. It reuses the closed result
// vocabulary and the capability-negotiation shape established by #7508.
//
// WHAT THIS IS NOT
// ----------------
// scripts/verify-asar.mjs already runs on Windows builds and is untouched by
// this module. It answers a completely different question: "is the packaged
// app.asar internally consistent — do the index offsets still yield parseable
// files?" That is archive integrity. It says nothing about whether the shipped
// .exe carries a valid Authenticode signature, and a signature check says
// nothing about whether the asar index desynced. Both run; neither substitutes
// for the other.
//
// TWO CHECKS, NOT ONE
// -------------------
// This module produces TWO separately named outcomes from a single signtool
// invocation, because the distinction is operationally real:
//
//   windows-authenticode    Is there a cryptographically valid Authenticode
//                           signature whose certificate chains to a trusted
//                           root, over bytes that still match the file?
//                           (WinVerifyTrust; signtool verify /pa)
//
//   windows-signer-policy   Is the leaf certificate that signed it the signer
//                           this project is configured to ship under?
//
// A build signed with a developer's own certificate, a leaked third-party
// certificate, or another organisation's Trusted Signing profile passes the
// first and fails the second. Merging them would let "a valid signature
// exists" read as "we signed it". Conversely the two have different
// availability: validity is answerable on any Windows host with the SDK, while
// the policy question cannot be answered at all unless an expected signer is
// configured — and in this repository today it is not (see below). Merged,
// that missing configuration would drag a real, obtainable validity verdict
// down to not-run. Split, the validity verdict survives and the policy gap is
// named as a gap.
//
// WHERE THE SIGNER POLICY COMES FROM (traced, not invented)
// ---------------------------------------------------------
// Existing configured signer facts in this codebase, in the order this module
// consults them:
//
//  1. ORBIT_WINDOWS_EXPECTED_SIGNER — operator override, the same shape as the
//     existing SIGNTOOL_PATH / ORBIT_APKSIGNER provisioning seams.
//  2. package.json -> build.win.publisherName — electron-builder's own
//     signer-identity field. electron-builder embeds it in the NSIS installer
//     and matches it against the uninstaller's certificate subject at install
//     time, so it is already a signer-trust policy in the tool this project
//     builds with. **It is not set in this repository today**, which is why
//     the policy check currently reports not-run:verifier-unavailable rather
//     than a verdict.
//
// Deliberately NOT used as a subject match: build/artifact-signing-metadata.json
// (`CodeSigningAccountName` / `CertificateProfileName`, read today by
// configuredSignerLabel() in scripts/windows-sign-batch.cjs). That file names
// the Azure Trusted Signing *profile* that requests the certificate; the
// profile name is not the certificate's subject, and mapping one to the other
// would be exactly the invented policy this must not introduce. It is reported
// as context only, so a reader can see which profile was supposed to sign.
//
// Also not reusable: the `trustedSigners` map in src/linux-node-updater.js. It
// is an Ed25519 registry for WSL node update manifests — a different trust
// domain with different key material, not X.509 Authenticode subjects.

import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { spawn } from '../instrumented-child-process.js';
import { SIGNING_STATUS, readSigningReport } from './artifact-signing-outcome.js';
import {
  VERIFICATION_FAILED,
  VERIFICATION_NOT_APPLICABLE,
  VERIFICATION_NOT_RUN,
  VERIFICATION_PASSED,
  VERIFIER_UNAVAILABLE_REASONS,
  createVerificationOutcome,
  worstVerificationResult,
} from './build-verification-result.js';

export const WINDOWS_SIGNATURE_VERIFIER_NAME = 'windows-authenticode';
export const WINDOWS_SIGNER_POLICY_VERIFIER_NAME = 'windows-signer-policy';
export const WINDOWS_VERIFIER_TOOL = 'signtool';

// Artifact kinds this verifier claims: the PE/MSI shapes WinVerifyTrust can
// speak about. `installer` is what release-detect proposes for an
// electron-builder Windows target.
export const WINDOWS_VERIFIER_SUPPORTED_KINDS = Object.freeze(['installer', 'exe', 'nsis', 'msi']);

// Windows kinds this verifier does NOT cover. Listed so the gap shows up in
// the build row instead of being discovered as a confusing tool failure.
export const WINDOWS_VERIFIER_UNSUPPORTED_KINDS = Object.freeze(['zip', 'package', 'appx', 'msix', 'portable']);

// Where signed Windows artifacts conventionally land, relative to the build
// root. Searched only when nothing already named one.
export const WINDOWS_SEARCH_ROOTS = Object.freeze(['dist']);
const SIGNED_EXTENSIONS = Object.freeze(['.exe', '.msi']);
const MAX_ARTIFACTS = 8;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

// The Windows SDK bin root that scripts/windows-sign-batch.cjs already
// searches. Kept in sync with it through the lazy require below; this constant
// is only the fallback when Orbit's own scripts/ directory is not reachable
// (for example when verifying a non-Orbit project from a trimmed install).
const SDK_BIN_ROOT = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';

function outcomeFor(verifier, result, { reason = '', detail = '', artifactKind = '', artifacts = [] } = {}) {
  return createVerificationOutcome({ verifier, result, reason, detail, artifactKind, artifacts });
}

function signatureOutcome(result, options) {
  return outcomeFor(WINDOWS_SIGNATURE_VERIFIER_NAME, result, options);
}

function policyOutcome(result, options) {
  return outcomeFor(WINDOWS_SIGNER_POLICY_VERIFIER_NAME, result, options);
}

function normalizeKind(value) {
  return String(value || '').trim().toLowerCase();
}

function isFile(path) {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path) {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function compareWindowsKitVersions(left, right) {
  const leftParts = String(left).split('.').map(part => Number.parseInt(part, 10) || 0);
  const rightParts = String(right).split('.').map(part => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const diff = (rightParts[index] || 0) - (leftParts[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Locate signtool.exe.
 *
 * Prefers the discovery already used by the signing side of the build
 * (scripts/windows-sign-batch.cjs findSignTool: SIGNTOOL_PATH first, then the
 * newest Windows Kits 10 x64 bin). Verification must look in the same place
 * signing did, so the same code answers both when it is reachable.
 *
 * Returns null when no signtool is provisioned. The caller then reports
 * not-run:verifier-unavailable; it never substitutes a parser of its own.
 */
export function locateSignTool({ env = process.env, platform = process.platform, sdkBinRoot = SDK_BIN_ROOT } = {}) {
  if (platform !== 'win32') return null;

  const configured = String(env?.SIGNTOOL_PATH || '').trim();
  if (configured && isFile(configured)) {
    return { command: configured, description: configured, source: 'SIGNTOOL_PATH' };
  }

  // Reuse the signing side's own discovery when Orbit's scripts/ is present.
  if (!configured) {
    try {
      const require = createRequire(import.meta.url);
      const batch = require('../../scripts/windows-sign-batch.cjs');
      if (typeof batch?.findSignTool === 'function') {
        const found = batch.findSignTool();
        if (found && isFile(found)) {
          return { command: found, description: found, source: 'windows-sign-batch.findSignTool' };
        }
      }
    } catch {
      // Not reachable from here; fall through to the equivalent search below.
    }
  }

  if (isDirectory(sdkBinRoot)) {
    let versions = [];
    try {
      versions = readdirSync(sdkBinRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name);
    } catch {
      versions = [];
    }
    versions.sort(compareWindowsKitVersions);
    for (const version of versions) {
      const candidate = join(sdkBinRoot, version, 'x64', 'signtool.exe');
      if (isFile(candidate)) {
        return { command: candidate, description: candidate, source: `Windows Kits/${version}` };
      }
    }
  }

  return null;
}

function manifestPaths(artifactManifest) {
  if (!Array.isArray(artifactManifest)) return [];
  return artifactManifest
    .map(entry => (typeof entry === 'string' ? entry : entry?.path || entry?.relativePath))
    .filter(Boolean)
    .map(String);
}

function hasSignedExtension(path) {
  const lower = String(path || '').toLowerCase();
  return SIGNED_EXTENSIONS.some(ext => lower.endsWith(ext));
}

function isInstallerFileName(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.msi')) return true;
  return lower.endsWith('.exe') && lower.includes('setup');
}

/**
 * pkg writes dist/wake-receiver.exe before electron-builder copies it into
 * win-unpacked/resources/. orbit-release.json's `dist/*.exe` glob therefore
 * names an intermediate that does not ship. The verifier judges the installer
 * and the unpacked tree, not that pkg output.
 */
export function isWindowsPackagingIntermediate(filePath, buildRoot) {
  const distDir = resolve(String(buildRoot || '.'), 'dist');
  const resolved = resolve(String(filePath || ''));
  if (dirname(resolved).toLowerCase() !== distDir.toLowerCase()) return false;
  return hasSignedExtension(resolved) && !isInstallerFileName(basename(resolved));
}

function collectDirectSignables(dir, found) {
  if (found.length >= MAX_ARTIFACTS || !isDirectory(dir)) return;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (found.length >= MAX_ARTIFACTS) return;
    if (!entry.isFile() || !hasSignedExtension(entry.name)) continue;
    found.push(join(dir, entry.name));
  }
}

function collectUnpackedSignables(distDir, found) {
  let entries = [];
  try {
    entries = readdirSync(distDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (found.length >= MAX_ARTIFACTS) return;
    if (!entry.isDirectory()) continue;
    if (!entry.name.toLowerCase().endsWith('-unpacked')) continue;
    const unpacked = join(distDir, entry.name);
    collectDirectSignables(unpacked, found);
    collectDirectSignables(join(unpacked, 'resources'), found);
  }
}

function collectShippedFromDist(distDir, found) {
  let entries = [];
  try {
    entries = readdirSync(distDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (found.length >= MAX_ARTIFACTS) return;
    if (entry.isFile() && isInstallerFileName(entry.name)) {
      found.push(join(distDir, entry.name));
    }
  }
  collectUnpackedSignables(distDir, found);
}

/**
 * Locate the shipped Windows artifacts to verify. A configured uploadArtifact
 * wins, then the declared build manifest filtered to what actually ships
 * (installer / unpacked tree — not pkg intermediates such as
 * dist/wake-receiver.exe). dist/ is searched when neither named a shipped
 * .exe or .msi. Declared `dist/*.exe` globs never include
 * win-unpacked/resources copies, so those are added from disk when present.
 */
export function locateWindowsArtifacts({ root, artifactManifest = [], targetConfig = {} } = {}) {
  const buildRoot = resolve(String(root || '.'));
  const distDir = join(buildRoot, 'dist');

  const configured = String(targetConfig?.uploadArtifact || '').trim();
  if (configured && hasSignedExtension(configured)) {
    const full = isAbsolute(configured) ? configured : resolve(buildRoot, configured);
    if (isFile(full) && !isWindowsPackagingIntermediate(full, buildRoot)) return [full];
  }

  const declared = manifestPaths(artifactManifest)
    .filter(hasSignedExtension)
    .map(path => (isAbsolute(path) ? path : resolve(buildRoot, path)))
    .filter(isFile)
    .filter(path => !isWindowsPackagingIntermediate(path, buildRoot));

  const found = [];
  if (declared.length) {
    found.push(...declared);
    if (isDirectory(distDir)) collectUnpackedSignables(distDir, found);
  } else {
    for (const searchRoot of WINDOWS_SEARCH_ROOTS) {
      const dir = join(buildRoot, searchRoot);
      if (isDirectory(dir)) collectShippedFromDist(dir, found);
      if (found.length >= MAX_ARTIFACTS) break;
    }
  }
  return [...new Set(found)].slice(0, MAX_ARTIFACTS);
}

/**
 * Read the Azure Trusted Signing profile this project's build is configured to
 * sign through. REPORTING CONTEXT ONLY — a certificate-profile name is not a
 * certificate subject, so this never participates in the policy match.
 */
export function readConfiguredSigningProfile({ root } = {}) {
  const metadataPath = join(resolve(String(root || '.')), 'build', 'artifact-signing-metadata.json');
  if (!isFile(metadataPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(metadataPath, 'utf8'));
    const account = String(raw?.CodeSigningAccountName || '').trim();
    const profile = String(raw?.CertificateProfileName || '').trim();
    if (!account && !profile) return null;
    return { account, profile, source: 'build/artifact-signing-metadata.json' };
  } catch {
    return null;
  }
}

function splitExpectedSigners(value) {
  if (Array.isArray(value)) {
    return value.map(entry => String(entry || '').trim()).filter(Boolean);
  }
  return String(value || '')
    .split(/[;\n]/)
    .map(entry => entry.trim())
    .filter(Boolean);
}

/**
 * Resolve the configured expected signer, or report that none is configured.
 *
 * Returns { configured, expected, source, searched }. `configured` is false
 * when nothing in this repository names an expected certificate subject — the
 * honest state of this project today.
 */
export function resolveWindowsSignerPolicy({ root, env = process.env } = {}) {
  const buildRoot = resolve(String(root || '.'));
  const searched = ['ORBIT_WINDOWS_EXPECTED_SIGNER', 'package.json build.win.signtoolOptions.publisherName', 'package.json build.win.publisherName'];

  const override = splitExpectedSigners(env?.ORBIT_WINDOWS_EXPECTED_SIGNER);
  if (override.length) {
    return { configured: true, expected: override, source: 'ORBIT_WINDOWS_EXPECTED_SIGNER', searched };
  }

  const packagePath = join(buildRoot, 'package.json');
  if (isFile(packagePath)) {
    try {
      const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
      const modernPublisherName = splitExpectedSigners(pkg?.build?.win?.signtoolOptions?.publisherName);
      if (modernPublisherName.length) {
        return { configured: true, expected: modernPublisherName, source: 'package.json build.win.signtoolOptions.publisherName', searched };
      }
      const publisherName = splitExpectedSigners(pkg?.build?.win?.publisherName);
      if (publisherName.length) {
        return { configured: true, expected: publisherName, source: 'package.json build.win.publisherName', searched };
      }
    } catch {
      // A package.json this module cannot parse is not a policy; fall through.
    }
  }

  return { configured: false, expected: [], source: null, searched };
}

// ---- signtool output parsing ---------------------------------------------
//
// Measured against Windows Kits 10.0.26100.0 signtool.exe on 2026-09-14 with
// three real fixtures on this host:
//   * embedded-signed, trusted, timestamped (C:\Program Files\nodejs\node.exe)
//       exit 0, "Successfully verified: <path>", full "Signing Certificate
//       Chain:" block whose last "Issued to:" is the leaf ("OpenJS Foundation")
//   * that same binary with one byte flipped at 0x2000
//       exit 1, "SignTool Error: WinVerifyTrust returned error: 0x80096010
//                The digital signature of the object did not verify."
//   * a binary with no embedded signature (C:\Windows\System32\notepad.exe,
//     which is catalog-signed only)
//       exit 1, "SignTool Error: No signature found."
// A non-PE file (drivers\etc\hosts) exits 1 with "This file format cannot be
// verified because it is not recognized."
//
// Note on catalog signatures: `verify /pa` asks only about the embedded
// signature. Release artifacts from electron-builder are embedded-signed, so an
// artifact with no embedded signature is a genuine failure here, not a gap.

const CHAIN_HEADER = /^Signing Certificate Chain:/i;
const CHAIN_TERMINATOR = /^(The signature is timestamped:|Timestamp Verified by:|Successfully verified:|Signature Index:|Number of files)/i;
const ISSUED_TO = /^Issued to:\s*(.+?)\s*$/i;

/**
 * Extract the leaf certificate subject from every "Signing Certificate Chain:"
 * block signtool printed. The chain is printed root-first with increasing
 * indentation, so the last "Issued to:" before the block terminates is the
 * signer. Timestamp chains are excluded: they belong to the timestamp
 * authority, not the signer.
 */
export function parseSignerSubjects(output) {
  const subjects = [];
  let inChain = false;
  let current = null;
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (CHAIN_HEADER.test(line)) {
      if (current) subjects.push(current);
      inChain = true;
      current = null;
      continue;
    }
    if (!inChain) continue;
    if (CHAIN_TERMINATOR.test(line)) {
      if (current) subjects.push(current);
      inChain = false;
      current = null;
      continue;
    }
    const match = ISSUED_TO.exec(line);
    if (match) current = match[1];
  }
  if (current) subjects.push(current);
  return subjects;
}

/**
 * Translate one `signtool verify /pa /v` run into the shared vocabulary.
 *
 * signtool reports both artifact problems and invocation problems with exit 1,
 * so the verdict is read from the output. Anything this module does not
 * recognise is not-run, never a pass.
 */
export function classifySignToolVerify({ status, output, error, timedOut } = {}) {
  const text = String(output || '');
  if (timedOut) {
    return { result: VERIFICATION_FAILED, reason: '', detail: `${WINDOWS_VERIFIER_TOOL} timed out\n${text}`.trim() };
  }
  if (error) {
    return {
      result: VERIFICATION_NOT_RUN,
      reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
      detail: `${WINDOWS_VERIFIER_TOOL} could not run: ${error.message || String(error)}`,
    };
  }
  if (status === 0 && /Successfully verified:/i.test(text)) {
    return { result: VERIFICATION_PASSED, reason: '', code: 'verified', detail: text };
  }
  if (/No signature found/i.test(text)) {
    // Distinguished from a bad signature: an artifact from a build that
    // never attempted signing is a different situation, resolved by the
    // caller against the build's own signing report.
    return {
      result: VERIFICATION_FAILED,
      reason: '',
      code: 'unsigned',
      detail: `no embedded Authenticode signature\n${text}`.trim(),
    };
  }
  if (/WinVerifyTrust returned error/i.test(text)) {
    return { result: VERIFICATION_FAILED, reason: '', code: 'signature-invalid', detail: text };
  }
  if (/file format cannot be verified/i.test(text) || /is not\s+recognized/i.test(text)) {
    // The tool ran and reported that the artifact itself cannot carry an
    // Authenticode signature. That is a verdict about the artifact.
    return { result: VERIFICATION_FAILED, reason: '', code: 'unverifiable-format', detail: text };
  }
  if (status === 0) {
    // Exit 0 with output this module does not recognise: refuse to read it as
    // a pass rather than assume one.
    return {
      result: VERIFICATION_NOT_RUN,
      reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
      detail: `${WINDOWS_VERIFIER_TOOL} exited 0 without a recognised verdict:\n${text}`,
    };
  }
  return {
    result: VERIFICATION_NOT_RUN,
    reason: VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
    detail: `${WINDOWS_VERIFIER_TOOL} exited ${status} without a signature verdict (tool or invocation problem, not an artifact verdict):\n${text}`,
  };
}

function normalizeSubject(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Does this signer satisfy the configured policy? Exact subject match after
 * whitespace/case normalisation — no prefix, substring or wildcard matching,
 * because a loose match is how an attacker-chosen subject slips through.
 */
export function signerMatchesPolicy(subject, expected = []) {
  const normalized = normalizeSubject(subject);
  if (!normalized) return false;
  return expected.some(candidate => normalizeSubject(candidate) === normalized);
}

/**
 * Did this build actually attempt to sign?
 *
 * scripts/windows-sign-batch.cjs already encodes the project's configured
 * signing policy: signing is mandatory in CI (it throws when the Azure
 * credentials are missing) and explicitly optional outside it, where it warns
 * "unsigned local build" and records each file as
 * `unsigned_credentials_unavailable` in the report at ORBIT_SIGNING_REPORT_PATH.
 *
 * When that report says signing was never attempted, an artifact with no
 * embedded signature is the build's own expected outcome rather than a
 * signature that failed to verify. It becomes not-run:signing-not-attempted —
 * still never a pass, still unpublishable, but not a false failure on every
 * developer machine. A signature that exists and does NOT verify is always a
 * failure regardless of this, and so is an unsigned artifact from a build that
 * did have credentials.
 *
 * Evidence only: with no report this returns attempted=true, so the default is
 * the strict reading.
 */
export function describeSigningAttempt({ signingReportPath } = {}) {
  const report = readSigningReport(signingReportPath);
  if (!report || !report.files.length) {
    return { attempted: true, evidence: 'no signing report was recorded for this build' };
  }
  const signed = report.files.filter(file => file.outcome === SIGNING_STATUS.SIGNED);
  if (signed.length) {
    return { attempted: true, evidence: `signing report records ${signed.length} signed file(s)` };
  }
  const skipped = report.files.filter(file => file.outcome === SIGNING_STATUS.UNSIGNED_CREDENTIALS_UNAVAILABLE);
  if (skipped.length === report.files.length) {
    return {
      attempted: false,
      evidence: `the build's own signing report records all ${skipped.length} file(s) as ${SIGNING_STATUS.UNSIGNED_CREDENTIALS_UNAVAILABLE}; signing was never attempted`,
    };
  }
  return { attempted: true, evidence: 'signing report does not show signing was skipped for credential reasons' };
}

/**
 * Capability negotiation for both checks. Answers "may this verifier speak
 * about this build at all, and if not, why", without running signtool.
 */
export function describeWindowsVerifierCapability({
  targetConfig = {},
  root,
  env = process.env,
  platform = process.platform,
  artifactManifest = [],
} = {}) {
  const kind = normalizeKind(targetConfig.kind);
  const targetPlatform = normalizeKind(targetConfig.platform);

  if (targetPlatform && targetPlatform !== 'win') {
    return {
      outcome: signatureOutcome(VERIFICATION_NOT_APPLICABLE, {
        artifactKind: kind,
        detail: `target platform is ${targetPlatform}, not win`,
      }),
    };
  }
  if (!WINDOWS_VERIFIER_SUPPORTED_KINDS.includes(kind)) {
    if (!targetPlatform) {
      return {
        outcome: signatureOutcome(VERIFICATION_NOT_APPLICABLE, {
          artifactKind: kind,
          detail: `artifact kind '${kind || 'unset'}' is not a Windows package`,
        }),
      };
    }
    return {
      outcome: signatureOutcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.UNSUPPORTED_ARTIFACT_KIND,
        artifactKind: kind,
        detail: `${WINDOWS_SIGNATURE_VERIFIER_NAME} covers ${WINDOWS_VERIFIER_SUPPORTED_KINDS.join(', ')} only; artifact kind '${kind || 'unset'}' is not covered (known gaps: ${WINDOWS_VERIFIER_UNSUPPORTED_KINDS.join(', ')})`,
      }),
    };
  }

  if (platform !== 'win32') {
    return {
      outcome: signatureOutcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.PLATFORM_TOOLING_UNAVAILABLE,
        artifactKind: kind,
        detail: `Authenticode verification uses WinVerifyTrust via signtool, which requires a Windows host; this node runs ${platform}`,
      }),
    };
  }

  const tool = locateSignTool({ env, platform });
  if (!tool) {
    return {
      outcome: signatureOutcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.PLATFORM_TOOLING_UNAVAILABLE,
        artifactKind: kind,
        detail: `${WINDOWS_VERIFIER_TOOL} is not provisioned on this host (checked SIGNTOOL_PATH and the Windows Kits 10 x64 bin); Authenticode verification was not attempted and no substitute check was performed`,
      }),
    };
  }

  const artifacts = locateWindowsArtifacts({ root, artifactManifest, targetConfig });
  if (!artifacts.length) {
    return {
      outcome: signatureOutcome(VERIFICATION_NOT_RUN, {
        reason: VERIFIER_UNAVAILABLE_REASONS.ARTIFACT_NOT_LOCATED,
        artifactKind: kind,
        detail: `no ${SIGNED_EXTENSIONS.join('/')} artifact was found in the build manifest or under ${WINDOWS_SEARCH_ROOTS.join(', ')} in ${resolve(String(root || '.'))}`,
      }),
    };
  }

  return { runnable: true, tool, artifacts, kind };
}

// Asynchronous child-process runner. Authenticode verification hashes the whole
// file, so it must never hold the main-process event loop.
function runTool(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolveRun, rejectRun) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      rejectRun(err);
      return;
    }
    const chunks = [];
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, Math.max(1_000, Number(timeoutMs) || 0));
    const collect = chunk => chunks.push(String(chunk || ''));
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ ...result, output: chunks.join('').trim(), timedOut });
    };
    child.on('error', err => settle({ status: null, error: err }));
    child.on('close', code => settle({ status: code, error: null }));
  });
}

/**
 * Decide the signer-policy outcome for one set of per-artifact signtool runs.
 * Pure, so the policy half is testable without a Windows host.
 *
 * `runs` is [{ artifact, result, subjects }] where `result` is the signature
 * verdict for that artifact and `subjects` the leaf subjects signtool printed.
 */
export function evaluateSignerPolicy({
  runs = [],
  policy = { configured: false, expected: [], source: null, searched: [] },
  artifactKind = '',
  artifacts = [],
  profile = null,
} = {}) {
  const profileNote = profile
    ? `configured signing profile: ${[profile.account, profile.profile].filter(Boolean).join(' / ')} (${profile.source}; reported as context — a certificate-profile name is not a certificate subject and is not matched against)`
    : '';

  if (!policy.configured) {
    return policyOutcome(VERIFICATION_NOT_RUN, {
      reason: VERIFIER_UNAVAILABLE_REASONS.SIGNER_POLICY_NOT_CONFIGURED,
      artifactKind,
      artifacts,
      detail: [
        `no expected Windows signer is configured for this project, so the signer identity presented by the artifact could not be checked against anything (searched: ${policy.searched.join(', ')})`,
        'set package.json build.win.publisherName (electron-builder\'s own signer-identity field) or ORBIT_WINDOWS_EXPECTED_SIGNER to the certificate subject this project ships under',
        runs.length ? `signer(s) presented by this build: ${[...new Set(runs.flatMap(run => run.subjects || []))].join(', ') || 'none'}` : '',
        profileNote,
      ].filter(Boolean).join('\n'),
    });
  }

  const expectedLabel = policy.expected.join(', ');
  const evaluated = runs.filter(run => run.result === VERIFICATION_PASSED);
  if (!evaluated.length) {
    return policyOutcome(VERIFICATION_NOT_RUN, {
      reason: VERIFIER_UNAVAILABLE_REASONS.NO_SIGNER_PRESENTED,
      artifactKind,
      artifacts,
      detail: [
        `expected signer ${expectedLabel} (${policy.source}), but no artifact presented a valid signature to read a signer from; see the ${WINDOWS_SIGNATURE_VERIFIER_NAME} result for why`,
        profileNote,
      ].filter(Boolean).join('\n'),
    });
  }

  const mismatches = [];
  const unreadable = [];
  for (const run of evaluated) {
    const subjects = Array.isArray(run.subjects) ? run.subjects : [];
    if (!subjects.length) {
      unreadable.push(run.artifact);
      continue;
    }
    const wrong = subjects.filter(subject => !signerMatchesPolicy(subject, policy.expected));
    if (wrong.length) mismatches.push(`${run.artifact}: signed by ${wrong.join(', ')}`);
  }

  if (mismatches.length) {
    return policyOutcome(VERIFICATION_FAILED, {
      artifactKind,
      artifacts,
      detail: [
        `signer does not match the configured policy. expected ${expectedLabel} (${policy.source}):`,
        ...mismatches,
        profileNote,
      ].filter(Boolean).join('\n'),
    });
  }
  if (unreadable.length) {
    return policyOutcome(VERIFICATION_NOT_RUN, {
      reason: VERIFIER_UNAVAILABLE_REASONS.NO_SIGNER_PRESENTED,
      artifactKind,
      artifacts,
      detail: [
        `expected signer ${expectedLabel} (${policy.source}), but no certificate subject could be read from: ${unreadable.join(', ')}`,
        profileNote,
      ].filter(Boolean).join('\n'),
    });
  }

  return policyOutcome(VERIFICATION_PASSED, {
    artifactKind,
    artifacts,
    detail: [
      `every signature is issued to the configured signer ${expectedLabel} (${policy.source})`,
      profileNote,
    ].filter(Boolean).join('\n'),
  });
}

/**
 * Verify Windows Authenticode signatures, and separately whether the signer
 * matches configured policy.
 *
 * Returns { signature, signerPolicy } — two independently named outcomes in
 * the #7508 vocabulary from one signtool invocation per artifact. Both are
 * folded into the build result by the caller; neither stands in for the other,
 * and neither touches scripts/verify-asar.mjs's archive-integrity result.
 */
export async function verifyWindowsSigning({
  targetConfig = {},
  root,
  env = process.env,
  platform = process.platform,
  artifactManifest = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signingReportPath = '',
} = {}) {
  const capability = describeWindowsVerifierCapability({ targetConfig, root, env, platform, artifactManifest });
  if (!capability.runnable) {
    const gate = capability.outcome;
    // The policy question cannot be reached when the signature check could not
    // run at all. Mirror the gate rather than inventing a second explanation.
    const mirrored = gate.notApplicable
      ? policyOutcome(VERIFICATION_NOT_APPLICABLE, { artifactKind: gate.artifactKind, detail: gate.detail })
      : policyOutcome(VERIFICATION_NOT_RUN, {
        reason: gate.reason || VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED,
        artifactKind: gate.artifactKind,
        detail: `signer policy could not be evaluated: ${gate.detail}`,
      });
    return { signature: gate, signerPolicy: mirrored };
  }

  const { tool, artifacts, kind } = capability;
  const cwd = resolve(String(root || '.'));
  const signingAttempt = describeSigningAttempt({ signingReportPath });
  const results = [];
  const details = [];
  const runs = [];
  let firstUnavailableReason = '';

  for (const artifact of artifacts) {
    let run;
    try {
      run = await runTool(tool.command, ['verify', '/pa', '/v', artifact], { cwd, env, timeoutMs });
    } catch (err) {
      run = { status: null, error: err, output: '', timedOut: false };
    }
    let classified = classifySignToolVerify(run);
    if (classified.code === 'unsigned' && !signingAttempt.attempted) {
      classified = {
        result: VERIFICATION_NOT_RUN,
        reason: VERIFIER_UNAVAILABLE_REASONS.SIGNING_NOT_ATTEMPTED,
        code: classified.code,
        detail: `${classified.detail}\n${signingAttempt.evidence}`,
      };
    }
    const subjects = classified.result === VERIFICATION_PASSED ? parseSignerSubjects(run.output) : [];
    results.push(classified.result);
    runs.push({ artifact, result: classified.result, subjects });
    if (classified.result === VERIFICATION_NOT_RUN && !firstUnavailableReason) {
      firstUnavailableReason = classified.reason || VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED;
    }
    const signerNote = subjects.length ? ` (signed by ${subjects.join(', ')})` : '';
    details.push(`${artifact}: ${classified.result}${signerNote}${classified.detail ? `\n${classified.detail}` : ''}`);
  }

  const overall = worstVerificationResult(results) || VERIFICATION_NOT_RUN;
  const signature = signatureOutcome(overall, {
    reason: overall === VERIFICATION_NOT_RUN
      ? (firstUnavailableReason || VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED)
      : '',
    artifactKind: kind,
    artifacts,
    detail: `${tool.description}\n${details.join('\n')}`,
  });

  const signerPolicy = evaluateSignerPolicy({
    runs,
    policy: resolveWindowsSignerPolicy({ root, env }),
    artifactKind: kind,
    artifacts,
    profile: readConfiguredSigningProfile({ root }),
  });

  return { signature, signerPolicy };
}
