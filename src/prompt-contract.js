// `local` (#7615) is a routing tier like the other four, but it is chosen only
// by an explicit tag. Nothing classifies a prompt into it and nothing promotes a
// prompt out of it, so it is listed here as a valid value and nowhere as a
// default.
export const PROMPT_COMPLEXITY_VALUES = Object.freeze(['low', 'medium', 'high', 'ludicrous', 'local']);
export const PROMPT_COMPLEXITY_TAG = 'complexity: low|medium|high|ludicrous|local';
export const PROMPT_DEPENDENCY_TAG = 'depends_on: #NNN';
export const PROMPT_AUDIT_TAG = 'audit: true|false';

const TITLE_LINE = /^\[[^\]\r\n]+\]\s+Prompt\s+#(?:\d+[a-z]*|NEXT)\s+[—–-]\s+\S.*$/i;
const COMPLEXITY_LINE = /^complexity:\s*(low|medium|high|ludicrous|local)\s*$/i;
const AUDIT_LINE = /^audit:\s*(true|false)\s*$/i;

function headerParts(content) {
  const lines = String(content || '').split(/\r?\n/);
  const header = lines.slice(0, 10);
  const bodyStart = header.findIndex(line => !line.trim());
  if (bodyStart >= 0) header.splice(bodyStart);
  return { lines, headerLength: header.length, title: TITLE_LINE.test(lines[0] || '') ? lines[0] : null,
    complexity: header.find(line => COMPLEXITY_LINE.test(line)),
    audit: header.find(line => AUDIT_LINE.test(line)) };
}

/** One enqueue contract, shared with the dashboard. No allocation or mutations. */
export function validatePromptHeader(content) {
  const parts = headerParts(content);
  const names = ['title', 'complexity', 'audit'];
  const missing = names.filter(name => !parts[name]);
  const misplaced = names.filter((name, index) => parts[name] && parts.lines[index] !== parts[name]);
  const exampleHeader = [parts.title || '[Project] Prompt #NEXT — Title',
    parts.complexity || 'complexity: medium', parts.audit || 'audit: false'].join('\n');
  const instructions = [
    'line 1: [Project] Prompt #NEXT — Title (replace Project and Title)',
    'line 2: complexity: medium (choose low|medium|high|ludicrous|local)',
    'line 3: audit: false (use audit: true only for an explicitly requested audit)',
  ];
  const valid = !missing.length && !misplaced.length;
  const error = valid ? null : `Invalid prompt header. Missing parts: ${missing.join(', ') || 'none'}.${misplaced.length ? ` Misplaced parts: ${misplaced.join(', ')}.` : ''}\nAdd or move these exact lines into a contiguous header:\n${instructions.join('\n')}\n\nCorrected example header:\n${exampleHeader}\n\nKeep the prompt body and resubmit. Nothing was queued and no prompt number was consumed.`;
  return { valid, missing, misplaced, exampleHeader, error };
}

/** Canonicalize generated/manual headers while retaining the body and optional tags. */
export function repairPromptHeader(content, answers = {}) {
  const parts = headerParts(content);
  const project = String(answers.project || 'Project').replace(/[\[\]\r\n]/g, ' ').trim() || 'Project';
  const title = answers.title ? `[${project}] Prompt #NEXT — ${String(answers.title).replace(/[\r\n]/g, ' ').trim()}` : parts.title;
  const complexity = answers.complexity ? `complexity: ${answers.complexity}` : parts.complexity;
  const audit = answers.audit != null ? `audit: ${answers.audit}` : parts.audit;
  const body = parts.lines.filter((line, index) => index >= parts.headerLength || !(
    TITLE_LINE.test(line) || /^complexity\s*:/i.test(line) || /^audit\s*:/i.test(line)
  ));
  return [title, complexity, audit, ...body].filter(line => line != null).join('\n');
}

// Internal producers own these choices. External submissions must validate and reject.
export function buildGeneratedPromptHeader(content, { project = 'Project', title = 'Generated task', complexity = 'medium', audit = false, promptNumber = null } = {}) {
  if (validatePromptHeader(content).valid) return content;
  const parts = headerParts(content);
  const repaired = repairPromptHeader(content, { project,
    ...(!parts.title ? { title: title || 'Generated task' } : {}),
    ...(!parts.complexity ? { complexity } : {}),
    ...(!parts.audit ? { audit } : {}),
  });
  return !parts.title && /^\d+[a-z]*$/i.test(String(promptNumber || ''))
    ? repaired.replace('Prompt #NEXT', `Prompt #${promptNumber}`) : repaired;
}

/**
 * True only when `after` is `before` plus the one `audit: false` header line
 * that buildGeneratedPromptHeader adds to a prompt that never declared an audit
 * answer. Only `audit: true` ever commissions an audit (parsePromptAuditDeclaration
 * callers all test `=== true`), so an absent line and `audit: false` dispatch
 * identically and the insertion cannot change what runs. Any other difference -
 * a title, a complexity line, a reordered or edited line, a body change, CRLF
 * normalisation - returns false.
 */
export function isOrbitAuditFalseHeaderInsertion(before, after) {
  const from = String(before ?? '');
  const to = String(after ?? '');
  if (parsePromptAuditDeclaration(from) !== null) return false;
  const missing = validatePromptHeader(from).missing;
  if (missing.length !== 1 || missing[0] !== 'audit') return false;
  const a = from.split('\n');
  const b = to.split('\n');
  return b.length === a.length + 1
    && b[2] === 'audit: false'
    && validatePromptHeader(to).valid
    && b.slice(0, 2).every((line, index) => line === a[index])
    && b.slice(3).every((line, index) => line === a[index + 2]);
}

/**
 * Return the submitter's explicit audit answer from the routing tags, or null
 * when they have not answered.  Keep this constrained to the routing header:
 * a prose mention later in the prompt must never silently commission an audit.
 */
export function parsePromptAuditDeclaration(content, { maxLines = 10 } = {}) {
  const lines = String(content || '').split(/\r?\n/).slice(0, maxLines);
  for (const line of lines) {
    const match = /^\s*audit\s*:\s*(true|false)\s*$/i.exec(line);
    if (match) return match[1].toLowerCase() === 'true';
  }
  return null;
}

export function promptMentionsAudit(content) {
  return /\baudit\b/i.test(String(content || ''));
}

export function renderPromptContract(projectName = 'Project') {
  return `## Prompt contract

Standard queued work uses:

\`\`\`text
[${projectName}] Prompt #NNN — Feature description
${PROMPT_COMPLEXITY_TAG}
${PROMPT_AUDIT_TAG}
${PROMPT_DEPENDENCY_TAG}

## Context
## Task
## Verification
## FAILURE CONDITIONS
\`\`\`

\`depends_on\` and \`model:\` are optional. A dependency value is only the prompt number with its leading \`#\`; never append annotation text. The queue-assigned prompt number is authoritative.`;
}
