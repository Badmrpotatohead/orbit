import assert from 'node:assert/strict';
import test from 'node:test';
import { copyWebVersionLink, getWebVersionUrl, shareWebVersionLink } from '../src/components/mobile/webVersion.ts';

test('builds the clean browser entry URL from the authoritative origin', () => {
  assert.equal(
    getWebVersionUrl('https://orbit.example/mobile/?token=secret#pipeline'),
    'https://orbit.example/',
  );
  assert.equal(getWebVersionUrl('https://tunnel.example:8443/mobile/'), 'https://tunnel.example:8443/');
});

test('copies the clean URL and reports clipboard failures', async () => {
  let copied = '';
  const success = await copyWebVersionLink('https://orbit.example/', {
    writeText: async (value) => { copied = value; },
  });
  assert.deepEqual(success, { status: 'copied', message: 'Web version link copied' });
  assert.equal(copied, 'https://orbit.example/');

  const failure = await copyWebVersionLink('https://orbit.example/', {
    writeText: async () => { throw new Error('clipboard unavailable'); },
  });
  assert.equal(failure.status, 'failed');
  assert.match(failure.message, /Could not copy/);
});

test('uses native sharing when supported without copying', async () => {
  let shared: ShareData | undefined;
  let copyCount = 0;
  const result = await shareWebVersionLink('https://orbit.example/', {
    share: async (data) => { shared = data; },
    clipboard: { writeText: async () => { copyCount += 1; } },
  });

  assert.deepEqual(result, { status: 'shared', message: 'Share sheet opened' });
  assert.deepEqual(shared, { title: 'Orbit', url: 'https://orbit.example/' });
  assert.equal(copyCount, 0);
});

test('falls back to copying when native sharing is unavailable', async () => {
  let copied = '';
  const result = await shareWebVersionLink('https://orbit.example/', {
    clipboard: { writeText: async (value) => { copied = value; } },
  });

  assert.deepEqual(result, { status: 'copied', message: 'Sharing is unavailable; web version link copied' });
  assert.equal(copied, 'https://orbit.example/');
});

test('falls back to copying after a native sharing failure', async () => {
  let copied = '';
  const result = await shareWebVersionLink('https://orbit.example/', {
    share: async () => { throw new Error('share unavailable'); },
    clipboard: { writeText: async (value) => { copied = value; } },
  });

  assert.deepEqual(result, { status: 'copied', message: 'Sharing failed; web version link copied instead' });
  assert.equal(copied, 'https://orbit.example/');
});
