import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from './utils/html.js';

const DIARY_TEMPLATE_PATH = fileURLToPath(new URL('./assets/diary-run-template.html', import.meta.url));
const DIARY_INSTRUCTION_MARKER = '## ORBIT RUN DIARY';
const EXPLICIT_RUN_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function setting(project, dottedKey, nestedKey) {
  const settings = project?.settings || {};
  if (Object.prototype.hasOwnProperty.call(settings, dottedKey)) return settings[dottedKey];
  return settings.diary?.[nestedKey];
}

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function slashPath(value) {
  return String(value).split(sep).join('/');
}

function joinProjectPath(dir, file) {
  return !dir || dir === '.' ? file : `${dir}/${file}`;
}

function resolveDiaryPathOptions({ project, fallbackPath, missingPathMessage }) {
  const storedPath = setting(project, 'diary.path', 'path')
    ?? project?.diaryPath
    ?? project?.settings?.diaryPath;
  const configuredPath = storedPath ?? fallbackPath;
  // Whether the project already knows this path. When it does not, the caller-supplied
  // fallback is the only record of it, and the diary viewer — which reads config only —
  // will never find the run. registerExternalDiaryRun persists it on that basis.
  const fromConfig = storedPath != null && String(storedPath).trim() !== '';
  const rawPath = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (!rawPath) {
    throw new Error(missingPathMessage);
  }
  if (isAbsolute(rawPath)) throw new Error('diary.path must be project-relative.');

  const rawRoot = typeof project?.path === 'string' ? project.path.trim() : '';
  if (!rawRoot) throw new Error('The project path is required when diary is enabled.');
  const projectRoot = resolve(rawRoot);
  const diaryDir = resolve(projectRoot, rawPath);
  if (!inside(projectRoot, diaryDir)) throw new Error('diary.path must stay inside the project root.');

  const diaryPath = slashPath(relative(projectRoot, diaryDir)) || '.';
  return { enabled: true, projectRoot, diaryDir, diaryPath, fromConfig };
}

export function resolveDiaryQueueOptions({ project, diary } = {}) {
  const defaultEnabled = setting(project, 'diary.defaultEnabled', 'defaultEnabled') === true;
  const enabled = diary === true || (diary !== false && defaultEnabled);
  if (!enabled) return { enabled: false };
  return resolveDiaryPathOptions({
    project,
    missingPathMessage: 'diary.path is required when diary is enabled unless the project has an existing diaryPath setting.',
  });
}

export function resolveExternalDiaryOptions({ project, diaryPath } = {}) {
  return resolveDiaryPathOptions({
    project,
    fallbackPath: diaryPath,
    missingPathMessage: 'No diary.path or diaryPath is configured; provide --diary-path (CLI) or diary_path (MCP).',
  });
}

/**
 * Recover the queue-time registered directory from the immutable instruction
 * already attached to a row. This prevents a later project-config edit from
 * redirecting an in-flight run away from the files registration seeded.
 */
export function resolveDiaryInstructionOptions({ project, content } = {}) {
  const match = String(content ?? '').match(/Diary file:\s+(.+?)\.\s+APPEND-ONLY:/s);
  if (!match) return null;
  const registeredFile = match[1].trim();
  if (!registeredFile || isAbsolute(registeredFile)) return null;
  const rawRoot = typeof project?.path === 'string' ? project.path.trim() : '';
  if (!rawRoot) return null;
  const projectRoot = resolve(rawRoot);
  const diaryDir = resolve(projectRoot, dirname(registeredFile));
  if (!inside(projectRoot, diaryDir)) return null;
  return {
    enabled: true,
    projectRoot,
    diaryDir,
    diaryPath: slashPath(relative(projectRoot, diaryDir)) || '.',
    fromConfig: true,
  };
}

export function validateExplicitDiaryRunId(runId) {
  if (
    typeof runId !== 'string'
    || !EXPLICIT_RUN_ID_PATTERN.test(runId)
    || runId.includes('..')
  ) {
    throw new Error('runId must use only letters, numbers, ".", "_", or "-", start and end with a letter or number, and contain no whitespace, quotes, path separators, or "..".');
  }
  return runId;
}

