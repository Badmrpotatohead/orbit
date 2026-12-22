#!/bin/bash
set -euo pipefail

readonly APP_ROOT=/opt/orbit-node
readonly VERSIONS="$APP_ROOT/versions"
readonly CURRENT="$APP_ROOT/current"
readonly ETC_ROOT=/etc/orbit-node
readonly NODE_HOME=/var/lib/orbit-node
readonly NODE_STATE="$NODE_HOME/.orbit"
readonly BROKER_STATE=/var/lib/orbit/credential-broker
readonly BROKER_RECORDS="$BROKER_STATE/records"
readonly MASTER_KEY="$ETC_ROOT/credential-master.key"
readonly JOURNAL_KEY="$ETC_ROOT/update-journal.key"
readonly NODE_SERVICE=orbit-node.service
readonly BROKER_SERVICE=orbit-credential-broker.service
readonly UPDATER_SERVICE=orbit-node-updater.service
readonly UPDATER_PATH=orbit-node-updater.path
readonly LEGACY_SERVICE_USER=orbit-node
readonly HELPER_USER_FILE="$ETC_ROOT/helper-user"
readonly NODE_DROPIN_DIR=/etc/systemd/system/orbit-node.service.d
readonly BROKER_DROPIN_DIR=/etc/systemd/system/orbit-credential-broker.service.d
readonly ACCESS_GROUP=orbit-node-access

HELPER_USER=""
HELPER_GROUP=""
HELPER_HOME=""

die() { echo "$1" >&2; exit 1; }
test_root() { test "$(id -u)" -eq 0 || die "root required"; }

preflight_host() {
  test "$(uname -m)" = x86_64 || die "x86_64 required"
  grep -qi microsoft-standard-wsl2 /proc/sys/kernel/osrelease || die "WSL2 required"
  . /etc/os-release
  test "${ID:-}" = ubuntu || die "Ubuntu required"
  case "${VERSION_ID:-}" in 22.04|24.04) ;; *) die "unsupported Ubuntu release" ;; esac
  local package
  local packages=(ca-certificates python3 python3-cryptography libnss3 libdrm2 libgbm1)
  if test "${VERSION_ID:-}" = 22.04; then
    packages+=(libatk1.0-0 libatk-bridge2.0-0 libcups2 libgtk-3-0 libasound2)
  else
    packages+=(libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libgtk-3-0t64 libasound2t64)
  fi
  for package in "${packages[@]}"; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q "install ok installed" \
      || die "missing runtime package: $package"
  done
}

