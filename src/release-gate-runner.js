import {
  realpathSync,
  statSync,
} from 'node:fs';
import {
  isAbsolute,
  relative,
  resolve,
} from 'node:path';

export const RELEASE_GATE_RUNNER_OVERRIDE_ENV = 'ORBIT_RELEASE_GATE_RUNNER_OVERRIDE';
export const RELEASE_GATE_RUN_ID_ENV = 'ORBIT_RELEASE_GATE_RUN_ID';
export const RELEASE_GATE_MUTABLE_COMMAND_TEST_ENV = 'ORBIT_RELEASE_GATE_MUTABLE_COMMAND_TEST';

const RELEASE_GATE_CHILD_ENV_KEYS = Object.freeze(new Set([
  'comspec',
  'electron_run_as_node',
  'lang',
  'lc_all',
  'path',
  'pathext',
  'systemroot',
  'temp',
  'tmp',
  'tmpdir',
  'windir',
]));

export class ReleaseGateRunnerConfigurationError extends Error {
  constructor(code, message) {
    super(`Release-gate runner override is invalid: ${message}`);
    this.name = 'ReleaseGateRunnerConfigurationError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ReleaseGateRunnerConfigurationError(code, message);
}

function canonicalExistingPath(value, {
  code,
  description,
  expectedType,
}) {
  let canonical;
  try {
    canonical = realpathSync(resolve(String(value)));
  } catch {
    fail(code, `${description} does not exist`);
  }

  let stats;
  try {
    stats = statSync(canonical);
  } catch {
    fail(code, `${description} cannot be inspected`);
  }
  if (expectedType === 'file' && !stats.isFile()) {
    fail(code, `${description} is not a file`);
  }
  if (expectedType === 'directory' && !stats.isDirectory()) {
    fail(code, `${description} is not a directory`);
  }
  return canonical;
}

function pathInside(parent, candidate) {
  const rel = relative(parent, candidate);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

function sameCanonicalPath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function optionalRunId(env) {
  const value = String(env?.[RELEASE_GATE_RUN_ID_ENV] || '').trim();
  if (!value) return null;
  if (value.length > 128 || !/^[a-z0-9._-]+$/i.test(value)) {
    fail('run_id_invalid', `${RELEASE_GATE_RUN_ID_ENV} must contain only letters, numbers, dot, underscore, or dash`);
  }
  return value;
}

/**
 * Resolve the deterministic release-gate runner once at createApp startup.
 *
 * An absent gate preserves normal production behavior. An explicit gate is
 * fail-closed: every required value is validated before any route can listen,
 * and the returned command is immutable so later config normalization cannot
 * substitute a real provider.
 */
export function resolveReleaseGateRunnerOverride({
  env = process.env,
  config,
} = {}) {
  const gateValue = String(env?.[RELEASE_GATE_RUNNER_OVERRIDE_ENV] || '').trim();
  if (!gateValue) return null;
  if (gateValue !== '1') {
    fail('gate_value_invalid', `${RELEASE_GATE_RUNNER_OVERRIDE_ENV} must equal 1 when set`);
  }

  const runner = config?.settings?.smokeRunner;
  if (!runner || runner.enabled !== true) {
    fail('runner_disabled', 'settings.smokeRunner.enabled must be true');
  }

  const configDirValue = String(env?.ORBIT_CONFIG_DIR || '').trim();
  if (!configDirValue) {
    fail('config_dir_missing', 'ORBIT_CONFIG_DIR is missing');
  }
  const configDir = canonicalExistingPath(configDirValue, {
    code: 'config_dir_invalid',
    description: 'ORBIT_CONFIG_DIR',
    expectedType: 'directory',
  });

  const commandValue = String(runner.command || '').trim();
  if (!commandValue) {
    fail('command_missing', 'runner command is missing');
  }
  const mutableCommandTestValue = String(env?.[RELEASE_GATE_MUTABLE_COMMAND_TEST_ENV] || '').trim();
  if (mutableCommandTestValue && mutableCommandTestValue !== '1') {
    fail('mutable_command_test_invalid', `${RELEASE_GATE_MUTABLE_COMMAND_TEST_ENV} must equal 1 when set`);
  }
  const rawCommand = resolve(commandValue);
  const command = canonicalExistingPath(commandValue, {
    code: 'command_invalid',
    description: 'runner executable',
    expectedType: 'file',
  });
  const expectedCommand = canonicalExistingPath(process.execPath, {
    code: 'process_exec_path_invalid',
    description: 'process.execPath',
    expectedType: 'file',
  });
  if (!sameCanonicalPath(command, expectedCommand)) {
    fail('command_mismatch', 'runner command must equal process.execPath');
  }
  if (mutableCommandTestValue === '1') {
    if (!isAbsolute(commandValue)) {
      fail('mutable_command_not_absolute', 'mutable test runner command must be absolute');
    }
    if (!pathInside(configDir, rawCommand)) {
      fail('mutable_command_outside_config', 'mutable test runner command must be strictly inside ORBIT_CONFIG_DIR');
    }
  }
  const executableCommand = mutableCommandTestValue === '1' ? rawCommand : command;

  if (!Array.isArray(runner.args) || runner.args.length !== 1) {
    fail('args_invalid', 'runner args must contain exactly one script path');
  }
  const rawArgs = runner.args.map((value) => String(value));
  const scriptValue = rawArgs[0].trim();
  if (!scriptValue) {
    fail('script_missing', 'runner script path is missing');
  }
  if (!isAbsolute(scriptValue)) {
    fail('script_not_absolute', 'runner script path must be absolute');
  }
  const scriptPath = canonicalExistingPath(scriptValue, {
    code: 'script_invalid',
    description: 'runner script',
    expectedType: 'file',
  });
  if (!pathInside(configDir, scriptPath)) {
    fail('script_outside_config', 'runner script must be strictly inside ORBIT_CONFIG_DIR');
  }

  const args = Object.freeze([scriptPath]);
  const identity = Object.freeze({
    command: executableCommand,
    scriptPath,
    args,
  });
  return Object.freeze({
    enabled: true,
    command: executableCommand,
    args,
    scriptPath,
    configDir,
    runId: optionalRunId(env),
    identity,
  });
}

/**
 * Construct the entire environment for the disposable runner child.
 *
 * This deliberately starts empty. Provider credentials, auth homes, smoke
 * authorization, arbitrary ORBIT_* values, and test canaries cannot cross the
 * process boundary by omission.
 */
export function buildReleaseGateRunnerEnv(decision, env = process.env) {
  if (!decision?.enabled) {
    fail('decision_missing', 'runner decision is missing');
  }
  const childEnv = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (value == null || !RELEASE_GATE_CHILD_ENV_KEYS.has(key.toLowerCase())) continue;
    childEnv[key] = String(value);
  }
  childEnv.ORBIT_CONFIG_DIR = decision.configDir;
  if (decision.runId) childEnv[RELEASE_GATE_RUN_ID_ENV] = decision.runId;
  return Object.freeze(childEnv);
}
