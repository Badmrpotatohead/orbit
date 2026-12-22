export const ORBIT_MCP_PREFERENCES = Object.freeze([
  'enabled',
  'disabled',
  'inherit',
]);

export const ORBIT_MCP_EFFECTIVE_MODES = Object.freeze([
  'full',
  'disabled',
  'inherit',
  'self-referential-read-only',
  'unavailable',
  'conflict',
]);

export class InvalidOrbitMcpPreferenceError extends TypeError {
  constructor(value) {
    super(`Invalid Orbit MCP preference: ${JSON.stringify(value)}`);
    this.name = 'InvalidOrbitMcpPreferenceError';
    this.code = 'INVALID_ORBIT_MCP_PREFERENCE';
    this.value = value;
  }
}

/**
 * Resolve a project's stored intent without mutating config. Missing/null is
 * deliberately an enabled-at-read-time default so existing projects do not
 * receive noisy config migrations.
 */
export function resolveProjectOrbitMcpPreference(project) {
  const settings = project?.settings && typeof project.settings === 'object'
    ? project.settings
    : null;
  const hasSettingsValue = !!settings
    && Object.prototype.hasOwnProperty.call(settings, 'orbitMcp');
  const raw = hasSettingsValue ? settings.orbitMcp : project?.orbitMcp;

  if (raw === undefined || raw === null) return 'enabled';
  if (ORBIT_MCP_PREFERENCES.includes(raw)) return raw;
  throw new InvalidOrbitMcpPreferenceError(raw);
}
