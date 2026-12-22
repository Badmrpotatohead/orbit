// Runs only in the installed project worker. The launcher sets cwd to work/.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

try {
  const request = JSON.parse(process.argv[2]);
  const value = request.probe === true ? { ready: true }
    : await (await import(pathToFileURL(resolve('../in/job.mjs')).href)).default(request.input);
  const output = JSON.stringify(value);
  if (typeof output !== 'string' || Buffer.byteLength(output) > 32 * 1024 * 1024) {
    throw new Error('The job must return a JSON value of at most 32 MiB.');
  }
  writeFileSync('../out/result.json', output, { flag: 'wx' });
  console.log('ORBIT_RESULT {"ok":true}');
} catch (error) {
  console.error(String(error?.message || error).slice(0, 2048));
  process.exitCode = 1;
}