export function diaryRunDetails(diaryOptions, assignedNumber, explicitRunId) {
  if (!diaryOptions?.enabled) return null;
  const runId = explicitRunId == null
    ? `wgp-${String(assignedNumber)}-001`
    : validateExplicitDiaryRunId(explicitRunId);
  const promptNumber = assignedNumber == null ? runId : String(assignedNumber);
  return {
    runId,
    promptNumber,
    diaryFile: joinProjectPath(diaryOptions.diaryPath, `${runId}.html`),
    // Feedback used to be one shared feedback.md per directory. That made a
    // concurrent run's directives appear in every diary. New registrations
    // get a run-owned file; the route keeps the old filename as a fallback for
    // metadata created before this contract.
    feedbackFile: joinProjectPath(diaryOptions.diaryPath, `${runId}.feedback.md`),
  };
}

export function buildDiaryInstructionBlock(diaryOptions, assignedNumber, explicitRunId) {
  const details = diaryRunDetails(diaryOptions, assignedNumber, explicitRunId);
  if (!details) return '';
  return `${DIARY_INSTRUCTION_MARKER}\nThis run is diary-registered as ${details.runId}. Diary file: ${details.diaryFile}. APPEND-ONLY: add one <section class="entry"> immediately before </body> at each phase/iteration — timestamp (ET + UTC), verdict-pass/verdict-fail span, cumulative spend line, and progress IMAGES. Never edit or delete prior entries. Put images beside the diary file and reference them RELATIVE to the diary file so the served image prefix resolves them. Read ${details.feedbackFile} at every iteration boundary; honor [directive]/! and AUTHORIZE lines verbatim. The dispatch contract will name the authoritative host path before work starts.`;
}

function samePath(left, right) {
  const normalize = value => {
    const path = resolve(value);
    return process.platform === 'win32' ? path.toLowerCase() : path;
  };
  return normalize(left) === normalize(right);
}

function fileBytesDiffer(left, right) {
  try {
    return readFileSync(left).compare(readFileSync(right)) !== 0;
  } catch {
    return false;
  }
}

/**
 * Produce the location block only after a runner has selected its execution
 * workspace. Registration and the viewer always use diaryOptions.projectRoot;
 * a worktree is deliberately not another diary authority.
 */
export function buildDiaryExecutionInstructionBlock({ diaryOptions, assignedNumber, runId, executionRoot } = {}) {
  const details = diaryRunDetails(diaryOptions, assignedNumber, runId);
  if (!details) return '';
  const canonicalDiaryFile = resolve(diaryOptions.diaryDir, `${details.runId}.html`);
  const canonicalFeedbackFile = resolve(diaryOptions.diaryDir, basename(details.feedbackFile));
  const workspaceRoot = typeof executionRoot === 'string' && executionRoot.trim() ? resolve(executionRoot) : null;
  const workspaceDiaryFile = workspaceRoot ? resolve(workspaceRoot, details.diaryFile) : null;
  const divergentWorkspaceCopy = workspaceDiaryFile
    && !samePath(workspaceDiaryFile, canonicalDiaryFile)
    && existsSync(workspaceDiaryFile)
    && existsSync(canonicalDiaryFile)
    && fileBytesDiffer(workspaceDiaryFile, canonicalDiaryFile);
  const conflict = divergentWorkspaceCopy
    ? `\nCONFLICT DETECTED: a different workspace-local copy exists at ${workspaceDiaryFile}. It is not the registered diary. Do not overwrite, merge, or choose between the two histories silently; report the conflict with both paths.`
    : '';
  return `## ORBIT RUN DIARY LOCATION\nThis run has one authoritative, host-resolved diary location. Write the append-only diary ONLY to: ${canonicalDiaryFile}\nWrite images beside that file and reference them relatively. Read feedback ONLY from: ${canonicalFeedbackFile}\nThe viewer, image route, and feedback route use these same registered files. Your current working directory may be an isolated worktree; do not create or update a worktree-local copy at ${details.diaryFile}.${conflict}`;
}

/** Append the execution-time location contract without altering stored prompt text. */
export function appendDiaryExecutionInstruction({ content, diaryOptions, assignedNumber, runId, executionRoot } = {}) {
  const value = String(content ?? '');
  if (!value.includes(DIARY_INSTRUCTION_MARKER)) return value;
  const block = buildDiaryExecutionInstructionBlock({ diaryOptions, assignedNumber, runId, executionRoot });
  return block ? `${value.trimEnd()}\n\n${block}` : value;
}

export function spliceDiaryInstruction(content, diaryOptions, assignedNumber) {
  const value = String(content);
  if (!diaryOptions?.enabled || value.includes(DIARY_INSTRUCTION_MARKER)) return value;
  return `${value.trimEnd()}\n\n${buildDiaryInstructionBlock(diaryOptions, assignedNumber)}`;
}

