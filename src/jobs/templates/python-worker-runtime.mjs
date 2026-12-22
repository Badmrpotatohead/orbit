// This adapter runs inside Orbit's isolated Node job. The VM context supplies
// Pyodide's browser APIs. The operating-system worker provides isolation.
import { createContext, runInContext } from 'node:vm';
import { gunzipSync } from 'node:zlib';
import { webcrypto } from 'node:crypto';

export async function runPython(input, files, source) {
  const origin = 'https://orbit-worker.invalid/';
  const decode = name => gunzipSync(Buffer.from(files[name], 'base64'));
  const context = createContext({
    console, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout, performance,
    crypto: webcrypto, location: new URL(origin), navigator: { userAgent: 'Orbit' },
    Response, fetch: async request => {
      const url = new URL(String(request), origin);
      const name = url.pathname.slice(1);
      if (url.origin !== new URL(origin).origin || !Object.hasOwn(files, name)) {
        throw new Error('This Python worker only has its bundled standard library.');
      }
      return new Response(decode(name), { headers: {
        'content-type': name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
      } });
    },
  });
  runInContext('globalThis.self = globalThis; globalThis.WorkerGlobalScope = Object;', context);
  for (const name of ['pyodide.asm.js', 'pyodide.js']) {
    runInContext(decode(name).toString('utf8'), context, { filename: name });
  }
  const python = await context.loadPyodide({
    indexURL: origin, lockFileContents: decode('pyodide-lock.json').toString('utf8'),
  });
  python.globals.set('_orbit_input_json', JSON.stringify(input));
  await python.runPythonAsync(source);
  return JSON.parse(await python.runPythonAsync(
    'import json as _orbit_json\n_orbit_json.dumps(run(_orbit_json.loads(_orbit_input_json)), allow_nan=False)',
  ));
}
