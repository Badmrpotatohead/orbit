#!/usr/bin/env python3
"""Fixed disposable PostgreSQL operation owned by the existing Mac run host.

The agent receives restricted synthetic logins, never bootstrap credentials or
an executable/argument/SQL endpoint. stdin accepts only restart and stop.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import select
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading


def main():
    private, queue_id, executable_root, socket_directory, *auth_runtime = sys.argv[1:]
    private = Path(private).resolve(strict=True)
    pg = Path(executable_root).resolve(strict=True)
    work = Path(tempfile.mkdtemp(prefix='postgres-', dir=private))
    work.chmod(0o700)
    data = work / 'data'
    bootstrap = secrets.token_urlsafe(32)
    passwords = {name: secrets.token_urlsafe(32) for name in ['orbit_installer', 'orbit_a', 'orbit_b', 'orbit_finalizer']}
    started = False
    relay = None
    auth = None
    auth_relay = None
    auth_descriptor = None
    auth_thread = None
    relay_path = Path(socket_directory).resolve(strict=True) / '.s.PGSQL.5432'
    env = {k: v for k, v in os.environ.items() if not k.startswith(
        ('PG', 'ORBIT_', 'GIT_', 'NODE_', 'FIREBASE_', 'GOOGLE_', 'GCLOUD_', 'CLOUDSDK_'))}
    env['HOME'] = str(work)
    env['TMPDIR'] = str(work)

    def run(program, args, sql=None, user=None, secret=None):
        child_env = dict(env)
        if secret:
            child_env['PGPASSWORD'] = secret
        result = subprocess.run([str(pg / program), *args], input=sql, text=True,
                                capture_output=True, env=child_env, cwd=work)
        if result.returncode:
            raise RuntimeError(f'{program} exit {result.returncode}: {result.stderr.strip()}')
        return result.stdout.strip()

    def emit(value):
        print(json.dumps(value), flush=True)

    def start():
        nonlocal started
        started = True  # pg_ctl may time out after starting; still stop it.
        run('pg_ctl', ['-D', str(data), '-l', str(work / 'postgres.log'), '-w', 'start'])

    def stop():
        nonlocal started
        if started:
            run('pg_ctl', ['-D', str(data), '-m', 'fast', '-w', 'stop'])
            started = False

    def start_relay(path, port):
        class FixedConnection(socketserver.BaseRequestHandler):
            def handle(self):
                with socket.create_connection(('127.0.0.1', port)) as connection:
                    peers = {self.request: connection, connection: self.request}
                    while True:
                        ready, _, _ = select.select(list(peers), [], [])
                        for source in ready:
                            packet = source.recv(io.DEFAULT_BUFFER_SIZE)
                            if not packet:
                                return
                            peers[source].sendall(packet)
        server = socketserver.ThreadingUnixStreamServer(str(path), FixedConnection)
        server.daemon_threads = True
        path.chmod(0o600)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server

    def interrupt(_signum, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)
    try:
        if auth_runtime:
            node, firebase = auth_runtime
            project = 'demo-orbit-q' + queue_id + '-' + secrets.token_hex(4)
            reservations = [socket.socket() for _ in ('auth', 'hub', 'logging')]
            try:
                for reservation in reservations:
                    reservation.bind(('127.0.0.1', 0))
                auth_port, hub_port, logging_port = [item.getsockname()[1] for item in reservations]
            finally:
                for reservation in reservations:
                    reservation.close()
            config_path = work / 'firebase.json'
            config_path.write_text(json.dumps({'emulators': {
                'auth': {'host': '127.0.0.1', 'port': auth_port},
                'hub': {'host': '127.0.0.1', 'port': hub_port},
                'logging': {'host': '127.0.0.1', 'port': logging_port},
                'ui': {'enabled': False}, 'singleProjectMode': True}}))
            auth = subprocess.Popen([node, firebase, 'emulators:start', '--only', 'auth',
                '--project', project, '--config', str(config_path)], cwd=work,
                env={**{key: value for key, value in env.items() if key in
                    ('PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'ELECTRON_RUN_AS_NODE')},
                    'CI': 'true', 'NO_COLOR': '1', 'FIREBASE_CLI_DISABLE_TELEMETRY': '1'},
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            # Read the pinned CLI's readiness event; no elapsed delay authorizes use.
            auth_log = (work / 'firebase.log').open('w')
            for line in auth.stdout:
                auth_log.write(line)
                auth_log.flush()
                if 'All emulators ready!' in line:
                    break
            else:
                auth_log.close()
                raise RuntimeError('Fixed Firebase Auth emulator exited before readiness')
            def drain_auth():
                for line in auth.stdout:
                    auth_log.write(line)
                auth_log.close()
            auth_thread = threading.Thread(target=drain_auth, daemon=True)
            auth_thread.start()
            auth_path = Path(socket_directory).resolve(strict=True) / 'auth.sock'
            auth_relay = start_relay(auth_path, auth_port)
            auth_descriptor = {'identityMode': 'firebase-emulator', 'projectId': project,
                'clientSocket': str(auth_path), 'runtimeVersion': '15.34.2'}
        version = run('postgres', ['--version'])
        if ' 16.' not in version:
            raise RuntimeError('Native provider requires installed PostgreSQL 16')
        pwfile = work / 'bootstrap-password'
        pwfile.write_text(bootstrap)
        pwfile.chmod(0o600)
        run('initdb', ['-D', str(data), '-U', 'orbit_bootstrap', '--auth-local=reject',
                       '--auth-host=scram-sha-256', '--pwfile=' + str(pwfile), '--no-instructions'])
        pwfile.unlink()
        with socket.socket() as reservation:
            reservation.bind(('127.0.0.1', 0))
            port = reservation.getsockname()[1]
        with (data / 'postgresql.conf').open('a') as config:
            config.write(f"\nlisten_addresses='127.0.0.1'\nport={port}\nunix_socket_directories=''\nfsync=on\nsynchronous_commit=on\n")
        start()
        # Only this fixed bootstrap runs as superuser. The installer can create
        # disposable roles/schemas for real managed-install tests, but cannot
        # impersonate this bootstrap or acquire SUPERUSER/BYPASSRLS/OS roles.
        statements = '\n'.join(
            f"CREATE ROLE {name} LOGIN PASSWORD '{secret}' NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOREPLICATION {'CREATEROLE' if name == 'orbit_installer' else 'NOCREATEROLE'};"
            for name, secret in passwords.items())
        statements += "\nREVOKE CONNECT ON DATABASE postgres FROM PUBLIC;\n"
        statements += "CREATE DATABASE orbit_native OWNER orbit_installer;\n"
        statements += "REVOKE ALL ON DATABASE orbit_native FROM PUBLIC;\n"
        statements += "GRANT CONNECT ON DATABASE orbit_native TO orbit_a, orbit_b, orbit_finalizer;\n"
        psql_args = ['-X', '-w', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', str(port)]
        run('psql', [*psql_args, '-U', 'orbit_bootstrap', '-d', 'postgres'],
            sql=statements, secret=bootstrap)
        # PostgreSQL 16 gives a CREATEROLE creator ADMIN-only membership with
        # bootstrap as grantor. The installer cannot remove that grant itself.
        # This fixed test-facility operation only removes those memberships; it
        # is not product catalog finalization or approval of a caller's digest.
        run('psql', [*psql_args, '-U', 'orbit_bootstrap', '-d', 'orbit_native'], sql="""
