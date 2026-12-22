"use strict";

/**
 * Batched Windows Authenticode signing for electron-builder.
 *
 * WHY THIS EXISTS
 * ---------------
 * electron-builder calls `win.signtoolOptions.sign` once per artifact
 * (see app-builder-lib/out/winPackager.js -> WinPackager.signApp / .sign).
 * With Azure Trusted Signing each invocation costs a process spawn, a fresh
 * Azure auth handshake, and its own RFC3161 timestamp round trip. A release
 * build signed 22 files that way and spent ~12 minutes of a 21 minute run in
 * code signing.
 *
 * `signtool.exe sign` accepts many file paths in one invocation and the Azure
 * Trusted Signing dlib supports batch signing, so the fix is to collapse the
 * per-file hook calls into as few signtool invocations as the build's own
 * ordering barriers allow.
 *
 * THE ORDERING BARRIERS (verified against app-builder-lib 25.1.8)
 * ---------------------------------------------------------------
 *   platformPackager.doPack()
 *     -> beforePack hook                      <-- we OPEN a batch scope here
 *     -> copy app files, build asar, asar integrity into the exe
 *     -> afterPack hook
 *     -> doSignAfterPack() -> signApp()       <-- every in-tree exe hits the
 *          hook here; nothing reads the signature back, so we can defer
 *     -> afterSign hook                       <-- we FLUSH the scope here
 *   NsisTarget.build()
 *     -> packager.sign(resources/elevate.exe)   must be signed before it is
 *          packed into the installer -> immediate
 *     -> packager.sign(__uninstaller-*.exe)     packed into the installer
 *          -> immediate
 *     -> packager.sign(<Setup>.exe)             blockmap/sha512 for latest.yml
 *          is computed right after -> immediate
 *
 * So the floor is 4 signtool invocations for a single-arch NSIS build:
 * one batch for the whole win-unpacked tree, plus elevate, uninstaller and
 * installer which each sit behind a hard barrier.
 *
 * SAFETY
 * ------
 * - A file is only deferred while its scope is open. Anything outside an open
 *   scope signs immediately, exactly as before.
 * - `assertNoPendingSignatures()` throws if a scope was never flushed, so a
 *   missed flush fails the build instead of shipping unsigned binaries.
 * - Every invocation asserts signtool's own "Number of files successfully
 *   Signed" summary equals the number of files handed to it.
 * - The signtool argument list (hash algorithm, timestamp URL, dlib, metadata)
 *   is unchanged from the per-file version.
 */

const { execFile } = require('../src/managed-child-process.cjs');
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const DLIB_PATH = "C:\\ArtifactSigning\\Microsoft.ArtifactSigning.Client\\bin\\x64\\Azure.CodeSigning.Dlib.dll";
const METADATA_PATH = path.resolve(__dirname, "..", "build", "artifact-signing-metadata.json");
const TIMESTAMP_URL = "http://timestamp.acs.microsoft.com";
const REQUIRED_AZURE_ENV = ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET"];

// Windows CreateProcess caps a command line at 32767 characters. Stay well
// under it, and cap the file count too so a single failure is diagnosable.
const MAX_COMMAND_LINE_CHARS = 28000;
const MAX_FILES_PER_INVOCATION = 100;

/** @type {{ scopes: Array<{ root: string, pending: string[] }>, invocations: number, signed: string[], outcomes: Array<{ path: string, pathKey: string, outcome: string }> }} */
const state = {
  scopes: [],
  invocations: 0,
  signed: [],
  outcomes: [],
};

/** Test seam. Replaced by tests with a stub so no real signing ever happens. */
let executor = defaultExecutor;

function normalize(target) {
  return path.resolve(target).replace(/[\\/]+$/, "").toLowerCase();
}

