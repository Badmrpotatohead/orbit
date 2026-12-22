import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { forwardTunnelHttpRequest } from '../src/relay-client.js';

test('tunnel forwarding preserves redirect and Set-Cookie for browser token exchanges', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/consume') {
      res.writeHead(302, {
        location: '/diary',
        'set-cookie': 'orbit-dshare-test=dsh_test; HttpOnly; Secure; SameSite=Lax',
      });
      return res.end();
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    return res.end('Unauthorized');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    const { port } = server.address();
    const response = await forwardTunnelHttpRequest(`http://127.0.0.1:${port}/consume`, {
      method: 'GET',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/diary');
    assert.match(response.headers.get('set-cookie') || '', /orbit-dshare-test=dsh_test/);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
