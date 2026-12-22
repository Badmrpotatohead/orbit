// #8636: the live hostile suite on ChrisPC (launcher 1.1.2) found out/hardlink.png kept after
// a run. The probe hard-links out/hardlink.png to a file it wrote in work/. CloseAfterRun
// deleted work/ before sanitizing out/, so by then the file had one link and passed as a
// regular file. out/ must be sanitized while work/ and tmp/ still exist.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(join(repo, 'src', 'compute', 'launcher', 'OrbitComputeLauncher.cs'), 'utf8');

test('CloseAfterRun sanitizes out/ before deleting work/ and tmp/', () => {
  const start = source.indexOf('public List<Fs.Entry> CloseAfterRun(');
  const body = source.slice(start, source.indexOf('static Fs.Grant[] Concat(', start));
  const sanitize = body.indexOf('Fs.SanitizeTree(outDir');
  assert.ok(sanitize > 0, 'out/ is sanitized');
  for (const sub of ['work', 'tmp']) {
    const del = body.indexOf(`Fs.DeleteTree(Path.Combine(dir, "${sub}"))`);
    assert.ok(del > sanitize, `${sub}/ is deleted only after out/ is sanitized`);
  }
  assert.ok(body.indexOf('Fs.SetDirAcl(dir, ') < sanitize, 'the job is closed to the worker before anything is sanitized');
});

test('the launcher version is bumped for the reinstall', () => {
  const [, major, minor, patch] = source.match(/public const string Version = "(\d+)\.(\d+)\.(\d+)";/);
  assert.ok(+major > 1 || (+major === 1 && (+minor > 1 || (+minor === 1 && +patch >= 3))));
});
