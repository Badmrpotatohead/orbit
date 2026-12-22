import {
  approveReleaseShellRecord,
  releaseCommandAuthority,
} from '../../src/modules/release-command.js';

function approvedShellRecord(command, role, sourceField, authority, timeoutMilliseconds = 30_000) {
  const windows = authority.platform === 'windows';
  const candidate = {
    recordVersion: 1,
    role,
    spec: {
      schemaVersion: 1,
      mode: 'shell',
      shell: {
        family: windows ? 'powershell' : 'posix-sh',
        executable: windows ? 'powershell.exe' : '/bin/sh',
      },
      command,
      cwd: { base: 'project', relative: '.' },
      environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
      owner: {
        source: 'project-authority',
        nodeId: authority.nodeId,
        platform: authority.platform,
        nodeKind: authority.nodeKind,
      },
      timeout: { milliseconds: timeoutMilliseconds, graceMilliseconds: 1000 },
      output: {
        encoding: 'utf8',
        maxStdoutBytes: 128 * 1024,
        maxStderrBytes: 128 * 1024,
        maxLogBytes: 1024 * 1024,
      },
      label: `Approved test fixture ${role}`,
      approval: {
        label: 'Explicit shell command',
        confirmed: false,
        confirmedDigest: null,
        author: 'unconfirmed',
      },
    },
    migration: {
      classifierVersion: 1,
      state: 'shell_confirmation_required',
      role,
      sourceField,
      sourceDigest: 'test-fixture',
      legacy: { original: command },
      originPlatform: authority.platform,
      reasonCodes: ['explicit_test_fixture'],
    },
  };
  return approveReleaseShellRecord(candidate, authority);
}

function optionalRecord(command, existing, role, sourceField, authority) {
  if (typeof command !== 'string' || !command.trim()) return existing;
  return approvedShellRecord(command, role, sourceField, authority);
}

export function approveLegacyReleaseCommandsForTest(config, projectRoot, options = {}) {
  const authority = releaseCommandAuthority(projectRoot, options);
  const targets = Object.fromEntries(Object.entries(config.targets || {}).map(([id, target]) => [
    id,
    {
      ...target,
      commandRecords: {
        ...(target.commandRecords || {}),
        ...(target.kind === 'ipa' ? {} : {
          build: approvedShellRecord(
            target.buildCommand,
            'targetBuild',
            `targets.${id}.buildCommand`,
            authority,
          ),
        }),
        verify: optionalRecord(
          target.verifyCommand,
          target.commandRecords?.verify,
          'targetVerify',
          `targets.${id}.verifyCommand`,
          authority,
        ),
      },
    },
  ]));
  return {
    ...config,
    targets,
    commandRecords: {
      ...(config.commandRecords || {}),
      verify: optionalRecord(config.verifyCommand, config.commandRecords?.verify, 'rootVerify', 'verifyCommand', authority),
      version: optionalRecord(config.versionCommand, config.commandRecords?.version, 'version', 'versionCommand', authority),
      releaseNotes: optionalRecord(config.releaseNotesCommand, config.commandRecords?.releaseNotes, 'releaseNotes', 'releaseNotesCommand', authority),
    },
  };
}
