import { existsSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parkWorktreePaths } from './parked-worktree-ref.js';
import { runGitJob } from './git-executor.js';

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const RESOLUTION_EXTENSIONS = ['.js', '.mjs', '.cjs', '.json', '.node'];

function canonicalGitEnvironment() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)
      || ['GIT_INDEX_FILE', 'ORBIT_RUN_TOKEN', 'ORBIT_RUN_STATE_DIR', 'ORBIT_RUN_LINEAGE_DIR'].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

async function defaultRunGit(args, { cwd, timeoutMs = 10_000, env = {}, input = undefined } = {}) {
  return runGitJob({
    label: 'boot-integrity-guard',
    cwd,
    args,
    scope: 'maintenance',
    priority: 5,
    resourceType: 'git',
    interactive: false,
    env: { ...canonicalGitEnvironment(), ...env },
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
}

function gitStatus(result) {
  return Number.isInteger(result?.status) ? result.status : (Number.isInteger(result?.exitCode) ? result.exitCode : -1);
}

function gitText(result, key) {
  const value = result?.[key];
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value || '');
}

async function git(runGit, cwd, args, options = {}) {
  const timeoutMs = Number(options.timeoutMs || options.timeout || 10_000);
  try {
    const result = await runGit(args, { cwd, timeoutMs, timeout: timeoutMs, ...options });
    if (options.retainFullOutput && result?.stdoutTruncated) {
      return { ...result, status: -1, stderr: result.stderr || 'git data read was truncated' };
    }
    return result;
  } catch (error) {
    return { status: -1, stdout: '', stderr: error?.message || String(error) };
  }
}

function decodeStringLiteral(raw) {
  try {
    return JSON.parse(`"${raw.replace(/"/g, '\\"')}"`);
  } catch {
    return raw.replace(/\\(['"\\])/g, '$1');
  }
}

function tokenizeModuleSyntax(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index = Math.min(source.length, index + 2);
      continue;
    }
    if (char === '`') {
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') index += 2;
        else if (source[index++] === '`') break;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = char;
      let raw = '';
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\' && index + 1 < source.length) {
          raw += source[index] + source[index + 1];
          index += 2;
        } else if (source[index] === quote) {
          index += 1;
          break;
        } else {
          raw += source[index++];
        }
      }
      tokens.push({ kind: 'string', value: decodeStringLiteral(raw) });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index++;
      while (index < source.length && /[\w$]/.test(source[index])) index += 1;
      tokens.push({ kind: 'word', value: source.slice(start, index) });
      continue;
    }
    tokens.push({ kind: 'punctuation', value: char });
    index += 1;
  }
  return tokens;
}

function isRelativeSpecifier(value) {
  return value === '.' || value === '..' || value.startsWith('./') || value.startsWith('../');
}

export function extractRelativeLocalSpecifiers(source) {
  const tokens = tokenizeModuleSyntax(String(source || ''));
  const found = [];
  const add = token => {
    if (token?.kind === 'string' && isRelativeSpecifier(token.value)) found.push(token.value);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== 'word') continue;
    if (token.value === 'require' && tokens[index - 1]?.value !== '.') {
      if (tokens[index + 1]?.value === '(' && tokens[index + 2]?.kind === 'string' && tokens[index + 3]?.value === ')') add(tokens[index + 2]);
      continue;
    }
    if (token.value !== 'import' && token.value !== 'export') continue;
    if (token.value === 'import' && tokens[index + 1]?.value === '(') {
      if (tokens[index + 2]?.kind === 'string' && tokens[index + 3]?.value === ')') add(tokens[index + 2]);
      continue;
    }
    if (token.value === 'import' && tokens[index + 1]?.kind === 'string') {
      add(tokens[index + 1]);
      continue;
    }
    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      const candidate = tokens[cursor];
      if (candidate.value === ';' || ((candidate.value === 'import' || candidate.value === 'export') && candidate.kind === 'word')) break;
      if (candidate.value === 'from' && tokens[cursor + 1]?.kind === 'string') {
        add(tokens[cursor + 1]);
        break;
      }
    }
  }
  return [...new Set(found)];
}