# ── Which person does this helper run as? ────────────────────
# The desktop and the Mac node run as the person who is using them. The WSL
# helper does too, for one measured reason: a service account cannot enter
# /home/<user>, so the person's own repository could never be a node project,
# and the Claude Code and Codex installs and sign-ins that live in their home
# were invisible to it. There is no per-project escape hatch for that; the fix
# is the account, not an exception list.
#
# Order: an explicit ORBIT_HELPER_USER wins, then the account sudo came from,
# then the account a previous install already recorded. Root is refused as a
# target in every one of them — running the helper as root would hand every
# agent it starts the whole machine.
resolve_helper_user() {
  local candidate="${ORBIT_HELPER_USER:-}"
  test -n "$candidate" || candidate="${SUDO_USER:-}"
  test -n "$candidate" || { test -s "$HELPER_USER_FILE" && candidate="$(tr -d '\r\n' < "$HELPER_USER_FILE")"; } || true
  test -n "$candidate"     || die "cannot tell which account to run the helper as; run this with sudo from your own login, or set ORBIT_HELPER_USER=<user>"
  case "$candidate" in
    root) die "refusing to run the Orbit helper as root; run this with sudo from your own login, or set ORBIT_HELPER_USER=<user>" ;;
    *[!a-z0-9_-]*|"") die "not a usable Linux account name: $candidate" ;;
  esac
  id "$candidate" >/dev/null 2>&1 || die "no such Linux account: $candidate"
  test "$(id -u "$candidate")" -ne 0     || die "refusing to run the Orbit helper as a uid 0 account: $candidate"
  test "$candidate" != "$LEGACY_SERVICE_USER"     || die "$LEGACY_SERVICE_USER is the retired service account, not a person's login"
  local home
  home="$(getent passwd "$candidate" | cut -d: -f6)"
  test -n "$home" && test -d "$home" || die "account $candidate has no home directory on this machine"
  case "$home" in
    /mnt/*|/|/root) die "account $candidate has no native Linux home directory (found: $home)" ;;
  esac
  HELPER_USER="$candidate"
  HELPER_GROUP="$(id -gn "$candidate")"
  HELPER_HOME="$home"
}

record_helper_user() {
  install -d -o root -g root -m 0700 "$ETC_ROOT"
  printf '%s
' "$HELPER_USER" > "$HELPER_USER_FILE"
  chown root:root "$HELPER_USER_FILE"
  chmod 0644 "$HELPER_USER_FILE"
}

# The unit is shipped as a template because the account is not knowable until
# somebody installs it. Rendering here keeps one source of truth for every other
# directive; only the three user-shaped placeholders move.
render_node_unit() {
  local user="$1" group="$2" home="$3"
  sed -e "s|@ORBIT_HELPER_USER@|$user|g"       -e "s|@ORBIT_HELPER_GROUP@|$group|g"       -e "s|@ORBIT_HELPER_HOME@|$home|g"
}

ensure_identities() {
  getent group "$ACCESS_GROUP" >/dev/null || groupadd --system "$ACCESS_GROUP"
  # The broker keeps its own account, its own socket and its own records. That
  # separation is the whole point of the broker and does not move.
  id orbit-credential-broker >/dev/null 2>&1 || useradd --system --no-create-home \
    --home-dir /nonexistent --shell /usr/sbin/nologin orbit-credential-broker
  # The helper's peer identity on the broker socket is now the person.
  usermod -a -G "$ACCESS_GROUP" "$HELPER_USER"
}

# The broker learns its one permitted peer from a root-owned drop-in rather than
# a compiled-in name, so changing who the helper runs as never silently locks
# the vault away behind a uid check nobody updated. The broker's own user,
# socket path and 0660 group permissions are untouched.
write_broker_peer_dropin() {
  install -d -o root -g root -m 0755 "$BROKER_DROPIN_DIR"
  printf '[Service]\nEnvironment=ORBIT_HELPER_USER=%s\n' "$HELPER_USER" \
    > "$BROKER_DROPIN_DIR/10-helper-user.conf"
  chown root:root "$BROKER_DROPIN_DIR/10-helper-user.conf"
  chmod 0644 "$BROKER_DROPIN_DIR/10-helper-user.conf"
}

# Move the whole state directory to the person: node id, config, vault, vault
# key, databases and logs. The vault's key material is not bound to a uid or an
# account name - the credential account id is a hash of the node id and the
# config directory, both unchanged - so an ownership change carries the vault
# across intact rather than orphaning it. Re-running this is a no-op.
migrate_state_owner() {
  test -d "$NODE_HOME" || return 0
  chown -R "$HELPER_USER:$HELPER_GROUP" "$NODE_HOME"
  chmod 0700 "$NODE_HOME" "$NODE_STATE"
  test ! -f "$NODE_STATE/node_id" || chmod 0600 "$NODE_STATE/node_id"
}

# Retire the old service account once nothing runs as it any more. If anything
# still owns files as that account the account stays and this says so by name,
# because a userdel that strands ownership is how state becomes unreadable.
retire_legacy_service_user() {
  id "$LEGACY_SERVICE_USER" >/dev/null 2>&1 || return 0
  local stragglers
  stragglers="$(find "$NODE_HOME" "$BROKER_STATE" "$APP_ROOT" "$ETC_ROOT" \
    -user "$LEGACY_SERVICE_USER" -print -quit 2>/dev/null || true)"
  if test -n "$stragglers"; then
    echo "keeping the $LEGACY_SERVICE_USER account: still referenced by $stragglers" >&2
    return 0
  fi
  userdel "$LEGACY_SERVICE_USER" >/dev/null 2>&1 \
    || echo "keeping the $LEGACY_SERVICE_USER account: the system still references it" >&2
}

ensure_state() {
  install -d -o "$HELPER_USER" -g "$HELPER_GROUP" -m 0700 "$NODE_HOME" "$NODE_STATE"
  install -d -o "$HELPER_USER" -g "$HELPER_GROUP" -m 0700 "$NODE_STATE/update-inbox"
  install -d -o orbit-credential-broker -g orbit-credential-broker -m 0700 \
    "$BROKER_STATE" "$BROKER_RECORDS"
  install -d -o root -g root -m 0755 "$APP_ROOT" "$VERSIONS"
  install -d -o root -g root -m 0700 "$ETC_ROOT"
  if test ! -s "$NODE_STATE/node_id"; then
    runuser -u "$HELPER_USER" -- python3 -c \
      'import pathlib,uuid; pathlib.Path("/var/lib/orbit-node/.orbit/node_id").write_text(str(uuid.uuid4()))'
  fi
  chown "$HELPER_USER:$HELPER_GROUP" "$NODE_STATE/node_id"
  chmod 0600 "$NODE_STATE/node_id"
  # The node id is an identifier, not a secret, and the desktop's Connect helper
  # must read it without root to provision this node's relay identity. The state
  # directory is 0700, so publish a root-owned, world-readable copy beside the
  # installed tools.
  install -d -o root -g root -m 0755 /usr/lib/orbit-node
  install -o root -g root -m 0644 "$NODE_STATE/node_id" /usr/lib/orbit-node/node_id
  if test ! -f "$NODE_STATE/config.json"; then
    runuser -u "$HELPER_USER" -- sh -c 'umask 077; printf "%s\n" "{\"projects\":{}}" > /var/lib/orbit-node/.orbit/config.json'
  fi
  if test ! -f "$MASTER_KEY"; then
    if find "$BROKER_RECORDS" -mindepth 1 -maxdepth 1 -type f -print -quit | grep -q .; then
      die "broker key missing while ciphertext exists; refusing replacement"
    fi
    umask 077
    dd if=/dev/urandom of="$MASTER_KEY" bs=32 count=1 status=none
  fi
  chown root:root "$MASTER_KEY"
  chmod 0400 "$MASTER_KEY"
  if test ! -f "$JOURNAL_KEY"; then
    test ! -f "$NODE_STATE/update-journal-v1.json" \
      || die "journal integrity key missing while an update journal exists"
    umask 077
    dd if=/dev/urandom of="$JOURNAL_KEY" bs=32 count=1 status=none
  fi
  chown root:root "$JOURNAL_KEY"
  chmod 0400 "$JOURNAL_KEY"
}

verify_artifact() {
  local artifact="$1"
  test -d "$artifact" || die "artifact directory missing"
  case "$(readlink -f "$artifact")" in /mnt/*|//*|*\\*) die "artifact must be staged on native Linux storage" ;; esac
  python3 "$(dirname "$0")/verify-package.py" "$artifact"
}

# The person's own way to talk to their helper's Orbit - `orbit-helper add
# <slug> --path <dir>` is how a Linux folder becomes a project on this node.
#
# It is deliberately NOT called `orbit`: inside WSL that name already resolves,
# through drvfs, to the Windows desktop's own launcher, and a registration that
# silently landed in the Windows config would be worse than no command at all.
#
# No sudo. The state directory belongs to the person now, which is the whole
# point of this change; a per-project sudo would have been the workaround.
write_node_cli_shim() {
  cat > /usr/bin/orbit-helper <<'SHIM'
#!/bin/sh
set -eu
app_root=/opt/orbit-node/current
state_root=/var/lib/orbit-node/.orbit
test -r "$state_root/node_id" || {
  echo "this account cannot read $state_root; run the Orbit helper installer from your own login" >&2
  exit 77
}
ORBIT_NODE_MODE=wsl-node
ORBIT_CONFIG_DIR="$state_root"
ORBIT_NODE_ID="$(tr -d '\r\n' < "$state_root/node_id")"
ORBIT_BOOT_HAS_WINDOW=0
ORBIT_IS_PACKAGED=1
ELECTRON_RUN_AS_NODE=1
export ORBIT_NODE_MODE ORBIT_CONFIG_DIR ORBIT_NODE_ID ORBIT_BOOT_HAS_WINDOW ORBIT_IS_PACKAGED ELECTRON_RUN_AS_NODE
exec "$app_root/runtime/electron/electron" "$app_root/app/src/index.js" "$@"
SHIM
  chown root:root /usr/bin/orbit-helper
  chmod 0755 /usr/bin/orbit-helper
}

install_units() {
  local version_dir="$1"
  install -o root -g root -m 0755 "$version_dir/service/orbit-node" /usr/bin/orbit-node
  install -d -o root -g root -m 0755 /usr/lib/orbit-node
  install -o root -g root -m 0755 "$version_dir/admin/orbit-node-admin.sh" /usr/lib/orbit-node/orbit-node-admin.sh
  install -o root -g root -m 0755 "$version_dir/admin/verify-package.py" /usr/lib/orbit-node/verify-package.py
  test ! -f "$version_dir/admin/connect-node.mjs" \
    || install -o root -g root -m 0755 "$version_dir/admin/connect-node.mjs" /usr/lib/orbit-node/connect-node.mjs
  install -o root -g root -m 0755 "$version_dir/updater/orbit-node-recover" /usr/bin/orbit-node-recover
  write_node_cli_shim
  test -n "$HELPER_USER" || die "helper account not resolved before unit installation"
  # The shipped unit is a template; the account is only knowable at install time.
  render_node_unit "$HELPER_USER" "$HELPER_GROUP" "$HELPER_HOME" \
    < "$version_dir/service/$NODE_SERVICE" > "/etc/systemd/system/.$NODE_SERVICE.$$"
  if grep -q '@ORBIT_HELPER_' "/etc/systemd/system/.$NODE_SERVICE.$$"; then
    rm -f -- "/etc/systemd/system/.$NODE_SERVICE.$$"
    die "unit template left an unresolved placeholder"
  fi
  chown root:root "/etc/systemd/system/.$NODE_SERVICE.$$"
  chmod 0644 "/etc/systemd/system/.$NODE_SERVICE.$$"
  mv -Tf "/etc/systemd/system/.$NODE_SERVICE.$$" "/etc/systemd/system/$NODE_SERVICE"
  write_broker_peer_dropin
  install -o root -g root -m 0644 "$version_dir/service/$BROKER_SERVICE" "/etc/systemd/system/$BROKER_SERVICE"
  install -o root -g root -m 0644 "$version_dir/service/$UPDATER_SERVICE" "/etc/systemd/system/$UPDATER_SERVICE"
  install -o root -g root -m 0644 "$version_dir/service/$UPDATER_PATH" "/etc/systemd/system/$UPDATER_PATH"
  systemctl daemon-reload
  systemctl enable "$BROKER_SERVICE" "$NODE_SERVICE" "$UPDATER_PATH" >/dev/null
  systemctl start "$UPDATER_PATH"
}

# The helper's own port, not the desktop's. A helper never listens on 4853 (the
# launcher says why), and a drop-in can move it, so ask systemd what the service
# is actually configured with before falling back to the launcher's default.
helper_port() {
  local configured
  configured="$(systemctl show "$NODE_SERVICE" -p Environment --value 2>/dev/null \
    | tr ' ' '\n' | sed -n 's/^ORBIT_PORT=//p' | tail -1)"
  printf '%s' "${configured:-${ORBIT_PORT:-4863}}"
}

wait_healthy() {
  local attempt
  local port
  port="$(helper_port)"
  for attempt in $(seq 1 45); do
    if test "$(systemctl is-active "$BROKER_SERVICE" 2>/dev/null || true)" = active \
        && test "$(systemctl is-active "$NODE_SERVICE" 2>/dev/null || true)" = active \
        && test -S /run/orbit/credential-broker.sock \
        && python3 -c 'import json,sys,urllib.request; value=json.load(urllib.request.urlopen("http://127.0.0.1:"+sys.argv[1]+"/health",timeout=2)); raise SystemExit(0 if value.get("ready", True) is not False else 1)' "$port" \
          >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

stage_version() {
  local artifact="$1"
  local version="$2"
  local target="$VERSIONS/$version"
  if test -d "$target"; then
    # Same version number, same content: nothing to stage. Same version number,
    # different content (a rebuilt helper from the same release line): replace it,
    # keeping the old tree beside it until activation succeeds.
    if cmp -s -- "$artifact/manifest.json" "$target/manifest.json"; then
      python3 "$(dirname "$0")/verify-package.py" "$target" >/dev/null
      return
    fi
    mv -T -- "$target" "$VERSIONS/.replaced-$version-$$"
  fi
  local staging="$VERSIONS/.staging-$version-$$"
  trap 'rm -rf -- "$staging"' RETURN
  install -d -o root -g root -m 0755 "$staging"
  cp -a -- "$artifact/." "$staging/"
  python3 "$(dirname "$0")/verify-package.py" "$staging" >/dev/null
  chown -R root:root "$staging"
  printf '%s\n' verified > "$staging/.orbit-update-complete"
  chmod 0444 "$staging/.orbit-update-complete"
  mv -- "$staging" "$target"
  trap - RETURN
}

activate() {
  local artifact="$1"
  local version
  version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["applicationVersion"])' "$artifact/manifest.json")"
  verify_artifact "$artifact" >/dev/null
  stage_version "$artifact" "$version"
  local old=""
  test -L "$CURRENT" && old="$(readlink "$CURRENT")"
  local next="$APP_ROOT/.current-$$"
  ln -s "versions/$version" "$next"
  mv -Tf "$next" "$CURRENT"
  install_units "$VERSIONS/$version"
  if systemctl restart "$BROKER_SERVICE" && systemctl restart "$NODE_SERVICE" && wait_healthy; then
    echo "{\"oldVersion\":\"${old##*/}\",\"newVersion\":\"$version\",\"protocolRange\":{\"min\":1,\"max\":1}}"
    return
  fi
  if test -n "$old"; then
    ln -s "$old" "$next"
    mv -Tf "$next" "$CURRENT"
    install_units "$APP_ROOT/$old"
    systemctl restart "$BROKER_SERVICE"
    systemctl restart "$NODE_SERVICE"
    wait_healthy || die "rollback version failed health verification"
  fi
  die "new version failed health verification; previous version restored"
}

