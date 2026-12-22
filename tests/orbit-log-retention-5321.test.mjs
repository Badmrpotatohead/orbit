import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function rotatedName(index) {
  return `orbit.log.2026-07-16T${String(index).padStart(2, '0')}-00-00-000Z.old`;
}

test('main-log retention keeps multiple rotations and six-hour-old Electron crash evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-log-retention-'));
  const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = directory;
  try {
    const now = Date.now();
    await writeFile(join(directory, 'orbit.log'), 'last-known-good boot evidence\n');
    const logger = await import(`../src/logger.js?retention-test=${Date.now()}`);
    const bootRotation = logger.rotateOrbitLogForBoot();
    assert.equal(bootRotation.rotated, true);
    assert.equal(await readFile(join(directory, 'orbit.log.1'), 'utf8'), 'last-known-good boot evidence\n');

    for (let index = 0; index < 49; index++) {
      const file = join(directory, rotatedName(index));
      await writeFile(file, `rotation ${index}\n`);
      await utimes(file, now / 1000, now / 1000);
    }
    const expired = join(directory, rotatedName(49));
    await writeFile(expired, 'expired rotation\n');
    await utimes(expired, (now - 31 * 60 * 60 * 1000) / 1000, (now - 31 * 60 * 60 * 1000) / 1000);

    const sixHoursAgo = new Date(now - 6 * 60 * 60 * 1000).toISOString();
    const stale = new Date(now - 31 * 60 * 60 * 1000).toISOString();
    await writeFile(join(directory, 'orbit.log'), `[${sixHoursAgo}] [main-crash] retained evidence\n[${stale}] old line\n`);

    logger.pruneOrbitLogFamilies();
    await logger.pruneOrbitLogByAge();

    const rotations = (await readdir(directory)).filter((file) => file.endsWith('.old'));
    assert.equal(rotations.length, 48);
    const active = await readFile(join(directory, 'orbit.log'), 'utf8');
    assert.match(active, /\[main-crash\] retained evidence/);
    assert.doesNotMatch(active, /old line/);
    assert.equal(await readFile(join(directory, 'orbit.log.1'), 'utf8'), 'last-known-good boot evidence\n');
  } finally {
    if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
    await rm(directory, { recursive: true, force: true });
  }
});
