import assert from 'node:assert/strict';

const baseUrl = process.env.ORBIT_LIVE_BASE_URL || 'http://127.0.0.1:4853';
const endpoint = `${baseUrl}/api/completions/orbit/5227`;

for (const route of ['log', 'raw-log']) {
  const response = await fetch(`${endpoint}/${route}?queueRowId=9260&download=1`);
  const body = Buffer.from(await response.arrayBuffer());
  const disposition = response.headers.get('content-disposition') || '';
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] || null;

  assert.equal(response.status, 200);
  assert.ok(filename, `${route} response should include a download filename`);
  assert.ok(body.length > 0, `${route} response should be non-empty`);
  if (route === 'log') {
    assert.equal(filename, '5227-orbit--q9260.clean.log');
  } else {
    assert.equal(filename, '5227-orbit--q9260.log');
  }

  console.log(JSON.stringify({
    route,
    status: response.status,
    filename,
    bytes: body.length,
    prefix: body.toString('utf8', 0, 24),
  }));
}
