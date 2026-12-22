// The WSL helper runs as the person who installed it, not as a locked-down
// service account. These tests pin the four things that decision consists of:
// the unit that gets written, the accounts the installer refuses, the state
// migration, and the PATH and HOME the service and the connect channel run with.
//
// Where a check is about what a shell script actually DOES, it runs the real
// script as a library (`ORBIT_NODE_ADMIN_LIB=1`) rather than asserting on its
// text, so a rename or a refactor cannot leave the assertion passing against
// nothing. Those cases skip - loudly, by name - on a machine with no bash.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('..', import.meta.url);
const source = (path) => readFileSync(new URL(path, ROOT), 'utf8');
const repoDir = fileURLToPath(ROOT);

const ADMIN = 'scripts/wsl-node/orbit-node-admin.sh';
const UNIT = 'scripts/wsl-node/orbit-node.service';
const LAUNCHER = 'scripts/wsl-node/orbit-node-launcher';
const BROKER_UNIT = 'scripts/wsl-node/orbit-credential-broker.service';
const BROKER = 'scripts/wsl-node/credential-broker.py';

function bashAvailable() {
  try {
    return spawnSync('bash', ['-c', 'exit 0'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
}
const HAS_BASH = bashAvailable();

/** Run one expression against the real admin script, sourced as a library. */
function admin(expression, env = {}) {
  // The variables travel inside the command, not the process environment: on a
  // Windows machine `bash` may be the WSL launcher, which does not forward the
  // caller's environment, and the refusal cases must see exactly these values.
  const vars = { ORBIT_NODE_ADMIN_LIB: '1', SUDO_USER: env.SUDO_USER ?? '', ...env };
  const exports = Object.entries(vars)
    .map(([key, value]) => `export ${key}='${String(value).replace(/'/g, `'\\''`)}'`)
    .join('; ');
  return spawnSync('bash', ['-c', `${exports}; source ${ADMIN}\n${expression}`], {
    cwd: repoDir,
    encoding: 'utf8',
    env: { ...process.env },
  });
}

// ── 1. The unit that gets written ────────────────────────────────────────────

test('the shipped unit is a template and renders a real unit for a named person', (t) => {
  const template = source(UNIT);
  // Template, not a unit anybody could start: the account is not knowable until
  // somebody installs it.
  assert.match(template, /^User=@ORBIT_HELPER_USER@$/m);
  assert.match(template, /^Group=@ORBIT_HELPER_GROUP@$/m);
  assert.match(template, /^Environment=HOME=@ORBIT_HELPER_HOME@$/m);

  if (!HAS_BASH) return t.skip('no bash on this machine to render the template with');
  const result = admin(
    `render_node_unit alice devs /home/alice < ${UNIT}`,
  );
  assert.equal(result.status, 0, result.stderr);
  const unit = result.stdout;
  assert.match(unit, /^User=alice$/m);
  assert.match(unit, /^Group=devs$/m);
  assert.match(unit, /^SupplementaryGroups=orbit-node-access$/m);
  assert.match(unit, /^Environment=HOME=\/home\/alice$/m);
  // The whole point: the person's own home is writable by their own helper.
  assert.match(unit, /^ReadWritePaths=\/var\/lib\/orbit-node \/home\/alice$/m);
  // Confinement that still applies is still there.
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^NoNewPrivileges=yes$/m);
  assert.match(unit, /^KillMode=process$/m);
  assert.match(unit, /^Requires=orbit-credential-broker\.service$/m);
  // ProtectHome is the directive that made a person's own repository unopenable.
  assert.doesNotMatch(unit, /^ProtectHome=/m);
  // A per-project ReadWritePaths exception would be the workaround this replaces.
  assert.equal(unit.match(/^ReadWritePaths=/gm).length, 1);
  assert.doesNotMatch(unit, /@ORBIT_HELPER_/);
});

test('a second person renders a different unit, and nothing else in it moves', (t) => {
  if (!HAS_BASH) return t.skip('no bash on this machine to render the template with');
  const one = admin(`render_node_unit alice alice /home/alice < ${UNIT}`).stdout;
  const two = admin(`render_node_unit bob staff /srv/homes/bob < ${UNIT}`).stdout;
  assert.match(two, /^User=bob$/m);
  assert.match(two, /^ReadWritePaths=\/var\/lib\/orbit-node \/srv\/homes\/bob$/m);
  const strip = (text) => text
    .split('\n')
    .filter((line) => !/^(User|Group|Environment=HOME|ReadWritePaths)=/.test(line))
    .join('\n');
  assert.equal(strip(one), strip(two));
});

test('installation refuses to render a unit before the account is resolved', () => {
  const admin_ = source(ADMIN);
  assert.match(admin_, /test -n "\$HELPER_USER" \|\| die "helper account not resolved/);
  // And refuses to install a unit that still has a placeholder in it.
  assert.match(admin_, /unit template left an unresolved placeholder/);
});

// ── 2. Which accounts the installer refuses ──────────────────────────────────

test('root is refused as the helper account, from sudo and from the override', (t) => {
  if (!HAS_BASH) return t.skip('no bash on this machine to run the refusals with');
  for (const env of [{ SUDO_USER: 'root' }, { ORBIT_HELPER_USER: 'root', SUDO_USER: 'alice' }]) {
    const result = admin('resolve_helper_user', env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refusing to run the Orbit helper as root/);
  }
});

test('an empty SUDO_USER is refused with an instruction, not a guess', (t) => {
  if (!HAS_BASH) return t.skip('no bash on this machine to run the refusals with');
  const result = admin('resolve_helper_user', { SUDO_USER: '' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot tell which account to run the helper as/);
  assert.match(result.stderr, /ORBIT_HELPER_USER=/);
});

test('the refusals a machine without bash still proves from the source', () => {
  const admin_ = source(ADMIN);
  // uid 0 under another name, and the retired service account, are refused too.
  assert.match(admin_, /refusing to run the Orbit helper as a uid 0 account/);
  assert.match(admin_, /is the retired service account, not a person's login/);
  // A home on drvfs is not a Linux home.
  assert.match(admin_, /\/mnt\/\*\|\/\|\/root\) die "account \$candidate has no native Linux home/);
  // Explicit override beats sudo, sudo beats what a previous install recorded.
  assert.match(admin_, /candidate="\$\{ORBIT_HELPER_USER:-\}"[\s\S]{0,200}SUDO_USER[\s\S]{0,200}HELPER_USER_FILE/);
});

// ── 3. State migration ───────────────────────────────────────────────────────

test('state migration is a whole-tree chown, so re-running it changes nothing', () => {
  const admin_ = source(ADMIN);
  const fn = admin_.slice(admin_.indexOf('migrate_state_owner() {'));
  assert.match(fn, /chown -R "\$HELPER_USER:\$HELPER_GROUP" "\$NODE_HOME"/);
  assert.match(fn, /chmod 0700 "\$NODE_HOME" "\$NODE_STATE"/);
  assert.match(fn, /chmod 0600 "\$NODE_STATE\/node_id"/);
  // No mv, no rm, no recreate: nothing here can lose the vault or the database.
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.doesNotMatch(body, /\brm\b|\bmv\b|useradd|userdel/);
  // Both entry points migrate, so an upgrade and a repair converge on one state.
  for (const entry of ['install_or_upgrade() {', 'repair() {']) {
    const region = admin_.slice(admin_.indexOf(entry), admin_.indexOf(entry) + 700);
    assert.match(region, /resolve_helper_user/, entry);
    assert.match(region, /migrate_state_owner/, entry);
    assert.match(region, /retire_legacy_service_user/, entry);
  }
});

test('the published node id stays root-owned and world-readable', () => {
  const admin_ = source(ADMIN);
  assert.match(admin_, /install -o root -g root -m 0644 "\$NODE_STATE\/node_id" \/usr\/lib\/orbit-node\/node_id/);
});

test('the legacy service account is retired only when nothing still references it', () => {
  const admin_ = source(ADMIN);
  const fn = admin_.slice(admin_.indexOf('retire_legacy_service_user() {'));
  assert.match(fn, /-user "\$LEGACY_SERVICE_USER" -print -quit/);
  assert.match(fn, /keeping the \$LEGACY_SERVICE_USER account: still referenced by \$stragglers/);
  // Retirement happens after the new units are live, never before.
  const upgrade = admin_.slice(admin_.indexOf('install_or_upgrade() {'));
  assert.ok(
    upgrade.indexOf('activate "$artifact"') < upgrade.indexOf('retire_legacy_service_user'),
  );
});

test('uninstall keeps the person\'s state and removes the rendered drop-ins', () => {
  const admin_ = source(ADMIN);
  const fn = admin_.slice(admin_.indexOf('uninstall_orbit() {'));
  assert.match(fn, /"\$NODE_DROPIN_DIR" "\$BROKER_DROPIN_DIR"/);
  assert.doesNotMatch(fn, /rm -rf -- .*NODE_STATE|rm -rf -- .*NODE_HOME/);
});

// ── 4. The launcher's PATH contract ──────────────────────────────────────────

test('the launcher takes PATH from the person\'s own login shell', () => {
  const launcher = source(LAUNCHER);
  // A login shell reads /etc/profile and ~/.profile - where both agent CLI
  // installers put themselves - which systemd never does.
  assert.match(launcher, /bash -lc 'printf %s "\$PATH"'/);
  assert.match(launcher, /export PATH/);
  // Only an absolute answer is accepted; anything else leaves PATH alone.
  assert.match(launcher, /case "\$login_path" in\s*\n\s*\/\*\) PATH="\$login_path" ;;/);
  // The directory names are never assembled into PATH here; only the login
  // shell's own answer is used, so the two can never drift apart.
  assert.doesNotMatch(launcher, /PATH="[^"]*(?:\.local\/bin|npm-global)/);
  assert.match(launcher, /ORBIT_CONFIG_DIR="\$state_root"/);
});

test('the guided install puts both installers on that same login-shell PATH', () => {
  const control = source('src/wsl-agent-cli-control.js');
  // The launcher asks a login shell; this is what makes that answer useful.
  assert.match(control, /export PATH="\$HOME\/\.local\/bin:\$HOME\/\.npm-global\/bin:\$PATH"/);
  assert.match(control, /bash', '-lc'/);
  assert.match(control, /buildPathRepairCommand/);
});

// ── 5. Connect runs as the person, with the person's HOME ────────────────────

test('connect and disconnect prep run as the helper account with its own HOME', () => {
  const admin_ = source(ADMIN);
  const fn = admin_.slice(admin_.indexOf('connect_node() {'));
  assert.match(fn, /resolve_helper_user/);
  assert.match(fn, /runuser -u "\$HELPER_USER" -- env/);
  assert.match(fn, /HOME="\$HELPER_HOME"/);
  // The rest of the runtime environment is what the launcher gives the service.
  for (const line of [
    'ORBIT_NODE_MODE=wsl-node',
    'ORBIT_CONFIG_DIR="$NODE_STATE"',
    'ORBIT_NODE_ID="$node_id"',
    'ELECTRON_RUN_AS_NODE=1',
  ]) assert.ok(fn.includes(line), line);
  // The bundle is still never written to disk or echoed.
  assert.doesNotMatch(fn, /echo "\$bundle"|> .*bundle/);
});

test('nothing in the admin script still runs the node as the retired account', () => {
  const admin_ = source(ADMIN);
  assert.doesNotMatch(admin_, /runuser -u orbit-node\b/);
  assert.doesNotMatch(admin_, /chown orbit-node:orbit-node/);
  assert.doesNotMatch(admin_, /useradd .*orbit-node\b(?!-)/);
});

// ── 6. The broker keeps its own user, socket and permissions ─────────────────

test('the broker keeps a separate account and socket, and learns its peer', () => {
  const brokerUnit = source(BROKER_UNIT);
  assert.match(brokerUnit, /^User=orbit-credential-broker$/m);
  assert.match(brokerUnit, /^Group=orbit-credential-broker$/m);
  assert.match(brokerUnit, /LoadCredential=master\.key:\/etc\/orbit-node\/credential-master\.key/);
  assert.match(brokerUnit, /^ProtectHome=yes$/m);

  const broker = source(BROKER);
  // One permitted peer, named by the installer rather than compiled in - so
  // changing who the helper runs as cannot silently lock the vault away.
  assert.match(broker, /DEFAULT_ALLOWED_USER = "orbit-node"/);
  assert.match(broker, /def resolve_allowed_user/);
  assert.match(broker, /ORBIT_HELPER_USER/);
  assert.match(broker, /server\.allowed_uid = pwd\.getpwnam\(resolve_allowed_user\(\)\)\.pw_uid/);
  // Socket ownership and mode are untouched.
  assert.match(broker, /os\.chown\(SOCKET_PATH, -1, grp\.getgrnam\(ACCESS_GROUP\)\.gr_gid\)/);
  assert.match(broker, /os\.chmod\(SOCKET_PATH, 0o660\)/);
  assert.match(broker, /if peer_uid != self\.server\.allowed_uid/);

  const admin_ = source(ADMIN);
  assert.match(admin_, /Environment=ORBIT_HELPER_USER=%s/);
  assert.match(admin_, /usermod -a -G "\$ACCESS_GROUP" "\$HELPER_USER"/);
});

test('the broker peer name is validated, and an unusable one falls back', () => {
  const broker = source(BROKER);
  const fn = broker.slice(broker.indexOf('def resolve_allowed_user'));
  assert.match(fn, /_ALLOWED_USER_PATTERN\.match\(value\)/);
  assert.match(fn, /return DEFAULT_ALLOWED_USER/);
});

// ── 7. The vault survives the account change ─────────────────────────────────

test('the credential account id is keyed to the node, not to the Linux account', () => {
  const runtime = source('src/runtime-mode.js');
  // sha256(node id, config dir). Neither uid nor user name is an input, which is
  // why a chown carries the vault across instead of orphaning it.
  assert.match(runtime, /orbit-wsl-vault\\0\$\{nodeId\}\\0\$\{resolve\(configDir\)\}/);
  assert.doesNotMatch(runtime, /userInfo|getuid|process\.env\.USER\b/);
});

// ── 8. Routing a Linux folder to the helper, as the person ───────────────────

test('the helper installs a command the person can register a project with', () => {
  const admin_ = source(ADMIN);
  const fn = admin_.slice(admin_.indexOf('write_node_cli_shim() {'));
  // Not called `orbit`: inside WSL that name resolves through drvfs to the
  // Windows desktop's launcher, and a registration that landed in the Windows
  // config would be worse than no command.
  assert.match(fn, /\/usr\/bin\/orbit-helper/);
  assert.match(fn, /ORBIT_CONFIG_DIR="\$state_root"/);
  assert.match(fn, /ORBIT_NODE_MODE=wsl-node/);
  // No sudo anywhere in it: the state directory belongs to the person now.
  const body = fn.slice(0, fn.indexOf('\nSHIM'));
  assert.doesNotMatch(body, /sudo|runuser|setfacl/);
  assert.match(admin_, /install_units\(\)[\s\S]{0,1200}write_node_cli_shim/);
  // And it is removed on uninstall.
  const uninstall = admin_.slice(admin_.indexOf('uninstall_orbit() {'));
  assert.match(uninstall, /\/usr\/bin\/orbit-helper/);
});

test('the guide tells the person to register the Linux folder, with no sudo', () => {
  const guide = source('src/modules/linux-project-setup-guide.js');
  assert.match(guide, /orbit-helper add my-app --path/);
  assert.match(guide, /runs as your own Ubuntu login/);
  // A Windows drive is still not a location for a Linux-routed project.
  assert.match(guide, /cannot be used/);
});

test('no per-project escape hatch was added anywhere in the helper scripts', () => {
  const admin_ = source(ADMIN);
  const unit = source(UNIT);
  // The three shapes this change exists instead of: a per-project ACL, a
  // per-project ProtectHome exemption, and a per-project sudo rule.
  for (const text of [admin_, unit]) {
    assert.doesNotMatch(text, /setfacl|getfacl/);
    assert.doesNotMatch(text, /ProtectHome=no/);
    assert.doesNotMatch(text, /\/etc\/sudoers/);
  }
});

// ── 9. Health is asked of the helper's own port ──────────────────────────────

test('activation health checks the helper port, never the desktop\'s 4853', () => {
  const admin_ = source(ADMIN);
  const fn = admin_.slice(admin_.indexOf('helper_port() {'), admin_.indexOf('stage_version() {'));
  // A drop-in can move the port; ask systemd what the service actually has.
  assert.match(fn, /systemctl show "\$NODE_SERVICE" -p Environment --value/);
  assert.match(fn, /\$\{configured:-\$\{ORBIT_PORT:-4863\}\}/);
  assert.match(fn, /http:\/\/127\.0\.0\.1:"\+sys\.argv\[1\]\+"\/health/);
  // 4853 is the desktop dashboard. An upgrade that health-checked it would roll
  // a good version back for a reason that had nothing to do with the helper.
  assert.doesNotMatch(fn, /4853/);
});
