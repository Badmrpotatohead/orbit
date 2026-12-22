import { scanForSecrets } from './apollo/secret-scan.js';

const SECRET_NAME = /SECRET|TOKEN|KEY|PASSWORD|DATABASE_URL|DSN|PRIVATE/i;
// URLs can carry credentials in userinfo, path or query. Also cover database
// connection formats that do not use a URL, including ODBC and libpq.
const CONNECTION_STRING = /:\/\/|\$\{\{|\b(?:jdbc|odbc|postgres(?:ql)?|mysql|mariadb|sqlite|mongodb|redis|rediss|amqps?|mssql|sqlserver|oracle):|\b(?:host|hostaddr|server|port|database|dbname|data[ _-]?source|initial[ _-]?catalog|driver|uid|user(?:name| id)?|pwd|pass(?:word)?|dsn|accountkey|sharedaccesssignature|defaultendpointsprotocol)\s*=|\S+@\S+/i;

export const VERCEL_TARGETS = ['production', 'preview', 'development'];

export function validateEnvBatch(variables) {
  if (!Array.isArray(variables) || variables.length === 0) return 'Provide at least one variable.';
  const keys = new Set();
  for (const entry of variables) {
    if (typeof entry?.key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.key)) return 'Each variable needs a valid key.';
    if (typeof entry.value !== 'string') return 'Each variable needs a string value.';
    if (entry.secret !== undefined && typeof entry.secret !== 'boolean') return 'The secret flag must be a boolean.';
    if (keys.has(entry.key)) return 'Variable keys must be unique within a batch.';
    keys.add(entry.key);
  }
  return null;
}

export function planEnvChanges({ provider, entries, existing, targets, matchAnyTarget = false, batch = false }) {
  const byKey = new Map();
  for (const env of existing) {
    const name = provider === 'vercel' ? env.key : env.name;
    if (!byKey.has(name)) byKey.set(name, []);
    byKey.get(name).push(env);
  }
  return entries.map(({ key, value, secret }) => {
    const matches = byKey.get(key) || [];
    const overlapping = matches.filter(env => provider === 'railway' ||
      ((!batch || !env.gitBranch) && env.target.some(target => targets.includes(target))));
    const match = overlapping.find(env => provider === 'railway' || matchAnyTarget ||
      (env.target.length === targets.length && targets.every(target => env.target.includes(target)) &&
        (!batch || !env.customEnvironmentIds?.length)));
    const sensitive = matches.some(env => env.type === 'sensitive');
    const blocked = batch && !match && overlapping.length > 0;
    const enabled = /_ENABLED$/i.test(key) || String(value) === 'true' || String(value) === 'false';
    const action = match || blocked ? 'overwrite' : 'create';
    const risk = action === 'overwrite' || enabled || overlapping.length > 0 ? 'high' : 'low';
    const preview = { key, targets, action, risk, ...(enabled && { toggle: true }), ...(blocked && { sharedTargets: true }) };
    if (secret === false && !sensitive && !SECRET_NAME.test(key) && !CONNECTION_STRING.test(String(value))) {
      const scan = scanForSecrets(String(value));
      if (scan.scanned !== false && !scan.found) preview.value = String(value);
    }
    // Bind a preview to the affected identity and scope, even if both old and
    // new provider records would render the same CREATE/OVERWRITE label.
    const identity = JSON.stringify([action, sensitive, overlapping.map(env =>
      JSON.stringify([env.id, env.type, env.gitBranch, [...(env.target || [])].sort(), [...(env.customEnvironmentIds || [])].sort()])).sort()]);
    return { preview, match, identity, blocked };
  });
}

export function safeEnvWriteError(error) {
  const messages = {
    AUTH_FAILED: 'Provider authentication failed.',
    NOT_FOUND: 'The provider target was not found.',
    RATE_LIMITED: 'The provider rate limit was reached.',
    ENV_CHANGED: 'The environment changed after the card was raised. Request a new approval.',
  };
  const code = Object.hasOwn(messages, error?.code) ? error.code : 'API_ERROR';
  return { error: true, code, message: messages[code] || 'The provider could not complete the environment operation.' };
}
