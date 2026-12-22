import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fingerprintSourceDir, SOURCE_IDENTITY_ALGORITHM } from '../src/source-bundle-identity.js'

const rootDir = dirname(fileURLToPath(import.meta.url))
const packageJson = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { version?: string }

const buildTime = new Date().toISOString()
const buildRevision = getBuildRevision()
const buildPrompt = process.env.ORBIT_MOBILE_BUILD_PROMPT?.trim() || null
const buildId = `${packageJson.version || '0.0.0'}:${buildRevision}:${buildTime}`
const stubbedNodeBuiltins = new Set(['fs', 'path', 'os', 'crypto'])

// #7173 — a build must carry the identity of the source it actually compiled,
// not merely the revision that happened to be checked out. `revision` is the
// pre-commit HEAD when an agent builds before committing, which is exactly how
// build.json ended up naming 964dc3c1 while newer source sat in the tree. The
// fingerprint below is computed from the source files vite is about to read, so
// any later checker can recompute it from a working tree or from a commit and
// prove the served bundle matches.
const sourceIdentity = fingerprintSourceDir(join(rootDir, 'src'))
const sourceRevision = getSourceRevision()

// The last commit that touched the mobile source, recorded for operators. It is
// advisory: when the build runs on a dirty tree (the normal agent order — edit,
// build, commit) it names the commit the edits are based on, not the edits.
function getSourceRevision(): string | null {
  try {
    const revision = execFileSync('git', ['log', '-1', '--format=%H', '--', 'src'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return revision || null
  } catch {
    return null
  }
}

// A build must identify the source it contains, not whichever completion-log
// entry happens to appear first. CI/release callers may supply the immutable
// deployment revision; local builds resolve the checked-out revision directly.
function getBuildRevision(): string {
  const supplied = process.env.ORBIT_MOBILE_BUILD_REVISION
    || process.env.VERCEL_GIT_COMMIT_SHA
    || process.env.GITHUB_SHA
  if (supplied?.trim()) return supplied.trim()
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || 'unknown'
  } catch {
    return 'unknown';
  }
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'browser-safe-completion-verdict-authority',
      transform(code, id) {
        const normalized = id.replace(/\\/g, '/')
        if (!normalized.endsWith('/src/modules/pipeline-store.js')
          && !normalized.endsWith('/src/modules/pipeline-action-policy.cjs')) {
          return null
        }
        const stripped = code.replace(
          /\|\| \(typeof module === 'object' && module && typeof module\.require === 'function'\s*\? module\.require\('\.\.\/completion-verdict-reader\.cjs'\)\s*: null\)/g,
          '',
        )
        return stripped === code ? null : stripped
      },
    },
    {
      name: 'sw-build-time',
      closeBundle() {
        const swPath = join(rootDir, 'dist', 'sw.js')
        if (existsSync(swPath)) {
          const content = readFileSync(swPath, 'utf8')
          const stamped = content.replace('__BUILD_TIME__', buildTime)
          writeFileSync(swPath, stamped)
        }
        writeFileSync(join(rootDir, 'dist', 'build.json'), JSON.stringify({
          buildId,
          version: packageJson.version || '0.0.0',
          buildTime,
          revision: buildRevision,
          prompt: buildPrompt,
          sourceFingerprint: sourceIdentity.fingerprint,
          sourceFingerprintAlgorithm: SOURCE_IDENTITY_ALGORITHM,
          sourceFileCount: sourceIdentity.fileCount,
          sourceRevision,
        }))
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(packageJson.version || '0.0.0'),
    __BUILD_TIME__: JSON.stringify(buildTime),
    __BUILD_REVISION__: JSON.stringify(buildRevision),
    __BUILD_PROMPT__: JSON.stringify(buildPrompt),
    __BUILD_ID__: JSON.stringify(buildId),
    __BUILD_SOURCE_FINGERPRINT__: JSON.stringify(sourceIdentity.fingerprint),
  },
  base: '/mobile/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      plugins: [
        {
          name: 'stub-node-builtins',
          resolveId(id: string) {
            const builtin = id.startsWith('node:') ? id.slice(5) : id
            if (stubbedNodeBuiltins.has(builtin)) {
              return { id: `\0stub:${builtin}`, external: false }
            }
          },
          load(id: string) {
            if (!id.startsWith('\0stub:')) return null
            const builtin = id.slice('\0stub:'.length)
            return `
const logStub = (method, value) => {
  console.error('Node builtin stubbed in browser bundle:', '${builtin}.' + method, value ?? '');
};
const emptyBytes = () => typeof Buffer !== 'undefined' && typeof Buffer.alloc === 'function' ? Buffer.alloc(0) : new Uint8Array(0);
export const readFileSync = (path) => {
  logStub('readFileSync', path);
  return emptyBytes();
};
export const existsSync = () => false;
export const writeFileSync = (path) => {
  logStub('writeFileSync', path);
};
export const join = (...parts) => parts.filter(Boolean).join('/');
export const resolve = (...parts) => parts.filter(Boolean).join('/');
export const dirname = (path = '') => String(path).split('/').slice(0, -1).join('/') || '.';
export const basename = (path = '') => String(path).split('/').pop() || '';
export const extname = (path = '') => {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
};
export const homedir = () => '';
export const tmpdir = () => '';
export const platform = () => 'browser';
export const randomUUID = () => globalThis.crypto?.randomUUID?.() ?? '00000000-0000-4000-8000-000000000000';
export const createHash = () => ({
  update() { return this; },
  digest() { return ''; },
});
export default {
  readFileSync,
  existsSync,
  writeFileSync,
  join,
  resolve,
  dirname,
  basename,
  extname,
  homedir,
  tmpdir,
  platform,
  randomUUID,
  createHash,
};
`
          },
        },
      ],
    },
  },
})
