import { isAbsolute, relative, resolve } from 'node:path';

import { loadConfig, saveConfig } from './config.js';
import {
  managedServerAuthority,
  managedServerCommandState,
  normalizeManagedServerRecord,
} from './managed-server-command.js';
import { isWslNodeMode } from './runtime-mode.js';
import { emitServerEvent, getServerStatuses, removeServerFromState } from './servers.js';

function makeError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function isInsidePath(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function normalizePort(port) {
  if (port === undefined || port === null || port === '') return null;
  const numeric = Number(port);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw makeError('port must be a positive integer when provided');
  }
  return numeric;
}

function validateServerCwd(projectRoot, cwd) {
  const rawCwd = cwd || '.';
  const candidate = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(projectRoot, rawCwd);
  if (!isInsidePath(projectRoot, candidate)) {
    throw makeError(`cwd must resolve inside the project directory (${projectRoot})`);
  }
  return rawCwd;
}

function emitConfigChanged(slug, action, name, servers, emit = emitServerEvent) {
  try {
    emit({
      type: 'server-config-changed',
      project: slug,
      action,
      serverName: name,
      servers,
    });
  } catch {
    // Server config writes must not fail because notification delivery failed.
  }
}

export function registerServerConfigEntry(slug, input = {}, options = {}) {
  const {
    liveConfig,
    overwrite = false,
    load = loadConfig,
    save = saveConfig,
    emit = emitServerEvent,
  } = options;

  if (!slug) throw makeError('project is required');
  const diskConfig = load();
  const project = diskConfig.projects?.[slug];
  if (!project) throw makeError(`Project '${slug}' not found.`, 404);

  const name = String(input.name || '').trim();
  if (!name) throw makeError('name is required');
  if (!input.commandSpec && !String(input.command || input.startCommand || '').trim()) {
    throw makeError('command or commandSpec is required');
  }
  if (isWslNodeMode() && !input.commandSpec && options.writer !== 'detector') {
    const error = makeError('Legacy managed-server command writes are not accepted by a WSL authority node.', 409);
    error.code = 'command_migration_required';
    throw error;
  }

  if (!Array.isArray(project.servers)) project.servers = [];
  const servers = project.servers;
  const existing = servers.findIndex(s => s?.name === name);
  if (existing >= 0 && !overwrite) {
    throw makeError(`Server '${name}' is already registered in project '${slug}'. Pass overwrite:true to replace it.`, 409);
  }

  const projectRoot = resolve(project.path);
  const port = normalizePort(input.port);
  const cwd = validateServerCwd(projectRoot, input.cwd);
  const warnings = [];
  if (port !== null) {
    const conflict = servers.find(s => s?.name !== name && Number(s?.port) === port);
    if (conflict) {
      warnings.push(`Port ${port} is already claimed by registered server '${conflict.name}'.`);
    }
  }

  const baseEntry = {
    name,
    port,
    cwd,
  };
  if (input.command !== undefined) baseEntry.command = String(input.command);
  if (input.startCommand !== undefined) baseEntry.startCommand = String(input.startCommand);
  if (input.env !== undefined) baseEntry.env = input.env;
  if (input.commandSpec !== undefined) baseEntry.commandSpec = input.commandSpec;
  if (input.detectorProvenance !== undefined) baseEntry.detectorProvenance = input.detectorProvenance;
  if (input.disabled !== undefined) baseEntry.disabled = input.disabled === true;
  if (input.autostart !== undefined) baseEntry.autostart = input.autostart === true;

  const authority = managedServerAuthority(projectRoot);
  const entry = normalizeManagedServerRecord(baseEntry, {
    projectRoot,
    authority,
    writer: options.writer || (input.detectorProvenance ? 'detector' : 'compatibility'),
  });

  if (existing >= 0) servers[existing] = entry;
  else servers.push(entry);

  save(diskConfig);
  if (liveConfig?.projects) {
    if (!liveConfig.projects[slug]) liveConfig.projects[slug] = { ...project };
    liveConfig.projects[slug].servers = servers;
  }
  emitConfigChanged(slug, existing >= 0 ? 'updated' : 'registered', name, servers, emit);
  return { ok: true, servers, warnings, commandState: managedServerCommandState(entry, { projectRoot, authority }) };
}

export function unregisterServerConfigEntry(slug, nameInput, options = {}) {
  const {
    liveConfig,
    load = loadConfig,
    save = saveConfig,
    emit = emitServerEvent,
    getStatuses = getServerStatuses,
    removeFromState = removeServerFromState,
  } = options;

  if (!slug) throw makeError('project is required');
  const name = String(nameInput || '').trim();
  if (!name) throw makeError('name is required');

  const running = getStatuses(slug).find(s => s?.name === name && s?.status === 'running');
  if (running) {
    throw makeError(`Server '${name}' is running in project '${slug}'. Stop it before unregistering.`, 409);
  }

  const diskConfig = load();
  const project = diskConfig.projects?.[slug];
  if (!project) throw makeError(`Project '${slug}' not found.`, 404);
  const servers = Array.isArray(project.servers) ? project.servers : [];
  const filtered = servers.filter(s => s?.name !== name);
  if (filtered.length === servers.length) throw makeError(`Server '${name}' not found.`, 404);

  project.servers = filtered;
  save(diskConfig);
  if (liveConfig?.projects) {
    if (!liveConfig.projects[slug]) liveConfig.projects[slug] = { ...project };
    liveConfig.projects[slug].servers = filtered;
  }
  removeFromState(slug, name);
  emitConfigChanged(slug, 'unregistered', name, filtered, emit);
  return { ok: true, servers: filtered };
}
