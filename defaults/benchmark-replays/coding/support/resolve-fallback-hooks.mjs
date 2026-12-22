import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
let parentURL;
export function initialize(data) { parentURL = pathToFileURL(join(data.root, 'package.json')).href; }
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const bare = !/^(\.|\/|[a-zA-Z]:[\/]|file:|node:|data:)/.test(specifier) && !specifier.startsWith('#');
    if (bare && parentURL && (error?.code === 'ERR_MODULE_NOT_FOUND')) {
      return nextResolve(specifier, { ...context, parentURL });
    }
    throw error;
  }
}
