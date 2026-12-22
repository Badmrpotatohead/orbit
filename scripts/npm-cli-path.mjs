import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const NPM_CLI_SUFFIX = join('node_modules', 'npm', 'bin', 'npm-cli.js');

export function npmCliPath(nodePath = process.env.npm_node_execpath || process.env.ORBIT_NODE_EXECUTABLE || process.execPath) {
  const configured = process.env.npm_execpath;
  if (configured && !/\.(?:cmd|bat)$/i.test(configured)) return resolve(configured);

  const candidates = process.platform === 'win32'
    ? [join(dirname(nodePath), NPM_CLI_SUFFIX)]
    : [
        join(dirname(nodePath), '..', 'lib', NPM_CLI_SUFFIX),
        join(dirname(nodePath), NPM_CLI_SUFFIX),
      ];
  const candidate = candidates.find(existsSync);
  if (!candidate) {
    throw new Error(`Unable to locate npm's JavaScript entry point for ${nodePath}.`);
  }
  return candidate;
}
