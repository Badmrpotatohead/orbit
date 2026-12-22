const POWERSHELL_SHELL_NAMES = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const POWERSHELL_SMART_SINGLE_QUOTE_RE = /[\u2018\u2019\u201A\u201B]/g;
const POWERSHELL_SMART_DOUBLE_QUOTE_RE = /[\u201C\u201D\u201E\u201F]/g;

function isPowerShellShell(shell) {
  return POWERSHELL_SHELL_NAMES.has(String(shell || '').toLowerCase());
}

export function normalizeShellLiteralInput(value, { shell } = {}) {
  const text = String(value ?? '');
  if (!isPowerShellShell(shell)) return text;
  return text
    .replace(POWERSHELL_SMART_SINGLE_QUOTE_RE, "'")
    .replace(POWERSHELL_SMART_DOUBLE_QUOTE_RE, '"');
}

export function quotePowerShellLiteral(value) {
  const normalized = normalizeShellLiteralInput(value, { shell: 'powershell' });
  return `'${normalized.replace(/'/g, "''")}'`;
}
