#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fetch } from 'undici';
import { getSecret, isVaultInitialized } from '../src/vault.js';
import {
  ORBIT_PROJECT_MCP_HEADER,
  ORBIT_SELF_MCP_PROJECT,
  ORBIT_SELF_MCP_PROJECT_HEADER,
  ORBIT_SELF_MCP_SCOPE_HEADER,
  ORBIT_SELF_MCP_SCOPE_READ_ONLY,
} from '../src/orbit-mcp-access.js';

const configDir = join(homedir(), '.gemini', 'antigravity-cli');
const logPath = process.env.ORBIT_MCP_BRIDGE_LOG || join(configDir, 'mcp-http-bridge.stderr.log');

function log(message) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    // Keep stderr/stdout clean even if logging is unavailable.
  }
}

process.stderr.write = (chunk, encoding, cb) => {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
  if (text.trim()) log(text.trim());
  if (typeof cb === 'function') cb();
  return true;
};
console.error = (...args) => log(args.map(String).join(' '));

const serverUrl = process.argv[2] || process.env.ORBIT_MCP_BRIDGE_SERVER_URL || '';
let sessionId = null;

function isCloudflareTunnelUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === 'https:' &&
      (host === 'trycloudflare.com' ||
       host.endsWith('.trycloudflare.com') ||
       host.endsWith('.orbit.sivants.com') ||
       host.endsWith('.cfargotunnel.com'))
    );
  } catch {
    return false;
  }
}

function getLatestToken() {
  const envToken = process.env.ORBIT_MCP_BEARER_TOKEN || process.env.SIVANTS_JWT || process.env.ORBIT_AUTH_TOKEN;
  if (envToken && envToken.trim()) return envToken.trim();
  if (!isVaultInitialized()) throw new Error('Orbit vault is not initialized.');
  const service = process.env.ORBIT_MCP_BRIDGE_TOKEN_SERVICE || 'sivants-jwt';
  const token = getSecret(service) || getSecret('SIVANTS_JWT');
  if (!token || !String(token).trim()) throw new Error('Orbit auth token is missing from the vault.');
  return String(token).trim();
}

function requestId(payload) {
  return payload && !Array.isArray(payload) && Object.prototype.hasOwnProperty.call(payload, 'id') ? payload.id : null;
}

function errorResponse(payload, code, message) {
  const makeOne = (item) => ({ jsonrpc: '2.0', id: requestId(item), error: { code, message } });
  return Array.isArray(payload)
    ? payload.filter((item) => requestId(item) !== null).map(makeOne)
    : makeOne(payload);
}

function writeJson(value) {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return;
  process.stdout.write(JSON.stringify(value) + '\n');
}

async function parseHttpResponse(res) {
  const newSessionId = res.headers.get('mcp-session-id');
  if (newSessionId) sessionId = newSessionId;
  if (res.status === 202 || res.status === 204) return undefined;

  const text = await res.text();
  if (!text.trim()) return undefined;

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    const data = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    const payload = data.find((item) => item && item !== '[DONE]');
    return payload ? JSON.parse(payload) : undefined;
  }

  return JSON.parse(text);
}

async function forward(payload) {
  const token = getLatestToken();
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  };
  const projectSlug = String(process.env.ORBIT_MCP_PROJECT || '').trim();
  if (projectSlug) headers[ORBIT_PROJECT_MCP_HEADER] = projectSlug;
  if (String(process.env.ORBIT_SELF_MCP_SCOPE || '').trim().toLowerCase() === ORBIT_SELF_MCP_SCOPE_READ_ONLY) {
    headers[ORBIT_SELF_MCP_SCOPE_HEADER] = ORBIT_SELF_MCP_SCOPE_READ_ONLY;
    headers[ORBIT_SELF_MCP_PROJECT_HEADER] = String(process.env.ORBIT_SELF_MCP_PROJECT || ORBIT_SELF_MCP_PROJECT);
  }
  if (sessionId) headers['mcp-session-id'] = sessionId;

  const res = await fetch(serverUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`HTTP MCP request failed with status ${res.status}.`);
  }
  return parseHttpResponse(res);
}

if (!isCloudflareTunnelUrl(serverUrl)) {
  log('Refusing to run bridge for non-Cloudflare MCP URL.');
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let payload;
  try {
    payload = JSON.parse(line);
  } catch {
    writeJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  try {
    writeJson(await forward(payload));
  } catch (err) {
    log(err?.message || String(err));
    writeJson(errorResponse(payload, -32000, err?.message || 'MCP bridge request failed.'));
  }
});