function isUnder(root, target) {
  const normalizedRoot = normalize(root);
  const normalizedTarget = normalize(target);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep.toLowerCase()}`) || normalizedTarget.startsWith(`${normalizedRoot}\\`) || normalizedTarget.startsWith(`${normalizedRoot}/`);
}

function isCiBuild() {
  return process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
}

function hasAzureCredentials() {
  return REQUIRED_AZURE_ENV.every((name) => Boolean(process.env[name]));
}

function redactSecrets(value) {
  let output = String(value || "");
  const secret = process.env.AZURE_CLIENT_SECRET;
  if (secret) {
    output = output.split(secret).join("[redacted]");
  }
  return output;
}

function compareWindowsKitVersions(left, right) {
  const leftParts = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const rightParts = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const diff = (rightParts[index] || 0) - (leftParts[index] || 0);
    if (diff !== 0) {
      return diff;
    }
  }

  return 0;
}

function findSignTool() {
  const configuredPath = process.env.SIGNTOOL_PATH;
  if (configuredPath && fs.existsSync(configuredPath)) {
    return configuredPath;
  }

  const sdkBinRoot = "C:\\Program Files (x86)\\Windows Kits\\10\\bin";
  if (fs.existsSync(sdkBinRoot)) {
    const candidate = fs
      .readdirSync(sdkBinRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareWindowsKitVersions)
      .map((version) => path.join(sdkBinRoot, version, "x64", "signtool.exe"))
      .find((signToolPath) => fs.existsSync(signToolPath));

    if (candidate) {
      return candidate;
    }
  }

  return "signtool.exe";
}

function requireSigningPrerequisites() {
  if (!fs.existsSync(DLIB_PATH)) {
    throw new Error(`Azure Artifact Signing dlib not found at ${DLIB_PATH}`);
  }

  if (!fs.existsSync(METADATA_PATH)) {
    throw new Error(`Azure Artifact Signing metadata not found at ${METADATA_PATH}`);
  }
}

/**
 * The fixed signtool arguments. Identical to the previous per-file version —
 * same SHA256 file digest, same RFC3161 timestamp server with a SHA256
 * timestamp digest, same Azure dlib and metadata.
 */
function buildSignToolArgs(files) {
  return [
    "sign",
    "/v",
    "/debug",
    "/fd",
    "SHA256",
    "/tr",
    TIMESTAMP_URL,
    "/td",
    "SHA256",
    "/dlib",
    DLIB_PATH,
    "/dmdf",
    METADATA_PATH,
    ...files,
  ];
}

/**
 * Split a file list into chunks that each fit inside a Windows command line.
 * Exported for tests.
 */
function chunkFiles(files, { maxChars = MAX_COMMAND_LINE_CHARS, maxFiles = MAX_FILES_PER_INVOCATION } = {}) {
  const fixedArgs = buildSignToolArgs([]);
  // +3 per argument for surrounding quotes and a separating space.
  const fixedLength = fixedArgs.reduce((total, arg) => total + arg.length + 3, 0);

  const chunks = [];
  let current = [];
  let currentLength = fixedLength;

  for (const file of files) {
    const cost = file.length + 3;
    if (current.length > 0 && (current.length >= maxFiles || currentLength + cost > maxChars)) {
      chunks.push(current);
      current = [];
      currentLength = fixedLength;
    }
    current.push(file);
    currentLength += cost;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

async function defaultExecutor(files) {
  requireSigningPrerequisites();

  const signTool = findSignTool();
  const args = buildSignToolArgs(files);

  try {
    const { stdout } = await execFileAsync(signTool, args, {
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { stdout: String(stdout || "") };
  } catch (error) {
    const stdout = redactSecrets(error.stdout);
    const stderr = redactSecrets(error.stderr);
    const details = [stdout, stderr].filter(Boolean).join("\n");
    const suffix = details ? `\n${details}` : "";
    const label = files.length === 1 ? files[0] : `${files.length} files:\n  ${files.join("\n  ")}`;
    throw new Error(`Azure Artifact Signing failed for ${label} with exit code ${error.code}.${suffix}`);
  }
}

/**
 * signtool prints a summary line per invocation. Treat a summary that does not
 * account for every file as a hard failure — a partially signed installer is
 * worse than a slow build.
 */
function assertAllFilesSigned(stdout, files) {
  const text = String(stdout || "");
  const match = /Number of files successfully Signed:\s*(\d+)/i.exec(text);
  if (!match) {
    // Older/quieter signtool output. Fall back to counting the per-file lines.
    const successes = (text.match(/Successfully signed:/gi) || []).length;
    if (successes > 0 && successes !== files.length) {
      throw new Error(`Azure Artifact Signing signed ${successes} of ${files.length} files in one invocation.`);
    }
    return;
  }

  const signed = Number.parseInt(match[1], 10);
  if (signed !== files.length) {
    throw new Error(
      `Azure Artifact Signing signed ${signed} of ${files.length} files in one invocation:\n  ${files.join("\n  ")}`
    );
  }
}

const SIGN_ATTEMPTS = 3;
const SIGN_RETRY_DELAY_MS = 500;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * electron-builder wraps its own per-file signing in `retry(..., 3, 500)`
 * (winPackager.doSign). Deferred batches run outside that wrapper, so retry
 * here to keep the same tolerance for a flaky Azure/timestamp call. Re-running
 * `signtool sign` over an already-signed file replaces the signature, so a
 * retry after a partial failure is safe.
 */
async function runSignTool(files) {
  if (files.length === 0) {
    return;
  }

  for (const chunk of chunkFiles(files)) {
    let lastError = null;
    for (let attempt = 1; attempt <= SIGN_ATTEMPTS; attempt += 1) {
      state.invocations += 1;
      try {
        const result = (await executor(chunk)) || {};
        assertAllFilesSigned(result.stdout, chunk);
        state.signed.push(...chunk);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < SIGN_ATTEMPTS) {
          console.warn(`[sign-windows] Signing attempt ${attempt}/${SIGN_ATTEMPTS} failed, retrying: ${error.message}`);
          await delay(SIGN_RETRY_DELAY_MS);
        }
      }
    }
    if (lastError) {
      throw lastError;
    }
  }
}

/**
 * Sign a set of files, or explain why we are not signing them.
 * Mirrors the previous per-file credential behaviour exactly.
 */
function recordOutcome(file, outcome) {
  const pathKey = normalize(file);
  const existing = state.outcomes.find((entry) => entry.pathKey === pathKey);
  if (existing) {
    existing.outcome = outcome;
    existing.path = file;
    return;
  }
  state.outcomes.push({ path: file, pathKey, outcome });
}

function configuredSignerLabel() {
  try {
    const raw = JSON.parse(fs.readFileSync(METADATA_PATH, "utf8"));
    const label = String(raw && raw.CertificateProfileName ? raw.CertificateProfileName : "").trim();
    if (label && label.length <= 128 && !/BEGIN |PRIVATE KEY|vault:/i.test(label)) {
      return { kind: "label", value: label };
    }
  } catch {
    // Missing metadata is not a signing failure; the report still records per-file outcomes.
  }
  return { kind: "label", value: "Azure Trusted Signing" };
}

function persistSigningReport() {
  const reportPath = String(process.env.ORBIT_SIGNING_REPORT_PATH || "").trim();
  if (!reportPath) return;
  const payload = {
    schemaVersion: 1,
    platform: "win",
    signer: configuredSignerLabel(),
    files: state.outcomes.map((entry) => ({
      path: entry.path,
      outcome: entry.outcome,
    })),
  };
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(payload)}\n`, "utf8");
  } catch (error) {
    console.warn(`[sign-windows] could not write signing report: ${redactSecrets(error && error.message)}`);
  }
}

