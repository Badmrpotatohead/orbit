import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  assertPrivateWindowsAcl, icacls, windowsDacl, windowsUserSid,
  WINDOWS_EVERYONE_SID, WINDOWS_OWNER_RIGHTS_SID, WINDOWS_USERS_SID,
} from './helpers/windows-acl-inspect.mjs';

const isWindows = process.platform === 'win32';
const authUrl = new URL('../packages/cli/src/auth.js', import.meta.url).href;

// os.homedir() reads USERPROFILE on Windows and HOME elsewhere. Set both so a
// fixture can never fall through to the real account's ~/.orbit credentials.
function isolatedEnv(home) {
  return { ...process.env, HOME: home, USERPROFILE: home };
}

function runAuth(home, script) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', script], { env: isolatedEnv(home), encoding: 'utf8' });
}

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'orbit-cli-auth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('CLI identity output accepts only canonical server timestamps', () => {
  const authCommandUrl = new URL('../packages/cli/src/commands/auth.js', import.meta.url).href;
  const script = `import { formatServerTimestamp as f } from ${JSON.stringify(authCommandUrl)}; console.log(JSON.stringify([f('2026-09-14T01:02:03Z', 'unknown'), f('2026-09-14T01:02:03Z\\u001b[31m', 'unknown'), f('not-a-date', 'now')]));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ['2026-09-14T01:02:03.000Z', 'unknown', 'now']);
});

test('CLI credential reads reject a symbolic-link credentials file without changing its target', async t => {
  const home = await temporaryHome(t);
  const orbit = join(home, '.orbit');
  const sentinel = JSON.stringify({ servers: {}, current: null, opaqueMaterial: 'unchanged-sentinel' });
  const clear = `import { clearCredentials } from ${JSON.stringify(authUrl)}; await clearCredentials();`;
  const assertRejected = async (target, pattern) => {
    const child = runAuth(home, clear);
    assert.notEqual(child.status, 0);
    assert.match(`${child.stderr}\n${child.stdout}`, pattern);
    assert.equal(await readFile(target, 'utf8'), sentinel);
  };
  if (!isWindows) {
    const target = join(home, 'target.json');
    await mkdir(orbit, { mode: 0o700 });
    await writeFile(target, sentinel, { mode: 0o600 });
    await symlink(target, join(orbit, 'credentials.json'));
    await assertRejected(target, /must not be a symbolic link/);
    return;
  }
  // A directory junction is a reparse point every Windows user can create, so
  // it is always exercised: the credential directory redirects elsewhere.
  const junctionTarget = join(home, 'redirected-orbit');
  await mkdir(junctionTarget);
  await writeFile(join(junctionTarget, 'credentials.json'), sentinel);
  await symlink(junctionTarget, orbit, 'junction');
  await assertRejected(join(junctionTarget, 'credentials.json'), /Orbit credential directory must not be a symbolic link/);
  await rm(orbit);
  // A file symbolic link needs SeCreateSymbolicLinkPrivilege or Developer Mode.
  // The privilege outcome is asserted explicitly instead of skipping the case.
  const fileTarget = join(home, 'target.json');
  await mkdir(orbit);
  await writeFile(fileTarget, sentinel);
  let privilege = 'available';
  try { await symlink(fileTarget, join(orbit, 'credentials.json'), 'file'); }
  catch (error) { assert.equal(error.code, 'EPERM', `unexpected symbolic-link failure: ${error.code}`); privilege = 'unavailable'; }
  if (privilege === 'available') await assertRejected(fileTarget, /Orbit credential file must not be a symbolic link/);
  else assert.equal(await readFile(fileTarget, 'utf8'), sentinel);
});

test('CLI credential rewrites keep the directory and file private', async t => {
  const home = await temporaryHome(t);
  const orbit = join(home, '.orbit');
  const credentials = join(orbit, 'credentials.json');
  await mkdir(orbit, { mode: 0o755 });
  await writeFile(credentials, JSON.stringify({ servers: { 'https://example.invalid': { token: 'synthetic-value' } }, current: 'https://example.invalid' }), { mode: 0o644 });
  if (isWindows) {
    // Widen both objects the way a copied or migrated profile could.
    icacls(orbit, '/grant', `*${WINDOWS_USERS_SID}:(OI)(CI)(RX)`);
    icacls(credentials, '/grant', `*${WINDOWS_EVERYONE_SID}:(R)`);
    assert.ok(windowsDacl(credentials).aces.some(ace => ace.sid === WINDOWS_EVERYONE_SID), 'fixture starts broader than private');
  }
  const child = runAuth(home, `import { clearCredentials } from ${JSON.stringify(authUrl)}; await clearCredentials('https://example.invalid');`);
  assert.equal(child.status, 0, child.stderr);
  if (isWindows) {
    assertPrivateWindowsAcl(orbit, { requireProtected: true });
    assertPrivateWindowsAcl(credentials, { requireProtected: true });
  } else {
    assert.equal((await stat(orbit)).mode & 0o777, 0o700);
    assert.equal((await stat(credentials)).mode & 0o777, 0o600);
  }
  assert.deepEqual(JSON.parse(await readFile(credentials, 'utf8')), { servers: {}, current: null });
});

test('CLI credential reads repair group and other permissions before opening the file', async t => {
  const home = await temporaryHome(t);
  const orbit = join(home, '.orbit');
  const credentials = join(orbit, 'credentials.json');
  const serverUrl = 'https://example.invalid';
  await mkdir(orbit, { mode: 0o700 });
  await writeFile(credentials, JSON.stringify({ servers: { [serverUrl]: { token: 'synthetic-value' } }, current: serverUrl }), { mode: 0o644 });
  if (isWindows) icacls(credentials, '/grant', `*${WINDOWS_EVERYONE_SID}:(R)`);
  const read = `import { getCredentials } from ${JSON.stringify(authUrl)}; const creds = await getCredentials(${JSON.stringify(serverUrl)}); if (creds.token !== 'synthetic-value') process.exit(2); console.log('read-ok');`;
  const child = runAuth(home, read);
  assert.equal(child.status, 0, child.stderr);
  if (!isWindows) {
    assert.equal((await stat(credentials)).mode & 0o777, 0o600);
    return;
  }
  assertPrivateWindowsAcl(credentials, { requireProtected: true });
  // Fail closed when a safe repair cannot be established: widen the file again
  // and deny WRITE_DAC to both the owner-rights principal and the user.
  icacls(credentials, '/grant', `*${WINDOWS_EVERYONE_SID}:(R)`);
  icacls(credentials, '/deny', `*${WINDOWS_OWNER_RIGHTS_SID}:(WDAC)`, `*${windowsUserSid()}:(WDAC)`);
  const blocked = runAuth(home, read);
  assert.notEqual(blocked.status, 0);
  assert.match(`${blocked.stderr}\n${blocked.stdout}`, /Orbit credential file permissions could not be made private/);
  assert.doesNotMatch(`${blocked.stderr}\n${blocked.stdout}`, /synthetic-value|read-ok/);
});

test('Windows private ACL helpers preserve algorithm and parser parity across launcher imports', async () => {
  const desktop = await readFile(new URL('../src/security/windows-private-acl.js', import.meta.url), 'utf8');
  const cli = await readFile(new URL('../packages/cli/src/windows-private-acl.js', import.meta.url), 'utf8');
  assert.match(desktop, /import \{ spawnSync \} from '..\/managed-child-process.js'/);
  assert.match(cli, /import \{ spawnSync \} from 'node:child_process'/);
  assert.equal(cli.replace("from 'node:child_process'", "from '../managed-child-process.js'"), desktop);
  const desktopApi = await import('../src/security/windows-private-acl.js');
  const cliApi = await import('../packages/cli/src/windows-private-acl.js');
  const user = 'S-1-5-21-123-456-789-1001';
  for (const sddl of [`D:P(A;;FA;;;${user})(A;;FA;;;SY)(A;;FA;;;BA)`,
    `D:(A;;FR;;;WD)(A;;FR;;;AU)(A;;FR;;;BU)(D;;FR;;;WD)`, 'D:NO_ACCESS_CONTROL', 'unreadable']) {
    assert.deepEqual(cliApi.parseWindowsDacl(sddl), desktopApi.parseWindowsDacl(sddl));
    if (cliApi.parseWindowsDacl(sddl)) assert.deepEqual(cliApi.broadWindowsAces(cliApi.parseWindowsDacl(sddl), user), desktopApi.broadWindowsAces(desktopApi.parseWindowsDacl(sddl), user));
  }
});

test('both Windows ACL helpers repair isolated broad file and directory grants and remain private', async t => {
  if (!isWindows) { t.skip('Windows ACL fixtures require Windows'); return; }
  const root = await temporaryHome(t);
  const desktop = await import('../src/security/windows-private-acl.js');
  const cli = await import('../packages/cli/src/windows-private-acl.js');
  for (const [name, api] of [['desktop', desktop], ['cli', cli]]) {
    const directory = join(root, name); await mkdir(directory);
    icacls(directory, '/grant', `*${WINDOWS_EVERYONE_SID}:(OI)(CI)(R)`);
    assert.equal(api.ensureWindowsPrivateAcl(directory, { directory: true }).repaired, true);
    assertPrivateWindowsAcl(directory, { requireProtected: true });
    const file = join(directory, 'fixture.txt'); await writeFile(file, 'isolated ACL fixture');
    for (const sid of [WINDOWS_EVERYONE_SID, WINDOWS_USERS_SID, WINDOWS_OWNER_RIGHTS_SID]) icacls(file, '/grant', `*${sid}:(R)`);
    assert.equal(api.ensureWindowsPrivateAcl(file).repaired, true);
    assertPrivateWindowsAcl(file, { requireProtected: true });
    assert.equal(api.ensureWindowsPrivateAcl(file).repaired, false);
    assert.throws(() => api.ensureWindowsPrivateAcl(join(directory, 'absent.txt')), { code: 'WINDOWS_ACL_NOT_PRIVATE' });
  }
});

test('CLI logout keeps credentials when remote revocation fails and supports explicit local logout', async t => {
  const home = await temporaryHome(t);
  const orbit = join(home, '.orbit');
  const credentials = join(orbit, 'credentials.json');
  await mkdir(orbit, { mode: 0o700 });

  const serverUrl = 'https://example.invalid';
  const token = 'synthetic-cli-token';
  await writeFile(credentials, JSON.stringify({ servers: { [serverUrl]: { token } }, current: serverUrl }), { mode: 0o600 });
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const previousFetch = globalThis.fetch;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'revocation unavailable' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
  try {
    const authCommandsUrl = new URL('../packages/cli/src/commands/auth.js', import.meta.url);
    const { cmdLogout } = await import(authCommandsUrl);
    await assert.rejects(() => cmdLogout({ server: serverUrl }), /remote token revocation failed/i);
    assert.deepEqual(JSON.parse(await readFile(credentials, 'utf8')), { servers: { [serverUrl]: { token } }, current: serverUrl });

    await cmdLogout({ server: serverUrl, local: true });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = previousFetch;
  }
  assert.deepEqual(JSON.parse(await readFile(credentials, 'utf8')), { servers: {}, current: null });
});
