export const LINUX_HELPER_UPDATE_CAPABILITY = Object.freeze({
  name: 'linux-helper-update',
  version: 1,
});

export const SUPPORTED_LINUX_HELPER_PLATFORMS = Object.freeze({
  ubuntuVersions: Object.freeze(['22.04', '24.04']),
  architectures: Object.freeze(['x64']),
  systemdRequired: true,
});

function versionParts(value) {
  const match = String(value || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  return match ? match.slice(1).map(Number) : null;
}

export function compareApplicationVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function normalizeCapabilityVersions(value) {
  const output = {};
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        const match = item.match(/^(.+)-v(\d+)$/);
        if (match) output[match[1]] = Math.max(output[match[1]] || 0, Number(match[2]));
      } else if (item && typeof item.name === 'string' && Number.isInteger(item.version)) {
        output[item.name] = Math.max(output[item.name] || 0, item.version);
      }
    }
  } else if (value && typeof value === 'object') {
    for (const [name, version] of Object.entries(value)) {
      if (name && Number.isInteger(Number(version)) && Number(version) > 0) {
        output[name] = Number(version);
      }
    }
  }
  return Object.freeze(output);
}

export function evaluateLinuxHelperPlatform({
  platform,
  environment,
  ubuntuVersion,
  architecture,
  systemdAvailable,
} = {}) {
  const supported = platform === 'linux'
    && (environment === 'wsl2' || environment === 'linux')
    && SUPPORTED_LINUX_HELPER_PLATFORMS.ubuntuVersions.includes(String(ubuntuVersion || ''))
    && SUPPORTED_LINUX_HELPER_PLATFORMS.architectures.includes(String(architecture || ''))
    && systemdAvailable === true;
  return Object.freeze({
    compatible: supported,
    code: supported ? null : 'platform_incompatible',
    platform: platform || null,
    environment: environment || null,
    ubuntuVersion: ubuntuVersion || null,
    architecture: architecture || null,
    systemdAvailable: systemdAvailable === true,
  });
}

export function negotiateLinuxHelperCompatibility(controller, helper, {
  requiredCapabilities = {},
  minimumSecurityVersion = controller?.minimumSecurityVersion,
  availableVersion = null,
} = {}) {
  const platform = evaluateLinuxHelperPlatform({
    platform: helper?.platform,
    environment: helper?.environment,
    ubuntuVersion: helper?.ubuntuVersion ?? helper?.distributionVersion,
    architecture: helper?.architecture,
    systemdAvailable: helper?.systemdAvailable ?? helper?.systemd?.supported,
  });
  const controllerMin = Number(controller?.protocolMin);
  const controllerMax = Number(controller?.protocolMax);
  const helperMin = Number(helper?.protocolMin);
  const helperMax = Number(helper?.protocolMax);
  const protocolValid = [controllerMin, controllerMax, helperMin, helperMax]
    .every(Number.isInteger)
    && controllerMin <= controllerMax
    && helperMin <= helperMax;
  const negotiatedProtocol = protocolValid
    ? Math.min(controllerMax, helperMax)
    : null;
  const protocolOverlap = protocolValid
    && negotiatedProtocol >= Math.max(controllerMin, helperMin);
  const helperCapabilities = normalizeCapabilityVersions(
    helper?.capabilityVersions ?? helper?.capabilities,
  );
  const requestedCapabilities = normalizeCapabilityVersions(requiredCapabilities);
  const missingCapabilities = Object.entries(requestedCapabilities)
    .filter(([name, version]) => (helperCapabilities[name] || 0) < version)
    .map(([name, version]) => Object.freeze({
      name,
      requiredVersion: version,
      availableVersion: helperCapabilities[name] || null,
      code: 'capability_unsupported',
    }));
  const securityComparison = minimumSecurityVersion
    ? compareApplicationVersions(helper?.applicationVersion, minimumSecurityVersion)
    : 0;
  const updateRequired = securityComparison == null || securityComparison < 0;
  const applicationComparison = compareApplicationVersions(
    helper?.applicationVersion,
    controller?.applicationVersion,
  );
  const availableComparison = availableVersion
    ? compareApplicationVersions(helper?.applicationVersion, availableVersion)
    : null;
  const updateOptional = !updateRequired
    && ((availableComparison != null && availableComparison < 0)
      || (applicationComparison != null && applicationComparison !== 0));

  let code = null;
  let mutationsAllowed = true;
  let projectOperationsAllowed = true;
  if (!platform.compatible) {
    code = 'platform_incompatible';
    mutationsAllowed = false;
    projectOperationsAllowed = false;
  } else if (!protocolOverlap) {
    code = 'protocol_incompatible';
    mutationsAllowed = false;
    projectOperationsAllowed = false;
  } else if (updateRequired) {
    code = 'update_required';
    mutationsAllowed = false;
  } else if (missingCapabilities.length) {
    code = 'capability_unsupported';
  }

  return Object.freeze({
    schemaVersion: 1,
    compatible: platform.compatible && protocolOverlap && !updateRequired,
    code,
    applicationVersion: helper?.applicationVersion || null,
    controllerApplicationVersion: controller?.applicationVersion || null,
    protocol: Object.freeze({
      controllerMin: Number.isInteger(controllerMin) ? controllerMin : null,
      controllerMax: Number.isInteger(controllerMax) ? controllerMax : null,
      helperMin: Number.isInteger(helperMin) ? helperMin : null,
      helperMax: Number.isInteger(helperMax) ? helperMax : null,
      negotiated: protocolOverlap ? negotiatedProtocol : null,
      overlap: protocolOverlap,
    }),
    capabilities: Object.freeze({
      available: helperCapabilities,
      required: requestedCapabilities,
      unsupported: Object.freeze(missingCapabilities),
    }),
    minimumSecurityVersion: minimumSecurityVersion || null,
    platform,
    projectOperationsAllowed,
    mutationsAllowed,
    update: Object.freeze({
      availableVersion,
      required: updateRequired,
      optional: updateOptional,
    }),
  });
}

export function negotiateAuthenticatedLinuxHelperCompatibility(controller, helper, {
  authenticated = false,
  authenticatedHelperNodeId,
  expectedHelperNodeId,
  ...options
} = {}) {
  const authenticatedId = String(authenticatedHelperNodeId || '').trim().toLowerCase();
  const expectedId = String(expectedHelperNodeId || helper?.nodeId || '').trim().toLowerCase();
  if (!authenticated || !authenticatedId || authenticatedId !== expectedId) {
    return Object.freeze({
      schemaVersion: 1,
      authenticated: false,
      stableNodeIdentity: false,
      compatible: false,
      code: 'authentication_failed',
      projectOperationsAllowed: false,
      mutationsAllowed: false,
    });
  }
  const negotiated = negotiateLinuxHelperCompatibility(controller, helper, options);
  return Object.freeze({
    ...negotiated,
    authenticated: true,
    stableNodeIdentity: true,
    helperNodeId: authenticatedId,
  });
}