async function signFiles(files) {
  if (files.length === 0) {
    return;
  }

  if (!hasAzureCredentials()) {
    if (isCiBuild()) {
      throw new Error("Azure Artifact Signing requires AZURE_TENANT_ID, AZURE_CLIENT_ID, and AZURE_CLIENT_SECRET in CI.");
    }

    for (const file of files) {
      console.warn(`[sign-windows] Azure Artifact Signing credentials not found; unsigned local build: ${file}`);
      recordOutcome(file, "unsigned_credentials_unavailable");
    }
    persistSigningReport();
    return;
  }

  await runSignTool(files);
  for (const file of files) {
    recordOutcome(file, "signed");
  }
  persistSigningReport();
}

/** Open a batch scope rooted at `rootDir` (electron-builder's appOutDir). */
function openScope(rootDir) {
  const root = normalize(rootDir);
  if (state.scopes.some((scope) => scope.root === root)) {
    return;
  }
  state.scopes.push({ root, pending: [] });
}

function findOpenScope(filePath) {
  return state.scopes.find((scope) => isUnder(scope.root, filePath));
}

/**
 * electron-builder's per-file `sign` hook lands here.
 * Returns "deferred" when the file was collected for a later batch,
 * "signed" when it was signed immediately.
 */
async function enqueueOrSign(filePath) {
  if (!filePath) {
    throw new Error("electron-builder did not provide a Windows artifact path to sign.");
  }

  const scope = findOpenScope(filePath);
  if (scope) {
    if (!scope.pending.includes(filePath)) {
      scope.pending.push(filePath);
    }
    return "deferred";
  }

  await signFiles([filePath]);
  return "signed";
}

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function isExecutableFile(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile() && /\.exe$/i.test(filePath);
  } catch {
    return false;
  }
}

