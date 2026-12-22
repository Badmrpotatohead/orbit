// Export the Git index (or --ref <commit>) to an empty, external directory.
// --check <directory> independently scans an existing export without writing to it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from '../src/managed-child-process.js';
import { createHash } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const policy = name => JSON.parse(fs.readFileSync(path.join(here, 'open-source-export.' + name + '.json')));
const deny = policy('deny');
const allow = policy('allow');
const manifestName = 'open-source-manifest.json';
const authorLogin = 'csa' + 'ru';
const rules = [
  ['anthropic', /sk-ant-[A-Za-z0-9_-]{12,}/g],
  ['openai', /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}/g],
  ['stripe', /(?:(?:sk|rk|pk)_(?:live|test)_|whsec_)[A-Za-z0-9]{12,}/g],
  ['github', /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['aws', /(?:AKIA|ASIA)[A-Z0-9]{16}/g],
  ['google', /AIza[A-Za-z0-9_-]{35}/g],
  ['slack', /(?:xox[baprs]|xapp)-[A-Za-z0-9-]{10,}/g],
  ['neon', /(?:npg_|napi_|neon_api_key_)[A-Za-z0-9_-]{10,}/g],
  ['sendgrid', /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}/g],
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g],
  ['database-password', /postgres(?:ql)?:\/\/[^/\s:@]*:[^/\s@]+@/gi],
  ['jwt', /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g],
  ['gmail', /@gmail\.com/gi],
  ['author-email', /chris@sivants\.com/gi],
  ['username', new RegExp('\\b' + authorLogin, 'gi')],
  ['user-path', /(?<![A-Za-z0-9])C:[\\/]+Users[\\/]+/gi],
  ['drive-path', /(?<![A-Za-z0-9])(?:D|(?<!\\)d):[\\/]+/g],
];
const deniedPaths = [...deny.paths, ...Object.keys(deny.dependentFiles)].map(p => p.toLowerCase());
const globs = deny.patterns.map(p => new RegExp('^' + p.split('*').map(
  part => part.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('[^/]*') + '$', 'i'));
function excluded(name) {
  const lower = name.toLowerCase();
  return lower.split('/').includes('.git') || deniedPaths.some(p => lower === p || lower.startsWith(p + '/')) ||
    globs.some(pattern => pattern.test(name));
}
const exceptions = new Set();
for (const { file, rule, hashes, reason } of allow) {
  if (!file || /[\\*?[\]]/.test(file) || file.endsWith('/') || path.isAbsolute(file) ||
      file.split('/').some(part => ['', '.', '..'].includes(part)) || !rules.some(([id]) => id === rule) ||
      !Array.isArray(hashes) || !hashes.length || !hashes.every(hash => /^[a-f0-9]{64}$/.test(hash)) || !reason?.trim()) {
    throw new Error('Invalid per-file export exception');
  }
  for (const hash of hashes) exceptions.add([file, rule, hash].join('\0'));
}
function git(args, options = {}) {
  return execFileSync('git', args, { cwd: repo, maxBuffer: 64 * 1024 * 1024, ...options });
}
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return !rel || !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel));
}
function safeDestination(dest, check) {
  let existing = dest;
  while (!fs.existsSync(existing)) {
    if (path.dirname(existing) === existing) throw new Error('Destination volume is unavailable');
    existing = path.dirname(existing);
  }
  const physical = path.resolve(fs.realpathSync.native(existing), path.relative(existing, dest));
  for (let dir = physical; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) throw new Error('Destination is inside a Git worktree');
    if (path.dirname(dir) === dir) break;
  }
  // A history-free copy can check another copy without a Git index of its own.
  const roots = check && !fs.existsSync(path.join(repo, '.git')) ? [] :
    git(['worktree', 'list', '--porcelain', '-z']).toString().split('\0')
      .filter(row => row.startsWith('worktree ')).map(row => row.slice(9));
  roots.push(path.win32.join('D:', '/Orbit'));
  if (roots.some(root => [root, ...(fs.existsSync(root) ? [fs.realpathSync.native(root)] : [])]
    .some(p => inside(p, dest) || inside(p, physical)))) throw new Error('Destination is inside a worktree');
  const probe = spawnSync('git', ['-C', fs.realpathSync.native(existing), 'rev-parse', '--git-dir'], { stdio: 'ignore' });
  if (probe.status === 0) throw new Error('Destination is inside a Git repository');
  return physical;
}
// A credential exception is limited to the exact set of approved values.
// For a path prefix, bind the complete source line. For PEM markers bind the
// whole file, since the private material can start on a subsequent line.
function reviewedHashes(text, id, matches) {
  const fingerprint = value => createHash('sha256').update(value, 'latin1').digest('hex');
  if (id === 'private-key') return [fingerprint(text.replaceAll('\r\n', '\n'))];
  const values = matches.map(match => {
    if (id !== 'drive-path' && id !== 'user-path') return match[0];
    const start = text.lastIndexOf('\n', match.index - 1) + 1;
    const end = text.indexOf('\n', match.index);
    return text.slice(start, end === -1 ? text.length : end).replace(/\r$/, '');
  });
  return [...new Set(values)].map(fingerprint).sort();
}
function scan(dir) {
  const files = [];
  let failures = 0;
  function issue(name, rule) {
    console.error(rule + ' in ' + JSON.stringify(name));
    failures++;
  }
  function inspect(text, file, binary = false) {
    for (const [id, pattern] of rules) {
      const matches = [];
      for (const match of text.matchAll(pattern)) {
        // High-entropy compressed assets often contain the three bytes of a
        // drive prefix by chance. Require a printable component in binary data.
        if (binary && id === 'drive-path') {
          const tail = text.slice(match.index + match[0].length);
          const beginsText = match.index === 0 || /[\0\s"'=(]/.test(text[match.index - 1]);
          if (!/^[\w .-]{4}/.test(tail) &&
              !(beginsText && /^[\w .-]{0,3}(?:[\0\r\n"'\\/]|$)/.test(tail))) continue;
        }
        matches.push(match);
      }
      if (!matches.length) continue;
      if (binary || reviewedHashes(text, id, matches).some(hash => !exceptions.has([file, id, hash].join('\0')))) {
        issue(file, id);
      }
    }
  }
  function walk(parent) {
    for (const entry of fs.readdirSync(path.join(dir, parent), { withFileTypes: true })) {
      const name = path.posix.join(parent, entry.name);
      inspect(name, name);
      if (excluded(name)) { issue(name, 'excluded path'); continue; }
      if (entry.isDirectory()) { walk(name); continue; }
      if (!entry.isFile()) { issue(name, 'non-regular entry'); continue; }
      const data = fs.readFileSync(path.join(dir, name));
      const binary = data.includes(0);
      inspect(data.toString('latin1'), name, binary);
      if (binary) {
        inspect(data.toString('utf16le'), name, true);
        inspect(data.subarray(1).toString('utf16le'), name, true);
        // A big-endian ASCII path or credential has the same alternating
        // bytes shifted by one. Include both possible final half-characters.
        const padded = Buffer.concat([data, Buffer.alloc(1)]);
        inspect(padded.toString('utf16le'), name, true);
        inspect(padded.subarray(1).toString('utf16le'), name, true);
      }
      if (name !== manifestName) files.push({ path: name, bytes: data.length });
    }
  }
  walk('');
  if (failures) throw new Error(failures + ' export gate findings');
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return { fileCount: files.length, totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    largest20: [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 20), files };
}
function main() {
  const args = process.argv.slice(2);
  const check = args[0] === '--check';
  if (check) args.shift();
  let ref;
  if (!check && args[0] === '--ref') { args.shift(); ref = args.shift(); if (!ref) throw new Error('Missing Git ref'); }
  if (args.length > 1 || args[0]?.startsWith('--') || (check && !args.length)) throw new Error('Invalid export arguments');
  if (!args.length && process.platform !== 'win32') throw new Error('Supply a staging directory on this platform');
  const dest = safeDestination(path.resolve(args[0] ?? path.win32.join('D:', '/orbit-public-staging')), check);
  if (!check) {
    fs.mkdirSync(dest, { recursive: true });
    if (fs.readdirSync(dest).length) throw new Error('Export requires an empty staging directory');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-export-index-'));
    try {
      const env = { ...process.env };
      if (ref) {
        env.GIT_INDEX_FILE = path.join(temp, 'index');
        const tree = git(['rev-parse', '--verify', '--end-of-options', ref + '^{tree}']).toString().trim();
        git(['read-tree', tree], { env });
      }
      const entries = git(['ls-files', '--stage', '-z'], { env }).toString().split('\0').filter(Boolean);
      const names = [];
      for (const entry of entries) {
        const tab = entry.indexOf('\t');
        const name = entry.slice(tab + 1);
        if (excluded(name)) continue;
        if (!/^100(?:644|755) [a-f0-9]+ 0$/.test(entry.slice(0, tab)) || name === manifestName)
          throw new Error('Unsupported index entry ' + name);
        names.push(name);
      }
      git(['checkout-index', '--ignore-skip-worktree-bits', '--prefix=' + dest.replaceAll('\\', '/') + '/', '-z', '--stdin'],
        { env, input: names.join('\0') + '\0' });
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
  const manifest = scan(dest);
  const { files, ...summary } = manifest;
  if (!check) fs.writeFileSync(path.join(dest, manifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
}
try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