function cleanSpecifier(specifier) {
  return String(specifier || '').split(/[?#]/, 1)[0].replace(/\\/g, '/');
}

function resolutionCandidates(importer, specifier) {
  const base = resolve(dirname(importer), cleanSpecifier(specifier));
  const candidates = [base];
  if (!extname(base)) {
    for (const extension of RESOLUTION_EXTENSIONS) candidates.push(`${base}${extension}`);
  }
  for (const extension of RESOLUTION_EXTENSIONS) candidates.push(join(base, `index${extension}`));
  return [...new Set(candidates)];
}

function repositoryPath(root, absolutePath) {
  const path = relative(root, absolutePath);
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return null;
  return path.split(sep).join('/');
}

function workingTreeFile(root, candidates) {
  for (const candidate of candidates) {
    const path = repositoryPath(root, candidate);
    if (!path || !existsSync(candidate)) continue;
    try {
      if (statSync(candidate).isFile()) return { absolutePath: candidate, path };
    } catch { /* raced with another finalizer; treat it as absent */ }
  }
  return null;
}

function committedTarget(root, treePaths, candidates) {
  for (const candidate of candidates) {
    const path = repositoryPath(root, candidate);
    if (path && treePaths.has(path)) return path;
  }
  return null;
}

async function committedTreePaths(runGit, root, ref, paths = []) {
  const result = await git(runGit, root, ['ls-tree', '-r', '--name-only', ref, ...(paths.length > 0 ? ['--', ...paths] : [])], { retainFullOutput: true });
  if (gitStatus(result) !== 0) return null;
  return new Set(gitText(result, 'stdout').split(/\r?\n/).map(value => value.trim()).filter(Boolean));
}

async function earliestCommittedTreeWithTargets(runGit, root, attributedCommit, targets) {
  if (targets.length === 0) return { outcome: 'ok', commit: attributedCommit };
  const descendants = await git(runGit, root, ['rev-list', '--ancestry-path', '--reverse', `${attributedCommit}..HEAD`], { retainFullOutput: true });
  if (gitStatus(descendants) !== 0) {
    return {
      outcome: 'inspection-failed',
      reason: `unable to enumerate descendants of ${attributedCommit} (git rev-list exited with status ${gitStatus(descendants)})`,
    };
  }
  let inspectionFailed = false;
  for (const candidate of gitText(descendants, 'stdout').split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
    const present = await committedTreePaths(runGit, root, candidate, targets);
    if (present === null) {
      inspectionFailed = true;
      continue;
    }
    if (targets.every(target => present.has(target))) return { outcome: 'ok', commit: candidate };
  }
  if (inspectionFailed) {
    return {
      outcome: 'inspection-failed',
      reason: `tree inspection for descendants of ${attributedCommit} failed while resolving targets ${targets.join(', ')}`,
    };
  }
  return { outcome: 'not-found' };
}

function blockedReason(importer, specifier) {
  return `dangling local import: ${importer} → ${specifier} (file not in commit)`;
}

/**
 * A diagnostic the guard could not read is PROCEED-AND-RECORD, never BLOCK.
 * Guardrail posture (CLAUDE.md, adopted 2026-08-13): blocking is reserved for
 * inspections that actually FOUND a broken relative import. Publishing a
 * commit is not irreversible loss; silently not publishing it is.
 */
function inspectionConcern(reason, evidence = {}) {
  return {
    kind: 'boot-integrity-inspection-failed',
    reason,
    evidence,
    recordedAt: new Date().toISOString(),
  };
}

/**
 * Verify literal relative imports in source files changed by an attributed
 * commit against the tree that would be shipped. Missing working-tree targets
 * are parked on a ref for an explicit operator cherry-pick; they are never
 * staged by this finalization guard.
 */
export async function guardCommittedBootIntegrity({
  projectRoot,
  attributedCommit,
  runGit = defaultRunGit,
  log = () => {},
} = {}) {
  const root = resolve(String(projectRoot || ''));
  const commit = String(attributedCommit || '').trim();
  if (!projectRoot || !commit) return { ok: true, skipped: true, reason: 'missing-context', inspected: false, concerns: [], repaired: [], blocked: [] };
  if (!existsSync(join(root, 'package.json'))) return { ok: true, skipped: true, reason: 'not-node-project', inspected: false, concerns: [], repaired: [], blocked: [] };

  const changed = await git(runGit, root, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', commit], { retainFullOutput: true });
  if (gitStatus(changed) !== 0) {
    const reason = `boot-integrity scan failed: unable to inspect commit ${commit}`;
    const concern = inspectionConcern(reason, {
      stage: 'diff-tree',
      commit,
      exitStatus: gitStatus(changed),
      stderr: gitText(changed, 'stderr').slice(0, 500) || null,
    });
    log(`[boot-integrity] PROCEED (inspection unavailable; concern recorded) ${reason}`);
    return { ok: true, inspected: false, skipped: false, reason, concerns: [concern], repaired: [], blocked: [], scanned: [] };
  }

  const scanQueue = gitText(changed, 'stdout')
    .split(/\r?\n/)
    .map(path => path.trim().replace(/\\/g, '/'))
    .filter(path => SOURCE_EXTENSIONS.has(extname(path).toLowerCase()));
  const headTreePaths = await committedTreePaths(runGit, root, 'HEAD');
  const attributedTreePaths = await committedTreePaths(runGit, root, commit);
  if (!headTreePaths || !attributedTreePaths) {
    const reason = `boot-integrity scan failed: unable to read committed trees for ${commit}`;
    const concern = inspectionConcern(reason, {
      stage: 'tree-read',
      commit,
      headTreeReadable: headTreePaths !== null,
      attributedTreeReadable: attributedTreePaths !== null,
    });
    log(`[boot-integrity] PROCEED (inspection unavailable; concern recorded) ${reason}`);
    return { ok: true, inspected: false, skipped: false, reason, concerns: [concern], repaired: [], blocked: [], scanned: [] };
  }
  const parentsResult = await git(runGit, root, ['rev-list', '--parents', '-n', '1', commit], { retainFullOutput: true });
  const parentFields = gitText(parentsResult, 'stdout').trim().split(/\s+/).filter(Boolean);
  const parentLookupFailed = gitStatus(parentsResult) !== 0 || parentFields.length === 0;
  const parentCommit = parentLookupFailed ? null : (parentFields[1] || null);
  const parentTreePaths = parentCommit ? await committedTreePaths(runGit, root, parentCommit) : new Set();
  const scanned = new Set();
  const repaired = [];
  const blocked = [];
  const inspectionFailures = [];
  const descendantTargets = new Set();

  while (scanQueue.length > 0) {
    const importer = scanQueue.shift();
    if (!importer || scanned.has(importer)) continue;
    scanned.add(importer);
    if (!attributedTreePaths.has(importer)) continue;
    const sourceResult = await git(runGit, root, ['show', `${commit}:${importer}`], { retainFullOutput: true });
    if (gitStatus(sourceResult) !== 0) {
      inspectionFailures.push({ importer, status: gitStatus(sourceResult), stderr: gitText(sourceResult, 'stderr').slice(0, 500) || null });
      continue;
    }
    const committedSpecifiers = extractRelativeLocalSpecifiers(gitText(sourceResult, 'stdout'));
    let specifiersToCheck = committedSpecifiers;
    if (committedSpecifiers.length > 0 && parentCommit && !parentLookupFailed) {
      if (!parentTreePaths) {
        inspectionFailures.push({
          importer,
          stage: 'parent-tree-read',
          status: -1,
          stderr: `unable to read parent tree ${parentCommit}`,
        });
      } else if (parentTreePaths.has(importer)) {
        const parentSource = await git(runGit, root, ['show', `${parentCommit}:${importer}`], { retainFullOutput: true });
        if (gitStatus(parentSource) !== 0) {
          inspectionFailures.push({
            importer,
            stage: 'parent-source-read',
            status: gitStatus(parentSource),
            stderr: gitText(parentSource, 'stderr').slice(0, 500) || null,
          });
        } else {
          const parentSpecifiers = new Set(extractRelativeLocalSpecifiers(gitText(parentSource, 'stdout')));
          specifiersToCheck = committedSpecifiers.filter(specifier => !parentSpecifiers.has(specifier));
        }
      }
    } else if (committedSpecifiers.length > 0 && parentLookupFailed) {
      inspectionFailures.push({
        importer,
        stage: 'parent-lookup',
        status: gitStatus(parentsResult),
        stderr: gitText(parentsResult, 'stderr').slice(0, 500) || 'unable to inspect commit parent',
      });
    }
    for (const specifier of specifiersToCheck) {
      const candidates = resolutionCandidates(join(root, ...importer.split('/')), specifier);
      // #8471: the attributed commit's own tree is the shipped tree. A
      // review-only commit published from a registered checkout whose HEAD is
      // an unrelated branch must not be judged by that HEAD's tree. HEAD is
      // consulted only for targets the attributed tree lacks (descendant case).
      if (committedTarget(root, attributedTreePaths, candidates)) continue;
      const existing = committedTarget(root, headTreePaths, candidates);
      if (existing) {
        descendantTargets.add(existing);
        continue;
      }
      const stranded = workingTreeFile(root, candidates);
      if (!stranded) {
        const reason = blockedReason(importer, specifier);
        blocked.push({ importer, specifier, target: null, reason });
        log(`[boot-integrity] BLOCKED ${reason}`);
        continue;
      }

      const subject = `salvage stranded import target ${stranded.path}`;
      const parked = await parkWorktreePaths({
        projectRoot: root,
        paths: [stranded.path],
        runGit,
        namespace: `boot-integrity-${stranded.path}`,
        message: subject,
      });
      if (!parked.ok) {
        const reason = `${blockedReason(importer, specifier)}; parking failed: ${parked.error || parked.reason}`;
        blocked.push({ importer, specifier, target: stranded.path, reason });
        log(`[boot-integrity] BLOCKED ${reason}`);
        continue;
      }
      const reason = `${blockedReason(importer, specifier)}; work parked at ${parked.refName}. Recover explicitly with: ${parked.operatorAction.command}`;
      blocked.push({
        importer, specifier, target: stranded.path, reason,
        parked: true, refName: parked.refName, commit: parked.commit,
        operatorAction: parked.operatorAction,
      });
      log(`[boot-integrity] PARKED ${importer} → ${specifier} target=${stranded.path} ref=${parked.refName}; index untouched`);
    }
  }

  if (blocked.length > 0) {
    const concerns = inspectionFailures.length > 0
      ? [inspectionConcern(
        `boot-integrity scan failed: ${inspectionFailures.length} committed source file(s) could not be read completely`,
        { stage: 'source-read', commit, failures: inspectionFailures },
      )]
      : [];
    for (const concern of concerns) {
      log(`[boot-integrity] CONCERN (inspection unavailable; concern recorded) ${concern.reason}`);
    }
    return { ok: false, inspected: true, concerns, reason: blocked[0].reason, repaired, blocked, scanned: [...scanned] };
  }
  if (inspectionFailures.length > 0) {
    const reason = `boot-integrity scan failed: ${inspectionFailures.length} committed source file(s) could not be read completely`;
    const concern = inspectionConcern(reason, { stage: 'source-read', commit, failures: inspectionFailures });
    log(`[boot-integrity] PROCEED (inspection unavailable; concern recorded) ${reason}`);
    return { ok: true, inspected: false, skipped: false, reason, concerns: [concern], repaired, blocked: [], scanned: [...scanned] };
  }
  const ship = await earliestCommittedTreeWithTargets(runGit, root, commit, [...descendantTargets]);
  if (ship.outcome === 'not-found') {
    const reason = `boot-integrity scan failed: no committed descendant of ${commit} contains resolved targets ${[...descendantTargets].join(', ')}`;
    log(`[boot-integrity] BLOCKED ${reason}`);
    return { ok: false, inspected: true, concerns: [], reason, repaired, blocked: [{ importer: null, specifier: null, reason }], scanned: [...scanned] };
  }
  if (ship.outcome === 'inspection-failed') {
    const reason = `boot-integrity scan failed: ${ship.reason}`;
    const concern = inspectionConcern(reason, {
      stage: 'descendant-search',
      commit,
      targets: [...descendantTargets],
    });
    log(`[boot-integrity] PROCEED (inspection unavailable; concern recorded) ${reason}`);
    return { ok: true, inspected: false, skipped: false, reason, concerns: [concern], repaired, blocked: [], scanned: [...scanned] };
  }
  return { ok: true, inspected: true, concerns: [], repaired, blocked: [], scanned: [...scanned], shipCommit: ship.commit };
}
