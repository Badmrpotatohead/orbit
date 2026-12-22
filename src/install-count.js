import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

export function getOrCreateInstallId(idPath) {
  function readId() {
    const id = readFileSync(idPath, 'utf8').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error('Invalid local install ID');
    }
    return id;
  }
  try { return readId(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const id = randomUUID();
  try { writeFileSync(idPath, id, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readId();
  }
  return id;
}

export function createInstallCounter({ idPath, enabled, version, os, api, send = fetch }) {
  let ping;
  function post(route, body, token) {
    return send(api + '/orbit/installs/' + route, {
      method: 'POST', redirect: 'error', credentials: 'omit',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      signal: AbortSignal.timeout(5000), body: JSON.stringify(body),
    }).then(response => response.ok);
  }
  return {
    async start() {
      if (enabled() && !ping) ping = post('ping', { installId: getOrCreateInstallId(idPath), version, os });
      return ping;
    },
    async link(token) {
      if (token && await ping && enabled()) await post('link', { installId: getOrCreateInstallId(idPath) }, token);
    },
  };
}