function extraResourceEntries(context) {
  const packager = context && context.packager;
  if (!packager) return [];
  return [
    ...asArray(packager.config && packager.config.extraResources),
    ...asArray(packager.platformSpecificBuildOptions && packager.platformSpecificBuildOptions.extraResources),
  ];
}

function extraResourceDestination(resourcesDir, entry) {
  if (typeof entry === "string") {
    return path.join(resourcesDir, path.basename(entry));
  }
  if (!entry || typeof entry !== "object") return null;
  if (entry.to) return path.join(resourcesDir, entry.to);
  if (entry.from) return path.join(resourcesDir, path.basename(entry.from));
  return null;
}

/**
 * electron-builder signs extraResources copied from a DIRECTORY via
 * WinPackager.createTransformerForExtraFiles (CopyFileTransformer after copy).
 * extraResources whose `from` is a single FILE skip that transformer:
 * app-builder-lib fileMatcher.copyFiles uses copyOrLinkFile with no
 * transformer when fromStat.isFile(). That is why memtrace exes under
 * resources/ are offered to the sign hook and dist/wake-receiver.exe
 * (copied to resources/wake-receiver.exe) is not.
 *
 * Only packaged .exe destinations are returned; directory extraResources
 * stay on the transformer path. Callers enqueue these into the still-open
 * signApp batch so they share that scope instead of a new invocation.
 */
function collectExtraResourceExecutables(appOutDir, entries) {
  const resourcesDir = path.join(appOutDir, "resources");
  const files = [];
  const seen = new Set();
  for (const entry of asArray(entries)) {
    const dest = extraResourceDestination(resourcesDir, entry);
    if (!dest || !isExecutableFile(dest)) continue;
    const key = normalize(dest);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(dest);
  }
  return files;
}

async function enqueueExtraResourceExecutables(context) {
  const appOutDir = context && context.appOutDir;
  if (!appOutDir) return [];
  const files = collectExtraResourceExecutables(appOutDir, extraResourceEntries(context));
  for (const file of files) {
    await enqueueOrSign(file);
  }
  return files;
}

/** Close a scope and sign everything it collected in as few calls as possible. */
async function flushScope(rootDir) {
  const root = normalize(rootDir);
  const index = state.scopes.findIndex((scope) => scope.root === root);
  if (index === -1) {
    return [];
  }

  const [scope] = state.scopes.splice(index, 1);
  const files = scope.pending.slice();
  if (files.length > 0) {
    console.log(`[sign-windows] Batch signing ${files.length} file(s) from ${rootDir} in one signtool invocation.`);
  }
  await signFiles(files);
  return files;
}

/** Flush every open scope. Used as a belt-and-braces net at end of build. */
async function flushAllScopes() {
  const flushed = [];
  while (state.scopes.length > 0) {
    flushed.push(...(await flushScope(state.scopes[0].root)));
  }
  return flushed;
}

/**
 * Throw if anything was collected and never flushed. Called from
 * afterAllArtifactBuild so a wiring mistake fails the build loudly rather than
 * producing a silently unsigned installer.
 */
function assertNoPendingSignatures() {
  const stranded = state.scopes.flatMap((scope) => scope.pending);
  if (stranded.length > 0) {
    throw new Error(
      `Windows signing batch was never flushed; ${stranded.length} file(s) would ship unsigned:\n  ${stranded.join("\n  ")}`
    );
  }
}

// ---- test seams -----------------------------------------------------------

function __setExecutor(fn) {
  executor = fn || defaultExecutor;
}

function __getStats() {
  return {
    invocations: state.invocations,
    signed: state.signed.slice(),
    outcomes: state.outcomes.map((entry) => ({ path: entry.path, outcome: entry.outcome })),
    openScopes: state.scopes.map((scope) => ({ root: scope.root, pending: scope.pending.slice() })),
  };
}

function __reset() {
  state.scopes = [];
  state.invocations = 0;
  state.signed = [];
  state.outcomes = [];
  executor = defaultExecutor;
}

module.exports = {
  openScope,
  flushScope,
  flushAllScopes,
  enqueueOrSign,
  enqueueExtraResourceExecutables,
  collectExtraResourceExecutables,
  assertNoPendingSignatures,
  persistSigningReport,
  signFiles,
  chunkFiles,
  assertAllFilesSigned,
  buildSignToolArgs,
  hasAzureCredentials,
  // Exported for #7509 so post-build Authenticode verification looks for
  // signtool in exactly the place signing found it. Additive; nothing here
  // changed for signing.
  findSignTool,
  configuredSignerLabel,
  __setExecutor,
  __getStats,
  __reset,
};
