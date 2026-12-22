export const BUILD_PROMPT_APPROVAL_SOURCE = 'approval-card';

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeGuidedBuildAnswers(state = {}) {
  const answers = state.answers || {};
  const normalized = {
    vibe: cleanText(answers.vibe),
    object: cleanText(answers.object),
    marks: cleanText(answers.marks),
    icon: cleanText(answers.icon),
  };
  // The first build needs only vibe + moving object. The scene is selected from
  // the curated library and the object becomes its validated moving hero tuple.
  // marks (game pieces) and icon (app icon) are produced later via Image Studio and
  // stay empty here — the first build ships plain X/O placeholders by design.
  return (normalized.vibe && normalized.object) ? normalized : null;
}

function numberFromUnknown(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function extractNextPromptNumber(completionsResult = {}) {
  const direct = numberFromUnknown(completionsResult.nextNumber ?? completionsResult.nextPromptNumber);
  if (direct) return direct;
  const entries = Array.isArray(completionsResult.entries) ? completionsResult.entries : [];
  let max = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const num = numberFromUnknown(entry.number ?? entry.promptNumber ?? entry.assignedNumber);
    if (num && num > max) max = num;
  }
  return max > 0 ? max + 1 : 1;
}

function unquoteCssContent(value) {
  const text = String(value || '').trim();
  return text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

export function describeQubicThemeForApproval({ answers = {}, theme = {}, appliedKeys = [] } = {}) {
  const applied = new Set(appliedKeys);
  const palette = ['bg', 'bg_secondary', 'text_color', 'p1_color', 'p2_color', 'cell_bg']
    .some((key) => applied.has(key))
    ? `${answers.vibe || 'custom'} palette`
    : 'default palette';
  const marks = applied.has('mark_p1') || applied.has('mark_p2')
    ? `${unquoteCssContent(theme.mark_p1)}/${unquoteCssContent(theme.mark_p2)} marks`
    : 'classic X/O marks';
  const mode = `${theme.theme_default === 'light' ? 'light' : 'dark'} mode`;
  return `${palette}, ${marks}, ${mode}`;
}

export function buildQubicOnboardingPrompt({ answers, theme, appliedKeys = [], projectPath = null } = {}) {
  const targetLine = projectPath
    ? `Target: ${projectPath}`
    : 'Target: registered Qubic project';
  const summary = describeQubicThemeForApproval({ answers, theme, appliedKeys });
  return [
    'Theme Preview',
    summary,
    targetLine,
    'Orbit will apply this theme locally. No coding agent is needed for this step.',
  ].join('\n');
}

export function buildQubicApprovalPayload({
  approvalId,
  promptContent,
  projectPath,
  projectExistedBeforeCreate,
  createProjectAttempted,
  theme,
  fontImport = null,
  themeSummary,
  appliedKeys = [],
  defaultedKeys = [],
  droppedKeys = [],
  warnings = [],
} = {}) {
  return {
    kind: 'local-theme-build',
    approvalId,
    project: 'qubic',
    displayName: 'Qubic',
    title: 'Theme Preview',
    summary: themeSummary || 'Qubic theme preview',
    secondaryLine: 'Orbit will apply this theme locally. No coding agent is needed for this step.',
    localBuild: true,
    theme,
    font_import: fontImport || null,
    prompt: {
      content: promptContent,
      preview: promptContent.slice(0, 900),
    },
    actions: {
      review: { label: 'Review Theme' },
      approve: { label: 'Approve and Build Qubic', source: BUILD_PROMPT_APPROVAL_SOURCE },
    },
    metadata: {
      projectExistedBeforeCreate,
      createProjectAttempted,
      projectPath: projectPath || null,
      appliedKeys,
      defaultedKeys,
      droppedKeys,
      warnings,
    },
  };
}
