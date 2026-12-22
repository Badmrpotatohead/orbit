import {
  createLocalAuthority,
  resolveNativeExecutable,
  startDirectCommand,
} from './direct-command-engine.js';
import { resolveAiderProviderCredential } from './aider-provider-registry.js';
import { getSecret } from './vault.js';

export function buildAiderCommandSpec({ args, host, nodeId, nodeKind, platform, timeoutMilliseconds }) {
  const environment = {
    OPENAI_API_KEY: { kind: 'literal', value: 'ollama' },
    OPENAI_API_BASE: { kind: 'literal', value: host },
  };
  const credential = resolveAiderProviderCredential(args);
  if (credential) {
    environment[credential.environmentVariable] = {
      kind: 'secretRef',
      service: credential.vaultService,
      optional: true,
    };
  }

  return {
    schemaVersion: 1,
    mode: 'exec',
    executable: 'aider',
    args,
    cwd: { base: 'project', relative: '.' },
    environment: {
      inherit: 'orbit-safe-v1',
      set: environment,
      unset: [],
    },
    owner: {
      source: 'project-authority',
      nodeId,
      platform,
      nodeKind,
    },
    timeout: { milliseconds: timeoutMilliseconds, graceMilliseconds: 5000 },
    output: {
      encoding: 'utf8',
      maxStdoutBytes: 128 * 1024,
      maxStderrBytes: 128 * 1024,
      maxLogBytes: 8 * 1024 * 1024,
    },
    label: 'Aider local execution',
  };
}

/**
 * Resolves Aider exactly once on the project authority node. The returned
 * probe and launch operations both pin that validated executable identity.
 */
export async function prepareAiderDirectExecution({
  projectRoot,
  host,
  nodeId,
  nodeKind,
  platform = process.platform,
  available = true,
  capabilities,
  pathValue,
  audit,
  resolveSecret,
}) {
  const authority = createLocalAuthority({
    nodeId,
    projectRoot,
    platform,
    nodeKind,
    available,
    capabilities,
  });
  const resolvedExecutable = await resolveNativeExecutable('aider', authority, { pathValue });
  const ownerPlatform = platform === 'win32' ? 'windows' : platform;

  const start = ({ args, timeoutMilliseconds, requestKey, site, project, ...callbacks }) => (
    startDirectCommand({
      spec: buildAiderCommandSpec({
        args,
        host,
        nodeId,
        nodeKind,
        platform: ownerPlatform,
        timeoutMilliseconds,
      }),
      authority,
      requestKey,
      site,
      project,
      resolvedExecutable,
      resolveSecret: resolveSecret || (({ service }) => getSecret(service, project)),
      audit,
      ...callbacks,
    })
  );

  return Object.freeze({
    authority,
    resolvedExecutable,
    probe({ requestKey, project }) {
      return start({
        args: ['--version'],
        timeoutMilliseconds: 10_000,
        requestKey,
        site: 'aider-version-probe',
        project,
      });
    },
    run({ args, requestKey, project, ...callbacks }) {
      return start({
        args,
        timeoutMilliseconds: 24 * 60 * 60 * 1000,
        requestKey,
        site: 'aider',
        project,
        ...callbacks,
      });
    },
  });
}
