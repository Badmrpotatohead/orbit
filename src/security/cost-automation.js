import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parse as parseJavaScript } from 'acorn';

import { parseWorkflowYaml } from './config-checks.js';
import { runBoundedCommand } from './scanners.js';

export const COST_SCANNER = 'cost';
export const COST_DEFAULTS = Object.freeze({ scheduleImportant: 24, scheduleUrgent: 144, matrixFanout: 20, databasePollMs: 5 * 60 * 1000 });
export const AUTOMATIC_WORKFLOW_TRIGGERS = Object.freeze(['push', 'pull_request', 'pull_request_target', 'schedule', 'workflow_run', 'merge_group', 'repository_dispatch']);

const WORKFLOW_PATH = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const CODE_PATH = /\.(?:[cm]?js|jsx|tsx?)$/i;
const UNSUPPORTED_CRON = /[LW#?]|@reboot|\$\{\{/i;
const MAX_FILES = 2_000;
const MAX_BYTES = 8 * 1024 * 1024;
const DB_PACKAGES = /^(?:pg|postgres|@neondatabase\/serverless|@prisma\/client|drizzle-orm(?:\/.*)?|@supabase\/supabase-js)$/;

function normalizedPath(value) { return String(value || '').replaceAll('\\', '/').replace(/^\.\//, ''); }
function fingerprint(ruleId, pathname, container) { return createHash('sha256').update(['cost', ruleId, pathname, container].join('\0')).digest('hex').slice(0, 32); }
function lineFor(text, index) { return String(text).slice(0, Math.max(0, index)).split(/\r?\n/).length; }
function coverage(pathname, status, reason, metadata = null) {
  return { id: `cost:${pathname}`, scanner: COST_SCANNER, path: pathname, status, ...(reason ? { reason } : {}), ...(metadata ? { metadata } : {}) };
}
function finding({ ruleId, path: pathname, container, title, impact, severity = 'important', line = 1, evidence, value, valueLabel, details = null }) {
  const id = fingerprint(ruleId, pathname, container);
  return { domain: 'cost', type: 'config', scanner: COST_SCANNER, ruleId, fingerprint: id, path: pathname, container, title, impact, severity,
    occurrences: [{ path: pathname, line, evidence: evidence || title }], details: { value, valueLabel, ...(details || {}) },
    remediation: { summary: 'Review the automation trigger and reduce or deliberately accept its cost.', steps: ['Confirm the intended trigger or interval.', 'Reduce automatic frequency or fan-out when it is not required.'] } };
}

function expandCronField(source, minimum, maximum, { sunday = false } = {}) {
  const raw = String(source || '').trim();
  if (!raw || UNSUPPORTED_CRON.test(raw) || /[^0-9*,\/-]/.test(raw)) return null;
  const values = new Set();
  for (const part of raw.split(',')) {
    if (!part) return null;
    const [base, stepRaw, extra] = part.split('/');
    if (extra !== undefined) return null;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) return null;
    let start; let end;
    if (base === '*') { start = minimum; end = maximum; }
    else if (/^\d+$/.test(base)) { start = Number(base); end = stepRaw === undefined ? start : maximum; }
    else {
      const match = /^(\d+)-(\d+)$/.exec(base);
      if (!match) return null;
      start = Number(match[1]); end = Number(match[2]);
    }
    if (start < minimum || end > maximum || start > end) return null;
    for (let value = start; value <= end; value += step) values.add(sunday && value === 7 ? 0 : value);
  }
  return values;
}

export function maximumExecutionsPerRollingDay(expression) {
  const source = String(expression || '').trim();
  if (!source || UNSUPPORTED_CRON.test(source) || source.startsWith('@')) return { gap: 'unsupported cron syntax' };
  const fields = source.split(/\s+/);
  if (fields.length !== 5) return { gap: 'cron must have exactly five fields' };
  const minute = expandCronField(fields[0], 0, 59);
  const hour = expandCronField(fields[1], 0, 23);
  const day = expandCronField(fields[2], 1, 31);
  const month = expandCronField(fields[3], 1, 12);
  const weekday = expandCronField(fields[4], 0, 7, { sunday: true });
  if (![minute, hour, day, month, weekday].every(Boolean)) return { gap: 'unsupported cron field syntax' };
  const dayRestricted = fields[2] !== '*';
  const weekdayRestricted = fields[4] !== '*';
  const start = Date.UTC(2024, 0, 1);
  const horizonMinutes = 31 * 24 * 60;
  const events = [];
  for (let offset = 0; offset < horizonMinutes; offset += 1) {
    const date = new Date(start + offset * 60_000);
    const calendarMatch = dayRestricted && weekdayRestricted
      ? day.has(date.getUTCDate()) || weekday.has(date.getUTCDay())
      : day.has(date.getUTCDate()) && weekday.has(date.getUTCDay());
    // A 31-day representative horizon covers every day-of-month/weekday
    // alignment. A valid month field gates when the schedule is active, but it
    // does not reduce the maximum frequency during an active month.
    if (minute.has(date.getUTCMinutes()) && hour.has(date.getUTCHours()) && calendarMatch) events.push(offset);
  }
  let left = 0; let maximum = 0;
  for (let right = 0; right < events.length; right += 1) {
    while (events[left] <= events[right] - 1440) left += 1;
    maximum = Math.max(maximum, right - left + 1);
  }
  let minimumIntervalMinutes = Infinity;
  for (let index = 1; index < events.length; index += 1) minimumIntervalMinutes = Math.min(minimumIntervalMinutes, events[index] - events[index - 1]);
  return { maximum, minimumIntervalMinutes, expression: source };
}

function cadenceLabel(expression, count) {
  const everyMinutes = /^\*\/(\d+) \* \* \* \*$/.exec(expression);
  if (everyMinutes) return `every ${Number(everyMinutes[1])} minute${Number(everyMinutes[1]) === 1 ? '' : 's'}`;
  const everyHours = /^0 \*\/(\d+) \* \* \*$/.exec(expression);
  if (everyHours) return `every ${Number(everyHours[1])} hour${Number(everyHours[1]) === 1 ? '' : 's'}`;
  return `${count} executions in a rolling 24-hour window`;
}

function triggerNames(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string');
  if (value && typeof value === 'object') return Object.keys(value);
  return [];
}

function hasExpression(value) {
  if (typeof value === 'string') return /\$\{\{/.test(value);
  if (Array.isArray(value)) return value.some(hasExpression);
  return value && typeof value === 'object' ? Object.values(value).some(hasExpression) : false;
}

function matrixCount(matrix) {
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix) || hasExpression(matrix)) return { gap: 'the matrix is expression-generated or not a static mapping' };
  const dimensions = Object.entries(matrix).filter(([key]) => !['include', 'exclude'].includes(key));
  if (!dimensions.length || dimensions.some(([, values]) => !Array.isArray(values) || !values.length || values.some(value => value && typeof value === 'object'))) return { gap: 'the matrix dimensions are not static non-empty lists' };
  let combinations = [{}];
  for (const [key, values] of dimensions) combinations = combinations.flatMap(combo => values.map(value => ({ ...combo, [key]: value })));
  const excludes = matrix.exclude == null ? [] : matrix.exclude;
  if (!Array.isArray(excludes) || excludes.some(item => !item || typeof item !== 'object' || Array.isArray(item) || hasExpression(item))) return { gap: 'matrix exclude is not statically resolvable' };
  combinations = combinations.filter(combo => !excludes.some(exclusion => Object.entries(exclusion).every(([key, value]) => combo[key] === value)));
  const includes = matrix.include == null ? [] : matrix.include;
  if (!Array.isArray(includes) || includes.some(item => !item || typeof item !== 'object' || Array.isArray(item) || hasExpression(item))) return { gap: 'matrix include is not statically resolvable' };
  const originalKeys = new Set(dimensions.map(([key]) => key));
  for (const addition of includes) {
    let applied = false;
    combinations = combinations.map(combo => {
      const compatible = Object.entries(addition).every(([key, value]) => !originalKeys.has(key) || combo[key] === value);
      if (!compatible) return combo;
      applied = true; return { ...combo, ...addition };
    });
    if (!applied) combinations.push({ ...addition });
  }
  return { count: combinations.length };
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    if (Array.isArray(value)) value.forEach(item => walk(item, visit));
    else if (value && typeof value.type === 'string') walk(value, visit);
  }
}
function staticNumber(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number' && Number.isFinite(node.value)) return node.value;
  if (node.type === 'UnaryExpression' && ['+', '-'].includes(node.operator)) { const value = staticNumber(node.argument); return value == null ? null : node.operator === '-' ? -value : value; }
  if (node.type === 'BinaryExpression' && ['+', '-', '*', '/', '**'].includes(node.operator)) {
    const left = staticNumber(node.left); const right = staticNumber(node.right);
    if (left == null || right == null || (node.operator === '/' && right === 0)) return null;
    return { '+': left + right, '-': left - right, '*': left * right, '/': left / right, '**': left ** right }[node.operator];
  }
  return null;
}
function literalString(node) { return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null; }
function calleeProperty(node) { return node?.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier' ? node.property.name : node?.type === 'Identifier' ? node.name : null; }

function databasePolling(pathname, text, threshold) {
  let tree;
  try { tree = parseJavaScript(String(text), { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true }); }
  catch { try { tree = parseJavaScript(String(text), { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true }); } catch { return { findings: [], observations: [], gaps: ['JavaScript syntax could not be statically parsed'] }; } }
  const dbNames = new Set(); const cronNames = new Set(); const functions = new Map();
  walk(tree, node => {
    if (node.type === 'ImportDeclaration' && DB_PACKAGES.test(String(node.source.value))) for (const specifier of node.specifiers) dbNames.add(specifier.local.name);
    if (node.type === 'ImportDeclaration' && node.source.value === 'node-cron') for (const specifier of node.specifiers) cronNames.add(specifier.local.name);
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
      const call = node.init?.type === 'CallExpression' ? node.init : node.init?.type === 'NewExpression' ? node.init : null;
      const source = literalString(call?.arguments?.[0]);
      if (call && (dbNames.has(calleeProperty(call.callee)) || ['PrismaClient', 'drizzle', 'createClient', 'neon', 'Pool', 'Client'].includes(calleeProperty(call.callee)) || (source && DB_PACKAGES.test(source)))) dbNames.add(node.id.name);
      if (node.init?.type === 'CallExpression' && node.init.callee?.name === 'require') {
        const pkg = literalString(node.init.arguments[0]); if (pkg && DB_PACKAGES.test(pkg)) dbNames.add(node.id.name); if (pkg === 'node-cron') cronNames.add(node.id.name);
      }
      if (['ArrowFunctionExpression', 'FunctionExpression'].includes(node.init?.type)) functions.set(node.id.name, node.init);
    }
    if (node.type === 'FunctionDeclaration' && node.id?.name) functions.set(node.id.name, node);
  });
  const directlyUsesDb = callback => {
    let proven = false;
    walk(callback?.body || callback, node => {
      if (node.type !== 'CallExpression') return;
      let object = node.callee?.type === 'MemberExpression' ? node.callee.object : null;
      while (object?.type === 'MemberExpression') object = object.object;
      if (object?.type === 'Identifier' && dbNames.has(object.name)) proven = true;
      if (node.callee?.type === 'Identifier' && dbNames.has(node.callee.name)) proven = true;
    });
    return proven;
  };
  const callbackNode = node => ['ArrowFunctionExpression', 'FunctionExpression'].includes(node?.type) ? node : node?.type === 'Identifier' ? functions.get(node.name) : null;
  const findings = []; const observations = []; const gaps = [];
  walk(tree, node => {
    if (node.type !== 'CallExpression') return;
    const method = calleeProperty(node.callee);
    const isInterval = method === 'setInterval';
    const isCron = method === 'schedule' && (node.callee?.object?.type === 'Identifier' ? cronNames.has(node.callee.object.name) : false);
    const candidateCallback = callbackNode(node.arguments[isCron ? 1 : 0]);
    const isTimerLoop = method === 'setTimeout' && candidateCallback && candidateCallback.start <= node.start && candidateCallback.end >= node.end;
    if (!isInterval && !isCron && !isTimerLoop) return;
    const callback = candidateCallback;
    if (!callback) { gaps.push(`timer callback at line ${node.loc.start.line} is not proven in this module`); return; }
    if (!directlyUsesDb(callback)) {
      let uncertainCall = false;
      walk(callback.body, child => { if (child.type === 'CallExpression' && child !== node) uncertainCall = true; });
      if (uncertainCall) gaps.push(`timer callback at line ${node.loc.start.line} has an uncertain database call graph`);
      return;
    }
    let intervalMs; let valueLabel;
    if (isInterval || isTimerLoop) {
      intervalMs = staticNumber(node.arguments[1]);
      if (!Number.isFinite(intervalMs)) { gaps.push(`database polling interval at line ${node.loc.start.line} is dynamic`); return; }
      valueLabel = `every ${Math.round(intervalMs / 60_000 * 100) / 100} minutes`;
    } else {
      const expression = literalString(node.arguments[0]);
      if (!expression) { gaps.push(`database polling cron at line ${node.loc.start.line} is dynamic`); return; }
      const frequency = maximumExecutionsPerRollingDay(expression);
      if (frequency.gap) { gaps.push(`database polling cron at line ${node.loc.start.line} uses ${frequency.gap}`); return; }
      intervalMs = Number.isFinite(frequency.minimumIntervalMinutes) ? frequency.minimumIntervalMinutes * 60_000 : Infinity;
      valueLabel = cadenceLabel(expression, frequency.maximum);
    }
    const container = `database-polling::${node.loc.start.line}`;
    const observation = { key: fingerprint('cost.database.polling', pathname, container), ruleId: 'cost.database.polling', path: pathname, container, value: intervalMs, valueLabel, direction: 'lower' };
    observations.push(observation);
    if (intervalMs >= threshold) return;
    findings.push(finding({ ...observation, title: `Database checked ${valueLabel}`, impact: 'Orbit found a repeating task that likely keeps a serverless database compute awake.', line: node.loc.start.line, evidence: `statically resolved database polling ${valueLabel}`, details: { intervalMs } }));
  });
  return { findings, observations, gaps };
}

export function analyzeCostFiles(files = [], { policy = 'automatic', thresholds = {} } = {}) {
  const limits = { ...COST_DEFAULTS, ...(thresholds || {}) };
  const findings = []; const observations = []; const records = [];
  for (const input of files) {
    const pathname = normalizedPath(input.path); const text = String(input.text ?? '');
    if (WORKFLOW_PATH.test(pathname)) {
      const parsed = parseWorkflowYaml(text);
      if (!parsed.document) { records.push(coverage(pathname, 'gap', `the workflow could not be read: ${parsed.gap}.`)); continue; }
      const document = parsed.document;
      const automatic = triggerNames(document.on).filter(name => AUTOMATIC_WORKFLOW_TRIGGERS.includes(name)).sort();
      const policyContainer = `workflow::${pathname}::automatic-policy`;
      const policyObservation = { key: fingerprint('cost.workflow.policy', pathname, policyContainer), ruleId: 'cost.workflow.policy', path: pathname, container: policyContainer, value: automatic, valueLabel: automatic.join(', ') || 'manual only', direction: 'set-growth' };
      observations.push(policyObservation);
      if (policy === 'manual-only' && automatic.length) findings.push(finding({ ...policyObservation, title: `Runs automatically on ${automatic.join(', ')}`, impact: 'This project is set to manual-only workflows.', evidence: `automatic triggers: ${automatic.join(', ')}`, details: { triggers: automatic, policy } }));
      const schedules = document.on && typeof document.on === 'object' && !Array.isArray(document.on) ? document.on.schedule : null;
      if (schedules != null && !Array.isArray(schedules)) records.push(coverage(pathname, 'gap', 'workflow schedule is not a static list'));
      for (const [index, entry] of (Array.isArray(schedules) ? schedules : []).entries()) {
        const expression = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? entry.cron : null;
        if (typeof expression !== 'string') { records.push(coverage(pathname, 'gap', `workflow schedule ${index + 1} is dynamic or missing cron`)); continue; }
        const result = maximumExecutionsPerRollingDay(expression);
        if (result.gap) { records.push(coverage(pathname, 'gap', `workflow schedule ${index + 1} uses ${result.gap}`)); continue; }
        const container = `workflow::${pathname}::schedule::${index}`; const label = cadenceLabel(expression, result.maximum);
        const observation = { key: fingerprint('cost.schedule.frequency', pathname, container), ruleId: 'cost.schedule.frequency', path: pathname, container, value: result.maximum, valueLabel: label, direction: 'higher', expression };
        observations.push(observation);
        if (result.maximum > limits.scheduleImportant) findings.push(finding({ ...observation, title: `Schedule can run ${result.maximum} times in a rolling 24-hour window`, impact: `The repository schedule is ${label}.`, severity: result.maximum > limits.scheduleUrgent ? 'urgent' : 'important', evidence: `cron: ${expression}`, details: { expression, maximumExecutionsPer24Hours: result.maximum } }));
      }
      const jobs = document.jobs && typeof document.jobs === 'object' && !Array.isArray(document.jobs) ? document.jobs : {};
      for (const [jobId, job] of Object.entries(jobs)) {
        const matrix = job?.strategy?.matrix; if (matrix == null) continue;
        if (job.if != null || job.uses != null) { records.push(coverage(pathname, 'gap', `job ${jobId} has a conditional or reusable workflow, so matrix fan-out was not guessed`)); continue; }
        const result = matrixCount(matrix);
        if (result.gap) { records.push(coverage(pathname, 'gap', `job ${jobId}: ${result.gap}`)); continue; }
        const container = `workflow::${pathname}::job::${jobId}::matrix`;
        const observation = { key: fingerprint('cost.matrix.fanout', pathname, container), ruleId: 'cost.matrix.fanout', path: pathname, container, value: result.count, valueLabel: `${result.count} jobs per trigger`, direction: 'higher' };
        observations.push(observation);
        if (result.count >= limits.matrixFanout) findings.push(finding({ ...observation, title: `Matrix can statically fan out to at least ${result.count} jobs per trigger`, impact: 'Each automatic trigger can multiply the workflow into this many statically resolved jobs.', evidence: `job ${jobId} static matrix fan-out: ${result.count}`, details: { job: jobId, fanout: result.count } }));
      }
      if (!records.some(item => item.path === pathname && item.status === 'gap')) records.push(coverage(pathname, 'scanned', undefined, { kind: 'github-workflow' }));
      continue;
    }
    if (pathname.toLowerCase() === 'vercel.json') {
      let document;
      try { document = JSON.parse(text); } catch { records.push(coverage(pathname, 'gap', 'vercel.json is not valid JSON')); continue; }
      if (!document || typeof document !== 'object' || Array.isArray(document)) { records.push(coverage(pathname, 'gap', 'vercel.json is not a mapping')); continue; }
      const hasIgnore = typeof document.ignoreCommand === 'string' && document.ignoreCommand.trim();
      const container = 'vercel::ignore-command';
      const observation = { key: fingerprint('cost.vercel.ignore', pathname, container), ruleId: 'cost.vercel.ignore', path: pathname, container, value: hasIgnore ? 0 : 1, valueLabel: hasIgnore ? 'ignore command defined' : 'no ignore command', direction: 'higher' };
      observations.push(observation);
      if (!hasIgnore) findings.push(finding({ ...observation, title: 'Vercel deployments are not filtered by repository configuration', impact: 'Repository configuration does not define an ignore command; pushes may trigger deployments depending on the linked Vercel project settings.', evidence: 'vercel.json has no static ignoreCommand' }));
      if (document.crons != null && !Array.isArray(document.crons)) records.push(coverage(pathname, 'gap', 'Vercel crons are not a static list'));
      for (const [index, entry] of (Array.isArray(document.crons) ? document.crons : []).entries()) {
        const expression = entry && typeof entry === 'object' ? entry.schedule : null;
        if (typeof expression !== 'string') { records.push(coverage(pathname, 'gap', `Vercel cron ${index + 1} is dynamic or missing schedule`)); continue; }
        const result = maximumExecutionsPerRollingDay(expression);
        if (result.gap) { records.push(coverage(pathname, 'gap', `Vercel cron ${index + 1} uses ${result.gap}`)); continue; }
        const route = typeof entry.path === 'string' ? entry.path : `cron-${index + 1}`; const containerName = `vercel::cron::${route}`; const label = cadenceLabel(expression, result.maximum);
        const cronObservation = { key: fingerprint('cost.vercel.cron', pathname, containerName), ruleId: 'cost.vercel.cron', path: pathname, container: containerName, value: result.maximum, valueLabel: label, direction: 'higher', expression };
        observations.push(cronObservation);
        if (result.maximum > limits.scheduleImportant) findings.push(finding({ ...cronObservation, title: `Vercel cron can run ${result.maximum} times in a rolling 24-hour window`, impact: `Repository-visible Vercel configuration schedules ${route} ${label}; linked-project settings were not inspected.`, severity: result.maximum > limits.scheduleUrgent ? 'urgent' : 'important', evidence: `schedule: ${expression}`, details: { expression, route, maximumExecutionsPer24Hours: result.maximum } }));
      }
      if (!records.some(item => item.path === pathname && item.status === 'gap')) records.push(coverage(pathname, 'scanned', undefined, { kind: 'vercel-config' }));
      continue;
    }
    if (CODE_PATH.test(pathname)) {
      const result = databasePolling(pathname, text, limits.databasePollMs);
      findings.push(...result.findings); observations.push(...result.observations);
      if (result.gaps.length) records.push(coverage(pathname, 'gap', result.gaps.join('; '), { kind: 'database-polling' }));
      else records.push(coverage(pathname, 'scanned', undefined, { kind: 'database-polling' }));
    }
  }
  if (!records.length) records.push(coverage('.', 'not_applicable', 'no repository-visible automation configuration or supported JavaScript polling files were found'));
  return { findings, observations, coverage: records, status: records.some(item => item.status === 'gap') ? 'partial' : 'completed' };
}

async function command(runCommand, args, options) {
  try { return await (runCommand ? runCommand({ command: 'git', args, shell: false, ...options }) : runBoundedCommand('git', args, { shell: false, ...options })); }
  catch (error) { return { code: null, stdout: '', stderr: '', error }; }
}

export async function scanCostAutomationRepository({ root, policy = 'automatic', thresholds, signal, runCommand } = {}) {
  let resolvedRoot;
  try { resolvedRoot = await fs.realpath(root); } catch { return { findings: [], coverage: [coverage('.', 'gap', 'the project root was unavailable for cost checks')], status: 'partial' }; }
  const listed = await command(runCommand, ['ls-files', '-z', '--'], { cwd: resolvedRoot, signal, timeoutMs: 30_000, maxOutputBytes: 2 * 1024 * 1024, label: 'security:cost-files' });
  if (listed.code !== 0 || listed.error) return { findings: [], coverage: [coverage('.', 'gap', 'the Git tracked-file list was unavailable for cost checks')], status: 'partial' };
  const paths = String(listed.stdout || '').split('\0').filter(Boolean).map(normalizedPath).filter(item => WORKFLOW_PATH.test(item) || item.toLowerCase() === 'vercel.json' || CODE_PATH.test(item));
  const files = []; let bytes = 0; const records = [];
  for (const pathname of paths.slice(0, MAX_FILES)) {
    try {
      const absolute = path.resolve(resolvedRoot, ...pathname.split('/'));
      if (absolute !== resolvedRoot && !absolute.startsWith(`${resolvedRoot}${path.sep}`)) throw Object.assign(new Error('path escape'), { code: 'path_escape' });
      const stat = await fs.lstat(absolute); if (stat.isSymbolicLink()) throw Object.assign(new Error('symlink'), { code: 'symlink' });
      const real = await fs.realpath(absolute); if (real !== resolvedRoot && !real.startsWith(`${resolvedRoot}${path.sep}`)) throw Object.assign(new Error('path escape'), { code: 'path_escape' });
      if (stat.size > 512_000) { records.push(coverage(pathname, 'gap', 'file exceeds the cost scanner byte limit')); continue; }
      const text = await fs.readFile(real, 'utf8'); bytes += Buffer.byteLength(text);
      if (bytes > MAX_BYTES) { records.push(coverage(pathname, 'gap', 'cost scan byte limit reached')); break; }
      files.push({ path: pathname, text });
    } catch (error) { records.push(coverage(pathname, 'gap', `file could not be read: ${error.code || 'error'}`)); }
  }
  if (paths.length > MAX_FILES) records.push(coverage('.', 'gap', 'cost scan file limit reached'));
  const result = analyzeCostFiles(files, { policy, thresholds });
  const combined = [...result.coverage.filter(item => !(item.path === '.' && item.status === 'not_applicable')), ...records];
  if (!records.some(item => item.path === '.' && item.status === 'gap')) combined.push(coverage('.', 'scanned', undefined, { kind: 'repository-cost-scope' }));
  return { ...result, coverage: combined, status: combined.some(item => item.status === 'gap') ? 'partial' : 'completed' };
}

export function compareCostAutomationStates(beforeFiles, afterFiles, { policy = 'automatic', thresholds, commit, previousCommit } = {}) {
  const before = analyzeCostFiles(beforeFiles, { policy, thresholds }); const after = analyzeCostFiles(afterFiles, { policy, thresholds });
  const prior = new Map(before.observations.map(item => [item.key, item]));
  const beforePaths = new Set(beforeFiles.map(item => normalizedPath(item.path)));
  const uncertainBefore = new Set(before.coverage.filter(item => item.status === 'gap').map(item => normalizedPath(item.path)));
  const changed = [];
  for (const item of after.findings) {
    if (beforePaths.has(item.path) && uncertainBefore.has(item.path)) continue;
    const previous = prior.get(item.fingerprint); let worsened = !previous;
    if (previous) {
      if (item.details?.direction === 'lower' || previous.direction === 'lower') worsened = Number(item.details?.value) < Number(previous.value);
      else if (previous.direction === 'set-growth') worsened = item.details.value.some(value => !previous.value.includes(value));
      else worsened = Number(item.details?.value) > Number(previous.value);
    }
    if (!worsened) continue;
    const changeKind = !previous || (item.ruleId === 'cost.workflow.policy' && Array.isArray(previous.value) && previous.value.length === 0) ? 'introduction' : 'worsening';
    const beforeLabel = previous?.valueLabel || 'not present'; const afterLabel = item.details?.valueLabel || String(item.details?.value ?? 'present');
    changed.push({ ...item,
      title: previous && ['cost.schedule.frequency', 'cost.vercel.cron'].includes(item.ruleId) ? `Schedule changed from ${beforeLabel} to ${afterLabel}` : item.title,
      details: { ...item.details, commit, previousCommit, file: item.path, beforeValue: previous?.value ?? null, beforeLabel, afterValue: item.details?.value ?? null, afterLabel, changeKind } });
  }
  const beforeGaps = before.coverage.filter(item => item.status === 'gap').map(item => ({ ...item, reason: `parent commit: ${item.reason}` }));
  return { findings: changed, coverage: [...after.coverage, ...beforeGaps], observations: after.observations, status: after.status === 'partial' || beforeGaps.length ? 'partial' : 'completed' };
}

export const costAutomationInternals = Object.freeze({ matrixCount, databasePolling, cadenceLabel, fingerprint });