function renderDiaryTemplate(template, details) {
  return template
    .replaceAll('{{RUN_ID}}', escapeHtml(details.runId))
    .replaceAll('{{PROMPT_NUMBER}}', escapeHtml(details.promptNumber));
}

function writeExclusive(path, content) {
  try {
    writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
}

export function registerDiaryRun({ diaryOptions, assignedNumber, runId, queueRowId, createdAt, template } = {}) {
  const details = diaryRunDetails(diaryOptions, assignedNumber, runId);
  if (!details) return null;
  const hasQueueRow = queueRowId != null;
  if (hasQueueRow && (!Number.isSafeInteger(Number(queueRowId)) || Number(queueRowId) <= 0)) {
    throw new Error('A valid queue row ID is required to register a diary run.');
  }

  mkdirSync(diaryOptions.diaryDir, { recursive: true });
  if (!statSync(diaryOptions.diaryDir).isDirectory()) throw new Error('diary.path must resolve to a directory.');
  const canonicalRoot = realpathSync(diaryOptions.projectRoot);
  const canonicalDiaryDir = realpathSync(diaryOptions.diaryDir);
  if (!inside(canonicalRoot, canonicalDiaryDir)) throw new Error('diary.path resolves outside the project root.');

  const htmlPath = resolve(canonicalDiaryDir, `${details.runId}.html`);
  const metaPath = resolve(canonicalDiaryDir, `${details.runId}.meta.json`);
  if (!inside(canonicalDiaryDir, htmlPath) || !inside(canonicalDiaryDir, metaPath)) {
    throw new Error('The assigned diary run ID is not path-safe.');
  }

  const createdAtValue = createdAt || new Date().toISOString();
  const meta = hasQueueRow
    ? {
        schemaVersion: 2,
        runId: details.runId,
        queueRowId: Number(queueRowId),
        prompt: `#${details.promptNumber}`,
        diaryFile: details.diaryFile,
        feedbackFile: details.feedbackFile,
        createdAt: createdAtValue,
      }
    : {
        schemaVersion: 2,
        runId: details.runId,
        origin: 'external',
        diaryFile: details.diaryFile,
        feedbackFile: details.feedbackFile,
        createdAt: createdAtValue,
      };
  const templateValue = template == null
    ? readFileSync(DIARY_TEMPLATE_PATH, 'utf8')
    : String(template);
  const html = renderDiaryTemplate(templateValue, details);

  const metaCreated = writeExclusive(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  const htmlCreated = writeExclusive(htmlPath, html);
  return { ...details, metaPath, htmlPath, metaCreated, htmlCreated };
}

export function registerExternalDiaryRun({ project, runId, diaryPath, createdAt, template, persistDiaryPath = null } = {}) {
  const diaryOptions = resolveExternalDiaryOptions({ project, diaryPath });
  const registration = registerDiaryRun({
    diaryOptions,
    runId,
    queueRowId: null,
    createdAt,
    template,
  });
  // The viewer resolves a project's diary from config alone. A run registered with a
  // caller-supplied path used to write every file and then discard that path, so the
  // diary existed on disk but /projects/:slug/diary reported configured:false and the
  // dashboard stripped the Diary tab entirely — the button did nothing. Persisting on
  // first use makes the run reachable. Observed on lanternwake; before this, only
  // imagestudio worked, because its path is hardcoded in PROJECT_CONFIG_DEFAULTS_BY_SLUG.
  let persisted = false;
  if (!diaryOptions.fromConfig && typeof persistDiaryPath === 'function') {
    try {
      persistDiaryPath(diaryOptions.diaryPath);
      persisted = true;
    } catch {
      // Registration already succeeded; a config write failure must not undo it or
      // surface as a registration error. The run is still readable once set manually.
      persisted = false;
    }
  }
  return {
    diaryPathPersisted: persisted,
    runId: registration.runId,
    diaryFile: registration.diaryFile,
    feedbackFile: registration.feedbackFile,
    instructionBlock: buildDiaryInstructionBlock(diaryOptions, undefined, registration.runId),
    status: registration.metaCreated || registration.htmlCreated ? 'created' : 'already-exists',
    metaCreated: registration.metaCreated,
    htmlCreated: registration.htmlCreated,
  };
}

export { DIARY_INSTRUCTION_MARKER, DIARY_TEMPLATE_PATH };
