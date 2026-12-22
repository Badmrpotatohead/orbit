import { resolvePublicationContract } from './publication-contract.js';

export function nativeHttpBrowserCapability(capability) {
  return capability?.version === 2 && capability.kind === 'postgres16-firebase-auth-http-browser';
}

export function supportedNativeCapability(capability) {
  return nativeHttpBrowserCapability(capability)
    || (capability?.version === 1 && ['postgres16', 'postgres16-firebase-auth'].includes(capability.kind));
}

// An explicit operator-owned row capability, never inferred from task prose.
// This replaces broad linked-Git/network grants ONLY for opted-in review runs.
export function nativeVerificationForRow({ row, projectConfig, runner, executionBoundary, platform = process.platform }) {
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {};
  if (!metadata.nativeVerification) return null;
  const capability = metadata.nativeVerification;
  const publication = resolvePublicationContract({ row, projectConfig });
  if (!supportedNativeCapability(capability)
      || Object.keys(capability).some(key => !['version', 'kind'].includes(key))
      || platform !== 'darwin' || runner !== 'codex'
      || executionBoundary !== 'workspace-only'
      || !publication.reviewOnly || publication.actionable) {
    throw new Error('Native verification requires the Mac Codex run host and a valid review-only publication target');
  }
  return { version: capability.version, kind: capability.kind };
}

export const NATIVE_VERIFICATION_INSTRUCTIONS = `
## Scoped native verification lane
This run has the PostgreSQL 16 capability on the existing run host. Start the
fixed provider as a long-lived subprocess:
  "$ORBIT_AGENT_HOST_NODE" "$ORBIT_AGENT_HOST_HELPER" hook postgres
Capture its first stdout JSON line in the test driver's memory; never echo or
commit the descriptor/passwords. It contains the run identity, runtime hashes, fixed Unix
clientHost/clientPort and disposable installer/runtime logins. Configure clients
with clientHost/clientPort; that socket relays only to this cluster over loopback.
Direct external and unrelated loopback TCP are kernel-denied. Keep stdin open while
using it; write {"action":"restart"} to test durability, and {"action":"stop"}
to stop and remove the cluster. Keep one long-lived provider across all native
suites and restart its cluster through stdin. Stop only after all suites finish.
If another launch is refused after cleanup, retain that refusal and use a fresh
operator-assigned supported run; never restart Orbit, create a second host or
retry initdb inside the agent sandbox. Never log or commit passwords. The installer is
NOSUPERUSER/NOBYPASSRLS and owns the precreated orbit_native database; it has
CREATEROLE, not CREATEDB. Use that exact database for managed installation.
PostgreSQL 16 creates bootstrap-granted ADMIN-only memberships for roles the
installer creates. Once installation and independent catalog review are ready,
the separate restricted orbit_finalizer login can call only the fixed fixture
operation orbit_native_fixture.release_installer_memberships() to remove those
grants. This never approves a digest or replaces product finalization, catalog
review, role checks or reversal. Installer/runtime logins cannot call it.
Runtime/finalizer logins are also NOCREATEROLE. Use these real
connections for owned native acceptance. Do not run initdb in the agent sandbox.
When the explicit postgres16-firebase-auth capability is present, the descriptor
also contains firebaseAuth.projectId and firebaseAuth.clientSocket for one
run-owned official Auth emulator. It contains synthetic demo identities only.
Use the real Admin SDK with an HTTP Agent whose createConnection returns a Unix
connection to that exact socket, and initialize the named studioanchor-foundation
app with this agent and projectId. Set FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
only as the SDK's emulator URL label; the HTTP agent routes requests through the
fixed Unix socket. Never substitute an identity verifier, use production cookies
or treat this fixture as deployed acceptance. No arbitrary TCP is granted.
Bootstrap files are host-private. Browsers and direct external command traffic
are unavailable in this lane. Commit on the assigned run branch with hooks and
deliver the structured report. Orbit's existing publisher then integrates and
publishes ONLY the configured review ref with hooks; do not attempt direct Git
network publication or push a deployment ref. Publication readback is a separate
post-run observation and is never a reason to invent a native acceptance pass.
`;

export function nativeVerificationInstructions(capability) {
  if (!nativeHttpBrowserCapability(capability)) return NATIVE_VERIFICATION_INSTRUCTIONS;
  return NATIVE_VERIFICATION_INSTRUCTIONS.replace(
    'Bootstrap files are host-private. Browsers and direct external command traffic\nare unavailable in this lane.',
    `Bootstrap files are host-private. This explicitly approved version-2 run also
has a scoped HTTP/browser lane. Bind your actual application HTTP server ONLY to
ORBIT_NATIVE_HTTP_SOCKET. The existing run host relays ORBIT_NATIVE_HTTP_URL to
that one Unix socket. The port is kernel-assigned; do not choose another port,
start an operator-side server or alter this capability. Direct TCP binding,
foreign Unix sockets and external command traffic remain kernel-denied.
Use the existing managed headless browser helper/preload with Playwright's
remote-debugging pipe and executablePath=ORBIT_NATIVE_BROWSER_EXECUTABLE (the
operator-installed automation headless shell, not the operator's Chrome app).
Its fresh browser profile may connect only to that exact
HTTP relay; unrelated loopback, external services and operator profiles remain
denied. The existing two-attempt limit and run-owned cleanup still apply.
Use synthetic identities and private in-memory credentials only. Real HTTP and
desktop/mobile browser observations must be reported separately from direct
handler checks; this capability does not approve any product catalog or policy.`);
}
