// Real official Auth emulator over the run's exact Unix capability; no verifier doubles.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { initializeApp, deleteApp } = require(process.argv[2]);
const { getAuth } = require(process.argv[3]);
(async () => {
  const provider = spawn(process.env.ORBIT_AGENT_HOST_NODE,
    [process.env.ORBIT_AGENT_HOST_HELPER, 'hook', 'postgres'], { stdio: ['pipe', 'pipe', 'pipe'] });
  provider.stderr.resume();
  const exited = once(provider, 'close');
  const lines = createInterface({ input: provider.stdout })[Symbol.asyncIterator]();
  let app, auth, uid, agent;
  const cases = [];
  try {
    const descriptor = JSON.parse((await lines.next()).value);
    const fixture = descriptor.firebaseAuth;
    if (descriptor.state !== 'ready' || fixture.identityMode !== 'firebase-emulator'
      || !fixture.projectId.startsWith('demo-orbit-q8401-') || fixture.runtimeVersion !== '15.34.2') throw Error('Wrong fixture identity');
    process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
    process.env.GCLOUD_PROJECT = fixture.projectId;
    class UnixAgent extends http.Agent {
      createConnection() { return net.createConnection({ path: fixture.clientSocket }); }
    }
    agent = new UnixAgent();
    app = initializeApp({ projectId: fixture.projectId, httpAgent: agent }, 'studioanchor-foundation');
    auth = getAuth(app); uid = 'synthetic-' + randomUUID();
    const password = randomUUID(), email = uid + '@example.invalid';
    await auth.createUser({ uid, email, password });
    const token = await new Promise((resolve, reject) => {
      const request = http.request({ socketPath: fixture.clientSocket, method: 'POST',
        path: '/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fixture',
        headers: { 'content-type': 'application/json' } }, response => {
        let body = ''; response.setEncoding('utf8'); response.on('data', data => { body += data; });
        response.on('end', () => {
          const value = JSON.parse(body);
          if (response.statusCode !== 200 || !value.idToken) reject(Error('Synthetic sign-in refused'));
          else resolve(value.idToken);
        });
      });
      request.on('error', reject); request.end(JSON.stringify({ email, password, returnSecureToken: true }));
    });
    cases.push('real synthetic account and password sign-in over fixed Unix socket');
    // The real Admin SDK requires a five-minute minimum session-cookie duration.
    const cookie = await auth.createSessionCookie(token, { expiresIn: 5 * 60 * 1000 });
    const decoded = await auth.verifySessionCookie(cookie, true);
    if (decoded.uid !== uid || decoded.aud !== fixture.projectId
      || decoded.iss !== 'https://session.firebase.google.com/' + fixture.projectId) throw Error('Session binding mismatch');
    cases.push('actual revocation-aware SDK session-cookie verification and exact demo audience');
    await auth.updateUser(uid, { disabled: true });
    let refused = false;
    try { await auth.verifySessionCookie(cookie, true); } catch (error) { refused = error.code === 'auth/user-disabled'; }
    if (!refused) throw Error('Disabled session was accepted');
    cases.push('real identity revocation refuses disabled account');
  } finally {
    if (auth && uid) await auth.deleteUser(uid);
    if (app) await deleteApp(app);
    agent?.destroy();
    if (provider.exitCode == null) provider.stdin.end('{"action":"stop"}\n');
    const closed = JSON.parse((await lines.next()).value);
    if (closed.state !== 'closed' || !closed.cleaned || (await exited)[0] !== 0) throw Error('Fixture cleanup failed');
    cases.push('Auth and PostgreSQL stop with the same run-owned provider');
  }
  console.log(JSON.stringify({ fixtureOnly: true, productionCredentialsUsed: false, cases }));
})().catch(error => { console.error(error.code || error.message); process.exitCode = 1; });
