import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { getDatabase } from './db-driver.js';
import { logsDir, queueDb } from './paths.js';

export const HOST_SENSITIVE_READ_TOOL_NAMES = new Set([
  'orbit_read_server_log',
  'orbit_query_queue_db_readonly',
]);

export const HOST_SENSITIVE_READ_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_read_server_log',
    description: 'Operator-only bounded read of this node\'s ~/.orbit/logs/server.log. Supports a plain-text grep and tail cap.',
    inputSchema: {
      type: 'object',
      properties: {
        grep: { type: 'string', description: 'Optional case-insensitive plain-text filter.' },
        tail_lines: { type: 'number', minimum: 1, maximum: 500, description: 'Lines returned after filtering (default 200, maximum 500).' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_query_queue_db_readonly',
    description: 'Operator-only parameterized SELECT against this node\'s ~/.orbit/queue.db through a read-only connection with a row cap.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'One SELECT statement. PRAGMA and write statements are rejected.' },
        params: { description: 'Optional positional array or named-parameter object.', oneOf: [{ type: 'array', items: {} }, { type: 'object' }] },
        row_limit: { type: 'number', minimum: 1, maximum: 200, description: 'Maximum rows returned (default 100, maximum 200).' },
      },
      required: ['sql'],
    },
  },
]);

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function cappedInt(value, fallback, maximum) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.min(maximum, Math.trunc(number)) : fallback;
}

function readTailBytes(path, maxBytes = 1024 * 1024) {
  const size = statSync(path).size;
  const length = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    const bytesRead = readSync(fd, buffer, 0, length, Math.max(0, size - length));
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), truncatedBytes: size > length };
  } finally {
    closeSync(fd);
  }
}

export function validateReadonlyQueueQuery(sql) {
  const text = String(sql || '').trim();
  if (!text) return { ok: false, reason: 'sql is required' };
  const withoutTrailingSemicolon = text.replace(/;\s*$/, '');
  if (withoutTrailingSemicolon.includes(';')) return { ok: false, reason: 'exactly one statement is allowed' };
  if (!/^select\b/i.test(withoutTrailingSemicolon)) return { ok: false, reason: 'only SELECT statements are allowed' };
  return { ok: true, sql: withoutTrailingSemicolon };
}

function jsonSafe(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  return value;
}

function refusal(authorization) {
  const authority = authorization?.authority || 'unauthenticated';
  return result({
    error: 'host_sensitive_read_forbidden',
    authority,
    effect: 'host-sensitive-read',
    message: `Resolved authority is ${authority}; an operator credential bound to this node's owning account is required for host-sensitive reads.`,
  }, true);
}

export async function executeHostSensitiveReadTool(name, args = {}, {
  authorization = {},
  serverLogPath = join(logsDir, 'server.log'),
  queueDbPath = queueDb,
} = {}) {
  if (!HOST_SENSITIVE_READ_TOOL_NAMES.has(name)) return undefined;
  if (authorization.authority !== 'operator') return refusal(authorization);

  if (name === 'orbit_read_server_log') {
    const lineLimit = cappedInt(args.tail_lines, 200, 500);
    const needle = String(args.grep || '').trim().toLowerCase();
    try {
      const read = readTailBytes(serverLogPath);
      const allLines = read.text.replace(/\r\n/g, '\n').split('\n');
      const matching = needle ? allLines.filter(line => line.toLowerCase().includes(needle)) : allLines;
      const lines = matching.slice(-lineLimit);
      return result({ effect: 'host-sensitive-read', path: serverLogPath, lines, truncated: read.truncatedBytes || matching.length > lines.length });
    } catch (error) {
      return result({ error: 'server_log_read_failed', message: error?.message || String(error) }, true);
    }
  }

  const validation = validateReadonlyQueueQuery(args.sql);
  if (!validation.ok) return result({ error: 'readonly_query_required', message: validation.reason }, true);
  const rowLimit = cappedInt(args.row_limit, 100, 200);
  const params = args.params ?? [];
  if (!Array.isArray(params) && (!params || typeof params !== 'object')) {
    return result({ error: 'invalid_query_params', message: 'params must be an array or object' }, true);
  }
  let db;
  try {
    db = getDatabase(queueDbPath, { readonly: true, fileMustExist: true });
    const statement = db.prepare(validation.sql);
    if (statement.reader !== true || statement.readonly === false) {
      return result({ error: 'readonly_query_required', message: 'statement is not a read-only SELECT' }, true);
    }
    const rows = [];
    let truncated = false;
    for (const row of statement.iterate(params)) {
      if (rows.length >= rowLimit) { truncated = true; break; }
      rows.push(jsonSafe(row));
    }
    return result({ effect: 'host-sensitive-read', rows, row_limit: rowLimit, truncated });
  } catch (error) {
    return result({ error: 'queue_read_failed', message: error?.message || String(error) }, true);
  } finally {
    try { db?.close(); } catch { /* read-only handle cleanup is best effort */ }
  }
}
