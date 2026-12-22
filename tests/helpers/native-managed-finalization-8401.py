#!/usr/bin/env python3
"""Actual scoped provider check. Never emits descriptors, SQL or credentials."""
import json
import os
import secrets
import subprocess

provider = subprocess.Popen([os.environ['ORBIT_AGENT_HOST_NODE'], os.environ['ORBIT_AGENT_HOST_HELPER'],
    'hook', 'postgres'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
proof = {'cases': [], 'fixtureOnly': True, 'productCatalogApproved': False}
try:
    descriptor = json.loads(provider.stdout.readline())
    assert descriptor['state'] == 'ready'
    assert descriptor['fixtureMembershipRelease'] == 'orbit_native_fixture.release_installer_memberships()'
    role = 'native_runtime_8401'
    password = secrets.token_urlsafe(32)
    descriptor['logins'][role] = {'user': role, 'password': password}

    def sql(user, text, succeeds=True):
        login = descriptor['logins'][user]
        env = {**os.environ, 'PGPASSWORD': login['password']}
        result = subprocess.run(['/opt/homebrew/opt/postgresql@16/bin/psql', '-X', '-w', '-A', '-t',
            '-v', 'ON_ERROR_STOP=1', '-h', descriptor['clientHost'], '-p', str(descriptor['clientPort']),
            '-U', user, '-d', descriptor['database']], input=text, text=True, capture_output=True, env=env)
        assert (result.returncode == 0) == succeeds, 'Unexpected restricted SQL outcome for ' + user
        return result.stdout.strip()

    sql('orbit_installer', f"CREATE ROLE {role} LOGIN PASSWORD '{password}' NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOINHERIT;")
    assert sql('orbit_installer', f"SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles g ON g.oid=m.grantor WHERE r.rolname='{role}' AND g.rolname='orbit_bootstrap' AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option;") == '1'
    proof['cases'].append('PG16 bootstrap-granted ADMIN membership reproduced')
    sql('orbit_installer', f'REVOKE {role} FROM orbit_installer;')
    assert sql('orbit_installer', f"SELECT count(*) FROM pg_auth_members WHERE roleid='{role}'::regrole;") == '1'
    proof['cases'].append('ordinary installer revoke cannot remove bootstrap grant')
    for user in ['orbit_installer', 'orbit_a', 'orbit_b', role]:
        if user == role:
            sql('orbit_installer', f'GRANT CONNECT ON DATABASE orbit_native TO {role};')
        sql(user, 'SELECT orbit_native_fixture.release_installer_memberships();', succeeds=False)
    proof['cases'].append('installer and all runtime logins denied fixture release')
    assert sql('orbit_finalizer', 'SELECT orbit_native_fixture.release_installer_memberships();') == '1'
    assert sql('orbit_finalizer', f"SELECT count(*) FROM pg_auth_members WHERE roleid='{role}'::regrole OR member='{role}'::regrole;") == '0'
    assert sql('orbit_finalizer', 'SELECT orbit_native_fixture.release_installer_memberships();') == '0'
    proof['cases'].append('independent finalizer removes exact membership idempotently')
    for user in ['orbit_installer', 'orbit_finalizer']:
        for command in [f'SET ROLE {role};', f'GRANT {role} TO orbit_a;', 'SET ROLE orbit_bootstrap;',
                        f'ALTER ROLE {user} SUPERUSER;', f'ALTER ROLE {user} BYPASSRLS;']:
            sql(user, command, succeeds=False)
    proof['cases'].append('installer cannot reacquire role and finalizer cannot impersonate or escalate')
    assert sql(role, 'SELECT session_user=current_user AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb FROM pg_roles WHERE rolname=current_user;') == 't'
    proof['cases'].append('created login remains independently usable with restricted identity')
finally:
    if provider.poll() is None:
        provider.stdin.write('{"action":"stop"}\n')
        provider.stdin.flush()
    closed = json.loads(provider.stdout.readline())
    assert closed['state'] == 'closed' and closed['cleaned'] is True
    assert provider.wait() == 0
    proof['cases'].append('run-owned cluster cleanup acknowledged')
print(json.dumps(proof))
