import { basename, extname } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

export const SIGNING_STATUS = Object.freeze({
  SIGNED: 'signed',
  UNSIGNED_CREDENTIALS_UNAVAILABLE: 'unsigned_credentials_unavailable',
  UNSIGNED_BY_DESIGN: 'unsigned_by_design',
  NOT_APPLICABLE: 'not_applicable',
});

const USER_LABEL = Object.freeze({
  [SIGNING_STATUS.SIGNED]: 'Signed',
  [SIGNING_STATUS.UNSIGNED_CREDENTIALS_UNAVAILABLE]: "Unsigned - signing credentials weren't available",
  [SIGNING_STATUS.UNSIGNED_BY_DESIGN]: 'Unsigned by design',
});

const SIGNABLE_EXTENSIONS = new Set([
  '.exe', '.dll', '.msi', '.sys', '.com', '.scr',
  '.dmg', '.pkg', '.app', '.ipa',
  '.apk', '.aab',
  '.appimage',
]);

const NOT_APPLICABLE_EXTENSIONS = new Set([
  '.yml', '.yaml', '.blockmap', '.json', '.txt', '.md', '.xml', '.nupkg',
]);

const DUMP_RE = /BEGIN (CERTIFICATE|PRIVATE KEY|RSA)|PRIVATE KEY|vault:|AZURE_CLIENT_SECRET/i;
const SIGNER_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._=,@+\-]{0,127}$/;

function artifactPathOf(entry) {
  return String(entry?.relativePath || entry?.staged_relative_path || entry?.source_relative_path || entry?.path || '').replace(/\\/g, '/');
}

export function artifactDisplayName(entry) {
  const path = artifactPathOf(entry);
  return String(entry?.name || basename(path) || '').trim();
}

export function artifactSigningApplicability(entry) {
  const path = artifactPathOf(entry).toLowerCase();
  const name = basename(path);
  if (!path && !name) return SIGNING_STATUS.NOT_APPLICABLE;
  if (name.endsWith('.blockmap') || NOT_APPLICABLE_EXTENSIONS.has(extname(name))) {
    return SIGNING_STATUS.NOT_APPLICABLE;
  }
  if (SIGNABLE_EXTENSIONS.has(extname(name))) return 'applicable';
  return SIGNING_STATUS.NOT_APPLICABLE;
}

export function signingStatusUserLabel(status) {
  return USER_LABEL[status] || null;
}

export function normalizeSignerIdentity(raw) {
  if (raw == null || raw === false) return null;
  let kind = 'label';
  let value = raw;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    kind = String(raw.kind || raw.type || 'label').trim() || 'label';
    value = raw.value ?? raw.label ?? raw.teamId ?? raw.thumbprint ?? raw.subject ?? '';
  }
  const text = String(value || '').trim();
  if (!text || text.length > 128 || DUMP_RE.test(text) || !SIGNER_VALUE_RE.test(text)) return null;
  const allowedKinds = new Set(['label', 'teamId', 'thumbprint', 'subject']);
  return { kind: allowedKinds.has(kind) ? kind : 'label', value: text };
}

export function readSigningReport(reportPath) {
  const path = String(reportPath || '').trim();
  if (!path || !existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    return {
      signer: normalizeSignerIdentity(parsed.signer),
      files: files.map(file => {
        const filePath = String(file?.path || file?.relativePath || '').replace(/\\/g, '/');
        const outcome = String(file?.outcome || file?.status || '').trim();
        if (!filePath) return null;
        if (!Object.values(SIGNING_STATUS).includes(outcome) || outcome === SIGNING_STATUS.NOT_APPLICABLE) return null;
        return {
          path: filePath,
          name: basename(filePath),
          outcome,
        };
      }).filter(Boolean),
    };
  } catch {
    return null;
  }
}

