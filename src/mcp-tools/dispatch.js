// Orbit Dispatch MCP tools — exposes the same PC-to-Mac and remote release
// build pipeline used by Orbit's Dispatch dashboard (src/routes/release.js).
// Read-only status/discovery tools are open to authorized callers; starting or
// cancelling remote builds is restricted to operator sessions.

export const DISPATCH_TOOL_NAMES = Object.freeze([
  'orbit_dispatch_nodes',
  'orbit_dispatch_mobile_build',
  'orbit_dispatch_remote_build',
  'orbit_dispatch_status',
  'orbit_dispatch_cancel',
]);

const OPERATOR_ONLY_DISPATCH_TOOLS = new Set([
  'orbit_dispatch_mobile_build',
  'orbit_dispatch_remote_build',
  'orbit_dispatch_cancel',
]);

export const DISPATCH_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_dispatch_nodes',
    description:
      'List connected and known Orbit Dispatch remote build nodes (such as your Mac mini for iOS builds). '
      + 'Pass optional "project" to also check iOS mobile build/ship readiness on each online macOS node. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Optional Orbit project slug (e.g. "hereforit") to probe mobile build capability on online Mac nodes.',
        },
      },
      required: [],
    },
  },
  {
    name: 'orbit_dispatch_mobile_build',
    description:
      'Start a remote iOS build or TestFlight/App Store upload on a connected Mac node via Orbit Dispatch '
      + '(wraps the same pipeline as Orbit Dispatch Mobile Builds). Operator sessions only. '
      + 'If node_id is omitted and exactly one Mac node is online, that Mac is selected automatically. '
      + 'Use orbit_dispatch_status to follow progress and read build logs.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Orbit project slug (e.g. "hereforit").',
        },
        action: {
          type: 'string',
          enum: ['ios-build', 'ios-ship'],
          description: '"ios-build" builds and verifies an iOS archive; "ios-ship" builds, verifies, and uploads via Fastlane/TestFlight.',
        },
        node_id: {
          type: 'string',
          description: 'Optional Mac node ID, prefix, or label from orbit_dispatch_nodes. Auto-selected when one Mac is online.',
        },
        version: {
          type: 'string',
          description: 'Optional X.Y.Z semver release version. Defaults to the project\'s current release version.',
        },
        build_number: {
          type: ['string', 'number'],
          description: 'Optional explicit iOS build number override.',
        },
      },
      required: ['project', 'action'],
    },
  },
  {
    name: 'orbit_dispatch_remote_build',
    description:
      'Start a configured remote Dispatch release target on a remote node (such as macOS desktop or custom remote targets). '
      + 'Operator sessions only. Use orbit_dispatch_status to follow progress and read logs.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Orbit project slug.',
        },
        node_id: {
          type: 'string',
          description: 'Target remote node ID, prefix, or label from orbit_dispatch_nodes.',
        },
        target: {
          type: 'string',
          description: 'Configured target name in orbit-release.json (for example "mac").',
        },
        platform: {
          type: 'string',
          description: 'Optional platform label (e.g. "darwin", "win32", "ios", "android").',
        },
        version: {
          type: 'string',
          description: 'Optional X.Y.Z semver version to record and tag before dispatching.',
        },
        build_number: {
          type: ['string', 'number'],
          description: 'Optional build number.',
        },
        upload_intent: {
          type: 'string',
          description: 'Optional upload intent (e.g. "build-only" or "upload").',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional retry key to deduplicate build submission.',
        },
      },
      required: ['project', 'node_id', 'target'],
    },
  },
  {
    name: 'orbit_dispatch_status',
    description:
      'Inspect Orbit Dispatch remote build status, history, and live log tail. '
      + 'Pass "build_id" (plus "node_id" or "project") for one build\'s live status and recent log lines, '
      + 'or pass "project" (and optional "node_id") to list recent remote builds on that node. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Orbit project slug (e.g. "hereforit").',
        },
        node_id: {
          type: 'string',
          description: 'Optional remote node ID, prefix, or label. Auto-selects the sole online Mac if omitted.',
        },
        build_id: {
          type: 'string',
          description: 'Optional remote build ID returned by orbit_dispatch_mobile_build or orbit_dispatch_remote_build.',
        },
        tail_lines: {
          type: 'number',
          description: 'Optional number of recent build log lines to return when build_id is given (default 60, max 200).',
        },
      },
      required: [],
    },
  },
  {
    name: 'orbit_dispatch_cancel',
    description:
      'Cancel a running Orbit Dispatch remote build on a target node. Operator sessions only.',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: {
          type: 'string',
          description: 'Optional remote node ID, prefix, or label. Auto-selects the sole online Mac if omitted.',
        },
        build_id: {
          type: 'string',
          description: 'Remote build ID to cancel.',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional retry key.',
        },
      },
      required: ['build_id'],
    },
  },
]);