install_or_upgrade() {
  local artifact="$1"
  preflight_host
  verify_artifact "$artifact" >/dev/null
  resolve_helper_user
  record_helper_user
  ensure_identities
  ensure_state
  migrate_state_owner
  write_agent_sessions_dropin "${ORBIT_HELPER_AGENT_SESSIONS:-}"
  activate "$artifact"
  # Only after the new units are live and healthy. A retirement before that
  # would strand the state if the activation rolled back.
  retire_legacy_service_user
}

# Repair is the half-migrated case: an install that changed the unit but not the
# state ownership, a state directory that changed owner but kept the old unit, a
# broker drop-in that never landed. Every step below is idempotent and each one
# re-asserts the whole contract rather than testing for a particular half.
repair() {
  test -L "$CURRENT" || die "no installed Orbit version"
  preflight_host
  resolve_helper_user
  record_helper_user
  ensure_identities
  ensure_state
  migrate_state_owner
  python3 "$(dirname "$0")/verify-package.py" "$(readlink -f "$CURRENT")" >/dev/null
  install_units "$(readlink -f "$CURRENT")"
  systemctl restart "$BROKER_SERVICE"
  systemctl restart "$NODE_SERVICE"
  wait_healthy
  retire_legacy_service_user
}

# ── Agent Sessions drop-in ───────────────────────────────────
# Mirrors the controller's Agent Sessions availability onto this helper. Sessions
# are on by default (src/agent-sessions/availability.js), so a controller that
# has them switched off writes an explicit 0; removing the file would leave them
# on. Absent value means "leave whatever is already configured alone".
write_agent_sessions_dropin() {
  local enabled="${1:-}"
  test -n "$enabled" || return 0
  test "$enabled" = 1 || enabled=0
  local dir=/etc/systemd/system/orbit-node.service.d
  local file="$dir/10-agent-sessions.conf"
  install -d -o root -g root -m 0755 "$dir"
  printf '[Service]\nEnvironment=ORBIT_AGENT_SESSIONS=%s\n' "$enabled" > "$file"
  chown root:root "$file"
  chmod 0644 "$file"
  systemctl daemon-reload
}