function normalizeMatchKey(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function matchReportOutcome(entry, reportFiles) {
  if (!Array.isArray(reportFiles) || !reportFiles.length) return null;
  const path = normalizeMatchKey(artifactPathOf(entry));
  const name = normalizeMatchKey(artifactDisplayName(entry));
  const byPath = reportFiles.find(file => {
    const filePath = normalizeMatchKey(file.path);
    return filePath && (filePath === path || path.endsWith(`/${filePath}`) || filePath.endsWith(`/${path}`));
  });
  if (byPath) return byPath.outcome;
  const byName = reportFiles.find(file => normalizeMatchKey(file.name) === name);
  return byName?.outcome || null;
}

function credentialsUnavailable(droppedSecrets) {
  return Array.isArray(droppedSecrets) && droppedSecrets.length > 0;
}

export function recordArtifactSigningOutcomes({
  artifacts = [],
  platform = '',
  signingConfigured = false,
  droppedSecrets = [],
  report = null,
  signer = null,
} = {}) {
  const reportFiles = Array.isArray(report?.files) ? report.files : [];
  const safeSigner = normalizeSignerIdentity(report?.signer || signer);
  const missingCredentials = credentialsUnavailable(droppedSecrets);
  const winLike = ['win', 'windows', 'win32'].includes(String(platform || '').toLowerCase());

  return (Array.isArray(artifacts) ? artifacts : []).map(entry => {
    const name = artifactDisplayName(entry);
    const relativePath = artifactPathOf(entry);
    const applicability = artifactSigningApplicability(entry);
    if (applicability === SIGNING_STATUS.NOT_APPLICABLE) {
      return {
        name,
        relativePath,
        status: SIGNING_STATUS.NOT_APPLICABLE,
        signer: null,
      };
    }

    const reported = matchReportOutcome(entry, reportFiles);
    let status = reported;
    if (!status) {
      if (missingCredentials && winLike && signingConfigured) {
        // Windows signing env was configured and vault credentials were absent.
        // Mac still may sign from a local notarization env file, so it is not
        // recorded as unsigned from dropped secrets alone.
        status = SIGNING_STATUS.UNSIGNED_CREDENTIALS_UNAVAILABLE;
      } else if (reportFiles.length) {
        // The signer ran and never received this applicable artifact.
        status = SIGNING_STATUS.UNSIGNED_BY_DESIGN;
      } else {
        // No per-artifact observation. Do not invent a uniform signed/unsigned.
        status = SIGNING_STATUS.NOT_APPLICABLE;
      }
    }

    return {
      name,
      relativePath,
      status,
      signer: status === SIGNING_STATUS.SIGNED ? safeSigner : null,
    };
  });
}

export function stampArtifactSigning(artifacts, outcomes) {
  const list = Array.isArray(artifacts) ? artifacts : [];
  const recorded = Array.isArray(outcomes) ? outcomes : [];
  return list.map(entry => {
    const path = normalizeMatchKey(artifactPathOf(entry));
    const name = normalizeMatchKey(artifactDisplayName(entry));
    const match = recorded.find(outcome => {
      const outcomePath = normalizeMatchKey(outcome.relativePath);
      const outcomeName = normalizeMatchKey(outcome.name);
      return (outcomePath && (outcomePath === path || path.endsWith(`/${outcomePath}`)))
        || (outcomeName && outcomeName === name);
    });
    if (!match) return entry;
    return {
      ...entry,
      signing: {
        status: match.status,
        signer: match.signer || null,
      },
    };
  });
}

export function summarizeArtifactSigning(outcomes) {
  const applicable = (Array.isArray(outcomes) ? outcomes : [])
    .filter(item => item && item.status && item.status !== SIGNING_STATUS.NOT_APPLICABLE);
  if (!applicable.length) return null;
  const unique = [];
  for (const item of applicable) {
    const label = signingStatusUserLabel(item.status);
    if (label && !unique.includes(label)) unique.push(label);
  }
  if (!unique.length) return null;
  const signers = [...new Set(applicable
    .map(item => item.signer?.value)
    .filter(Boolean))];
  return {
    label: unique.join('; '),
    mixed: unique.length > 1,
    statuses: [...new Set(applicable.map(item => item.status))],
    signerLabel: signers.length === 1 ? signers[0] : null,
  };
}

export function signingOutcomesFromBuild(build) {
  if (Array.isArray(build?.signing_outcomes) && build.signing_outcomes.length) {
    return build.signing_outcomes;
  }
  const manifest = Array.isArray(build?.artifact_manifest) ? build.artifact_manifest : [];
  return manifest
    .filter(item => item?.signing?.status)
    .map(item => ({
      name: artifactDisplayName(item),
      relativePath: artifactPathOf(item),
      status: item.signing.status,
      signer: normalizeSignerIdentity(item.signing.signer),
    }));
}