function result(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function failure(error, fallbackCode = 'dispatch_error') {
  return result(
    {
      ok: false,
      code: String(error?.code || fallbackCode),
      error: String(error?.userMessage || error?.message || error || 'Dispatch request failed.'),
      ...(Array.isArray(error?.details) && error.details.length ? { details: error.details } : {}),
    },
    true,
  );
}

function isOperator(context) {
  const authorization = context?.options?.authorization || context?.authorization || null;
  return !authorization || authorization.authority === 'operator';
}

export function createDispatchToolCategory({ dispatch = null } = {}) {
  return {
    category: 'dispatch',
    toolNames: DISPATCH_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      if (!DISPATCH_TOOL_NAMES.includes(name)) return undefined;
      if (OPERATOR_ONLY_DISPATCH_TOOLS.has(name) && !isOperator(context)) {
        return result(
          {
            ok: false,
            code: 'operator_required',
            error: `${name} controls release builds and is available to operator sessions only.`,
          },
          true,
        );
      }
      const api = typeof dispatch === 'function' ? dispatch() : dispatch;
      if (!api) {
        return result(
          {
            ok: false,
            code: 'dispatch_unavailable',
            error: 'Orbit Dispatch is not initialized in this Orbit instance.',
          },
          true,
        );
      }

      try {
        if (name === 'orbit_dispatch_nodes') {
          const project = String(args?.project || '').trim() || null;
          const payload = await api.listNodes({ project });
          return result({ ok: true, ...payload });
        }

        if (name === 'orbit_dispatch_mobile_build') {
          const project = String(args?.project || '').trim();
          const action = String(args?.action || '').trim();
          if (!project) return result({ ok: false, code: 'missing_project', error: '"project" is required.' }, true);
          if (action !== 'ios-build' && action !== 'ios-ship') {
            return result({ ok: false, code: 'invalid_action', error: '"action" must be "ios-build" or "ios-ship".' }, true);
          }
          const payload = await api.startMobileBuild({
            project,
            action,
            nodeId: args?.node_id != null ? String(args.node_id).trim() : null,
            version: args?.version != null ? String(args.version).trim() : null,
            buildNumber: args?.build_number ?? null,
          });
          return result(payload, payload?.ok === false);
        }

        if (name === 'orbit_dispatch_remote_build') {
          const project = String(args?.project || '').trim();
          const nodeId = String(args?.node_id || '').trim();
          const target = String(args?.target || '').trim();
          if (!project || !nodeId || !target) {
            return result(
              { ok: false, code: 'missing_params', error: '"project", "node_id", and "target" are required.' },
              true,
            );
          }
          const payload = await api.startRemoteBuild({
            project,
            nodeId,
            target,
            platform: args?.platform != null ? String(args.platform).trim() : null,
            version: args?.version != null ? String(args.version).trim() : null,
            buildNumber: args?.build_number ?? null,
            uploadIntent: args?.upload_intent != null ? String(args.upload_intent).trim() : null,
            idempotencyKey: args?.idempotency_key != null ? String(args.idempotency_key).trim() : null,
          });
          return result(payload, payload?.ok === false);
        }

        if (name === 'orbit_dispatch_status') {
          const project = args?.project != null ? String(args.project).trim() : null;
          const nodeId = args?.node_id != null ? String(args.node_id).trim() : null;
          const buildId = args?.build_id != null ? String(args.build_id).trim() : null;
          if (!project && !buildId) {
            return result(
              { ok: false, code: 'missing_params', error: 'Provide "project", "build_id", or both.' },
              true,
            );
          }
          const rawTail = Number(args?.tail_lines);
          const tailLines = Number.isFinite(rawTail) ? Math.min(200, Math.max(0, Math.floor(rawTail))) : 60;
          const payload = await api.getBuildStatus({ project, nodeId, buildId, tailLines });
          return result(payload, payload?.ok === false);
        }

        if (name === 'orbit_dispatch_cancel') {
          const buildId = String(args?.build_id || '').trim();
          if (!buildId) {
            return result({ ok: false, code: 'missing_build_id', error: '"build_id" is required.' }, true);
          }
          const payload = await api.cancelBuild({
            nodeId: args?.node_id != null ? String(args.node_id).trim() : null,
            buildId,
            idempotencyKey: args?.idempotency_key != null ? String(args.idempotency_key).trim() : null,
          });
          return result(payload, payload?.ok === false);
        }
      } catch (error) {
        return failure(error);
      }
      return undefined;
    },
  };
}