# ── Account connect / disconnect ─────────────────────────────
# The helper has no browser sign-in and no account JWT. The Windows desktop,
# which holds the JWT, provisions this node's relay identity against the
# Sivants API and hands the result over as a one-time, ten-minute bundle on
# STDIN. The bundle is moved into the prep process's environment and is never
# echoed, logged, or written to disk by this script.
connect_node() {
  local action="$1"
  test -L "$CURRENT" || die "no installed Orbit version"
  # Same account and same environment the service itself runs under, so the prep
  # writes into the state directory it will later read from.
  resolve_helper_user
  test -s "$NODE_STATE/node_id" || die "node identity missing; run install first"
  local bundle
  bundle="$(cat)"
  test -n "$bundle" || die "connect bundle required on stdin"
  local prep="$(readlink -f "$CURRENT")/admin/connect-node.mjs"
  test -f "$prep" || die "installed helper predates the connect channel; upgrade first"
  # The same runtime environment the launcher gives the service: the runtime
  # mode refuses to resolve without the node's own id.
  local node_id
  node_id="$(tr -d '\r\n' < "$NODE_STATE/node_id")"
  local result
  result="$(runuser -u "$HELPER_USER" -- env \
    ORBIT_CONNECT_BUNDLE="$bundle" \
    ORBIT_NODE_MODE=wsl-node \
    ORBIT_CONFIG_DIR="$NODE_STATE" \
    ORBIT_NODE_ID="$node_id" \
    ORBIT_BOOT_HAS_WINDOW=0 \
    ORBIT_IS_PACKAGED=1 \
    ELECTRON_RUN_AS_NODE=1 \
    HOME="$HELPER_HOME" \
    "$CURRENT/runtime/electron/electron" "$prep")" || die "$action refused by the helper"
  bundle=""
  if test "$action" = connect; then
    write_agent_sessions_dropin "${ORBIT_HELPER_AGENT_SESSIONS:-}"
  fi
  systemctl restart "$NODE_SERVICE"
  wait_healthy || die "helper did not become healthy after $action"
  printf '%s\n' "$result"
}