CREATE SCHEMA orbit_native_fixture AUTHORIZATION orbit_bootstrap;
REVOKE ALL ON SCHEMA orbit_native_fixture FROM PUBLIC;
CREATE FUNCTION orbit_native_fixture.release_installer_memberships() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
DECLARE item record; removed integer := 0;
BEGIN
  FOR item IN SELECT r.rolname FROM pg_auth_members m
    JOIN pg_roles r ON r.oid=m.roleid
    JOIN pg_roles member_role ON member_role.oid=m.member
    JOIN pg_roles grantor_role ON grantor_role.oid=m.grantor
    WHERE member_role.rolname='orbit_installer' AND grantor_role.rolname='orbit_bootstrap'
      AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option
      AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolreplication
  LOOP
    EXECUTE format('REVOKE %I FROM orbit_installer GRANTED BY orbit_bootstrap CASCADE', item.rolname);
    removed := removed + 1;
  END LOOP;
  RETURN removed;
END
$body$;
REVOKE ALL ON FUNCTION orbit_native_fixture.release_installer_memberships() FROM PUBLIC;
GRANT USAGE ON SCHEMA orbit_native_fixture TO orbit_finalizer;
GRANT EXECUTE ON FUNCTION orbit_native_fixture.release_installer_memberships() TO orbit_finalizer;
""", secret=bootstrap)
        # Deny bootstrap logins even with a leaked password; keep it out of
        # both the descriptor and the mutation pool, including after restart.
        (data / 'pg_hba.conf').write_text(
            'host all orbit_bootstrap 127.0.0.1/32 reject\n'
            'host orbit_native all 127.0.0.1/32 scram-sha-256\n')
        run('pg_ctl', ['-D', str(data), 'reload'])
        bootstrap = None
        # Replace the broad loopback exception with ONE fixed Unix capability.
        # PostgreSQL still sees real concurrent TCP connections on loopback;
        # clients cannot choose a host/port or reach other local services.
        relay = start_relay(relay_path, port)
        emit({'state': 'ready', 'schema': 'orbit.run-native-postgres/1', 'queueRowId': int(queue_id),
              'host': '127.0.0.1', 'port': port, 'database': 'orbit_native', 'version': version,
              'clientHost': str(relay_path.parent), 'clientPort': 5432,
              **({'firebaseAuth': auth_descriptor} if auth_descriptor else {}),
              'fixtureMembershipRelease': 'orbit_native_fixture.release_installer_memberships()',
              'postgresSha256': hashlib.sha256((pg / 'postgres').read_bytes()).hexdigest(),
              'providerSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
              'logins': {name: {'user': name, 'password': secret} for name, secret in passwords.items()}})
        for line in sys.stdin:
            request = json.loads(line)
            if request == {'action': 'restart'}:
                stop()
                start()
                emit({'state': 'restarted'})
            elif request == {'action': 'stop'}:
                break
            else:
                # No SQL, paths, roles, commands or caller-chosen arguments.
                emit({'state': 'refused', 'reason': 'Only fixed restart and stop operations are supported'})
        stop()
    finally:
        stop()
        if relay:
            relay.shutdown()
            relay.server_close()
            relay_path.unlink()
        if auth_relay:
            auth_relay.shutdown()
            auth_relay.server_close()
            auth_path.unlink()
        if auth:
            if auth.poll() is None:
                auth.terminate()
            auth.wait()
            if auth_thread:
                auth_thread.join()
        shutil.rmtree(work)
        emit({'state': 'closed', 'cleaned': not work.exists()})


if __name__ == '__main__':
    main()
