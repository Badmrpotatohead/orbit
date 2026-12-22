function stripControlSequences(value) {
  return value
    .replace(/\x1B\][\s\S]*?(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B[PX^_][\s\S]*?\x1B\\/g, '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B[@-Z\\-_]/g, '')
    .replace(/\r/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/**
 * Escape a value for insertion into HTML text or attribute content.
 *
 * @param {unknown} value
 * @param {{ stripControls?: boolean }} [options]
 * @returns {string}
 */
export function escapeHtml(value, { stripControls = false } = {}) {
  const text = String(value ?? '');
  const safeText = stripControls ? stripControlSequences(text) : text;
  return safeText.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}