uninstall_orbit() {
  systemctl disable --now "$NODE_SERVICE" "$BROKER_SERVICE" "$UPDATER_PATH" "$UPDATER_SERVICE" >/dev/null 2>&1 || true
  rm -f "/etc/systemd/system/$NODE_SERVICE" "/etc/systemd/system/$BROKER_SERVICE" \
    "/etc/systemd/system/$UPDATER_SERVICE" "/etc/systemd/system/$UPDATER_PATH" \
    /usr/bin/orbit-node /usr/bin/orbit-node-recover /usr/bin/orbit-helper
  systemctl daemon-reload
  rm -rf -- "$APP_ROOT" "$ETC_ROOT" "$BROKER_STATE" /run/orbit /usr/lib/orbit-node \
    "$NODE_DROPIN_DIR" "$BROKER_DROPIN_DIR"
  userdel orbit-credential-broker >/dev/null 2>&1 || true
  # Keep /var/lib/orbit-node and everything in it so the node identity, vault,
  # database, logs and project metadata stay owned by the person and recoverable
  # for a later reinstall. The retired orbit-node account is not recreated.
}

# Sourcing this file with ORBIT_NODE_ADMIN_LIB=1 defines the functions without
# requiring root and without dispatching, which is how the unit-file rendering
# and the account refusals are unit tested against the real implementation
# rather than against a copy of it.
if test "${ORBIT_NODE_ADMIN_LIB:-}" = 1; then
  return 0 2>/dev/null || exit 0
fi

test_root
case "${1:-}" in
  install|upgrade) test "$#" -eq 2 || die "artifact required"; install_or_upgrade "$(readlink -f "$2")" ;;
  repair) test "$#" -eq 1 || die "repair takes no package path"; repair ;;
  connect|disconnect)
    test "$#" -eq 2 && test "$2" = "-" || die "usage: orbit-node-admin.sh $1 - (bundle on stdin)"
    connect_node "$1" ;;
  uninstall) test "$#" -eq 1 || die "uninstall takes no package path"; uninstall_orbit ;;
  *) die "usage: orbit-node-admin.sh install|upgrade <artifact> | connect - | disconnect - | repair | uninstall" ;;
esac
