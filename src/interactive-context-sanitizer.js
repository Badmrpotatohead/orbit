// ============================================================
// Orbit — Interactive Chat Context Sanitizer
// ============================================================
// Removes coding-agent bootstrap rules before project docs are injected into
// user-facing Apollo/mobile chat prompts.

const DEVELOPER_BOOTSTRAP_HEADING =
  /^#{2,3}\s+(?:MANDATORY FIRST ACTIONS|CRITICAL RULE\s+[—-]\s+SHIP STATUS)\b[^\r\n]*$/gim;

function removeMatchedSections(text, headingRegex) {
  let output = String(text || '');
  let changed = false;

  while (true) {
    headingRegex.lastIndex = 0;
    const match = headingRegex.exec(output);
    if (!match) break;

    const level = (match[0].match(/^#+/)?.[0] || '##').length;
    const nextHeading = new RegExp(`^#{1,${level}}\\s+\\S`, 'gm');
    nextHeading.lastIndex = match.index + match[0].length;
    const next = nextHeading.exec(output);

    const end = next ? next.index : output.length;
    output = `${output.slice(0, match.index).trimEnd()}\n\n${output.slice(end).trimStart()}`.trim();
    changed = true;
  }

  return { text: output, changed };
}

export function sanitizeInteractiveChatContext(content) {
  const source = String(content || '');
  if (!source.trim()) return '';

  const cleaned = removeMatchedSections(source, DEVELOPER_BOOTSTRAP_HEADING).text
    .split(/\r?\n/)
    .filter((line) => !/orbit_get_completions/i.test(line) || !/(?:shipped|not shipped|hasn'?t shipped)/i.test(line))
    .join('\n');
  return cleaned
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function hasDeveloperBootstrapRules(content) {
  const text = String(content || '');
  return /MANDATORY FIRST ACTIONS/i.test(text) ||
    /Before doing anything else in this session,\s*call these tools/i.test(text) ||
    /Do not respond to the user until (?:you have called )?all three/i.test(text) ||
    /orbit_get_completions[^.\n]*(?:before responding|hasn'?t shipped|shipped)/i.test(text);
}
