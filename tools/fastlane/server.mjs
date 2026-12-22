#!/usr/bin/env node
// Orbit Fastlane — a tiny local control panel over the existing build/release scripts.
// Serves a web UI on http://localhost:4899. No dependencies (Node built-ins only).
// Launch via the "Orbit Fastlane" desktop shortcut (tools/fastlane/Fastlane.cmd).
import http from 'node:http';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, exec } from '../../src/managed-child-process.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');          // orbit repo root
const DIST = join(ROOT, 'dist');
const PORT = 4899;

const pkg = () => JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

function releasesRepo() {
  const p = pkg();
  const pub = Array.isArray(p.build?.publish) ? p.build.publish[0] : p.build?.publish;
  return pub ? `${pub.owner}/${pub.repo}` : '(none)';
}

function listBuilds() {
  if (!existsSync(DIST)) return [];
  const out = [];
  for (const n of readdirSync(DIST)) {
    if (!/\.(exe|dmg)$/i.test(n)) continue;
    const m = n.match(/(\d+\.\d+\.\d+)/);
    const st = statSync(join(DIST, n));
    out.push({
      file: n,
      version: m ? m[1] : '?',
      platform: /\.exe$/i.test(n) ? 'win' : 'mac',
      sizeMB: Math.round(st.size / 1048576),
      mtime: st.mtimeMs,
      notes: m && existsSync(join(DIST, `RELEASE-NOTES-${m[1]}.md`)),
    });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function state() {
  const p = pkg();
  return {
    project: p.build?.productName || p.name,
    version: p.version,
    platform: process.platform === 'win32' ? 'win' : 'mac',
    releasesRepo: releasesRepo(),
    builds: listBuilds(),
  };
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(join(__dirname, 'index.html')));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    return json(res, 200, state());
  }

  // Launch the existing interactive build in its own console window.
  if (req.method === 'POST' && url.pathname === '/api/build') {
    exec(`start "Build Orbit Installer" cmd /c "${join(ROOT, 'build-installer.cmd')}"`, { cwd: ROOT });
    return json(res, 200, { ok: true, message: 'Build console launched — answer the version prompt there.' });
  }

  // Publish an exact Dispatch build's artifacts to a DRAFT release (or dry-run preview).
  if (req.method === 'POST' && url.pathname === '/api/publish') {
    const dry = url.searchParams.get('dry') === '1';
    const buildId = String(url.searchParams.get('buildId') || url.searchParams.get('build-id') || '').trim();
    if (!buildId) {
      return json(res, 400, {
        ok: false,
        dry,
        output: '[publish] Missing --build-id. Dispatch publish requires the exact build id; it no longer uses the latest verified build.\nExample: npm run publish:release -- --build-id 12345',
      });
    }
    const args = [join(ROOT, 'scripts', 'publish-release.mjs'), '--build-id', buildId, ...(dry ? ['--dry-run'] : [])];
    execFile(process.execPath, args, { cwd: ROOT, timeout: dry ? 60000 : 30 * 60000, maxBuffer: 10 * 1048576 },
      (err, stdout, stderr) => {
        json(res, 200, { ok: !err, dry, output: `${stdout || ''}${stderr || ''}`.trim() || (err ? String(err) : '') });
      });
    return;
  }

  res.writeHead(404); res.end('not found');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // Fastlane is already running — just open the browser to it and exit cleanly.
    console.log(`[fastlane] already running — opening http://localhost:${PORT}`);
    if (!process.env.FASTLANE_NO_OPEN) exec(`start "" http://localhost:${PORT}`);
    process.exit(0);
  }
  console.error('[fastlane] server error:', err);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`[fastlane] http://localhost:${PORT}`);
  if (!process.env.FASTLANE_NO_OPEN) exec(`start "" http://localhost:${PORT}`);
});
