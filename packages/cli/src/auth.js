import { closeSync, constants as fsConstants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureWindowsPrivateAcl } from './windows-private-acl.js';

const SERVICE = 'orbit-cli';
const CREDS_PATH = join(homedir(), '.orbit', 'credentials.json');

function assertOwnedPath(info, label) {
  // lstat reports Windows symbolic links and directory junctions alike as
  // symbolic links, so every reparse-point redirection is rejected here.
  if (info.isSymbolicLink()) throw new Error(`${label} must not be a symbolic link.`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error(`${label} is not owned by the current user.`);
}

function ensureCredentialDirectory() {
  const directory = dirname(CREDS_PATH);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  assertOwnedPath(info, 'Orbit credential directory');
  if (!info.isDirectory()) throw new Error('Orbit credential directory is not a directory.');
  // Windows ignores POSIX modes; the directory DACL is the privacy boundary and
  // is inherited by the temporary file each rewrite creates inside it.
  if (process.platform === 'win32') ensureWindowsPrivateAcl(directory, { directory: true, label: 'Orbit credential directory' });
  else chmodSync(directory, 0o700);
  return directory;
}

function assertCredentialFile() {
  let info = lstatSync(CREDS_PATH);
  assertOwnedPath(info, 'Orbit credential file');
  if (!info.isFile()) throw new Error('Orbit credential file is not a regular file.');
  if (process.platform === 'win32') {
    // Repair a broader DACL on the regular file before it is opened, or fail
    // closed without reading credential material.
    ensureWindowsPrivateAcl(CREDS_PATH, { label: 'Orbit credential file' });
    info = lstatSync(CREDS_PATH);
    assertOwnedPath(info, 'Orbit credential file');
    if (!info.isFile()) throw new Error('Orbit credential file is not a regular file.');
    return;
  }
  if ((info.mode & 0o077) !== 0) {
    // A credentials file may have been created by an older CLI with the
    // process umask disabled. Repair only an owned regular file before it is
    // opened so group/other users never receive another read opportunity.
    chmodSync(CREDS_PATH, 0o600);
    info = lstatSync(CREDS_PATH);
    assertOwnedPath(info, 'Orbit credential file');
    if ((info.mode & 0o077) !== 0) throw new Error('Orbit credential file must not be readable or writable by group or other users.');
  }
}

function normalizeServer(server) {
  return String(server || '').replace(/\/+$/, '');
}

function keychainLooksHeadless() {
  return process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

async function loadKeytar() {
  if (keychainLooksHeadless()) return null;
  try {
    return await import('keytar');
  } catch (err) {
    console.warn(`Keychain unavailable - credentials stored in ${CREDS_PATH}`);
    return null;
  }
}

function readFileCreds() {
  if (!existsSync(CREDS_PATH)) return { servers: {}, current: null };
  ensureCredentialDirectory();
  assertCredentialFile();
  let descriptor;
  let contents;
  try {
    descriptor = openSync(CREDS_PATH, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    contents = readFileSync(descriptor, 'utf8');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  try {
    return JSON.parse(contents);
  } catch {
    return { servers: {}, current: null };
  }
}

function writeFileCreds(data) {
  ensureCredentialDirectory();
  if (existsSync(CREDS_PATH)) assertCredentialFile();
  const temporaryPath = `${CREDS_PATH}.tmp-${process.pid}-${randomUUID()}`;
  let descriptor;
  try {
    descriptor = openSync(temporaryPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    writeFileSync(descriptor, JSON.stringify(data, null, 2), 'utf8');
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    if (process.platform === 'win32' && existsSync(CREDS_PATH)) rmSync(CREDS_PATH, { force: true });
    renameSync(temporaryPath, CREDS_PATH);
    if (process.platform === 'win32') ensureWindowsPrivateAcl(CREDS_PATH, { label: 'Orbit credential file' });
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
    }
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

export async function saveCredentials(server, token) {
  const serverUrl = normalizeServer(server);
  const keytar = await loadKeytar();
  if (keytar?.default?.setPassword) {
    try {
      await keytar.default.setPassword(SERVICE, serverUrl, token);
      const data = readFileCreds();
      data.servers[serverUrl] = { keychain: true };
      data.current = serverUrl;
      writeFileCreds(data);
      return;
    } catch {
      console.warn(`Keychain unavailable - credentials stored in ${CREDS_PATH}`);
    }
  }
  const data = readFileCreds();
  data.servers[serverUrl] = { token };
  data.current = serverUrl;
  writeFileCreds(data);
}

export async function getCredentials(server) {
  const data = readFileCreds();
  const serverUrl = normalizeServer(server || data.current);
  if (!serverUrl) throw new Error('No Orbit server configured. Run orbit login --token <token> --server <url>.');
  const entry = data.servers[serverUrl];
  if (!entry) throw new Error(`No credentials stored for ${serverUrl}.`);
  if (entry.keychain) {
    const keytar = await loadKeytar();
    const token = keytar?.default?.getPassword ? await keytar.default.getPassword(SERVICE, serverUrl) : null;
    if (token) return { serverUrl, token };
    throw new Error(`Keychain credentials unavailable for ${serverUrl}. Run orbit login again.`);
  }
  return { serverUrl, token: entry.token };
}

export async function clearCredentials(server) {
  const data = readFileCreds();
  const serverUrl = normalizeServer(server || data.current);
  if (!serverUrl) return null;
  const entry = data.servers[serverUrl];
  if (entry?.keychain) {
    const keytar = await loadKeytar();
    if (keytar?.default?.deletePassword) await keytar.default.deletePassword(SERVICE, serverUrl).catch(() => {});
  }
  delete data.servers[serverUrl];
  if (data.current === serverUrl) data.current = Object.keys(data.servers)[0] || null;
  writeFileCreds(data);
  return serverUrl;
}
