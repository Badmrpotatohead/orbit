// Candidate quality never grants completion authority. Git resolution and the
// existing attribution/publication gates must still approve the selected report.
const REF = /^[a-f0-9]{7,64}$/i;
const present = value => !!String(value ?? '').trim() && !/^\[.*\]$/.test(String(value).trim());
const lines = value => String(value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);

export function compareCompletionCaptures(held, next) {
  if (!held) return { action: 'upgrade' };
  if (held.runIdentity && next.runIdentity && held.runIdentity !== next.runIdentity) {
    return { action: 'conflict', reason: 'run-identity-disagreement' };
  }
  const a = held.parsedReport || {};
  const b = next.parsedReport || {};
  if (String(a.status).toLowerCase() !== String(b.status).toLowerCase()) {
    return { action: 'conflict', reason: 'status-disagreement' };
  }
  const ac = String(held.resolvedCommit || a.commit || '').toLowerCase();
  const bc = String(next.resolvedCommit || b.commit || '').toLowerCase();
  if (REF.test(ac) && REF.test(bc) && ac !== bc) {
    // Prefix agreement is provisional only. The exact repository must resolve
    // both references before authoritative recovery accepts this upgrade.
    if (!(ac.startsWith(bc) || bc.startsWith(ac))) return { action: 'conflict', reason: 'commit-disagreement' };
  }
  if (REF.test(ac) && !REF.test(bc)) return { action: 'keep' };
  if ((a.filesChanged || []).some(file => !(b.filesChanged || []).includes(file))) return { action: 'keep' };
  let improved = !REF.test(ac) && REF.test(bc);
  for (const key of ['summary', 'filesChanged', 'notes']) {
    if (present(a[key]) && !present(b[key])) return { action: 'keep' };
    if (!present(a[key]) && present(b[key])) improved = true;
  }
  const oldLines = lines(a.verification);
  const newLines = new Set(lines(b.verification));
  if (oldLines.some(line => !newLines.has(line))) {
    return { action: 'conflict', reason: 'verification-disagreement' };
  }
  if (newLines.size > oldLines.length) improved = true;
  return { action: improved ? 'upgrade' : 'keep' };
}

export async function resolveCompletionCommit(cwd, ref, execute) {
  if (!cwd || !REF.test(String(ref || ''))) return null;
  try {
    const result = await execute(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    const hash = String(result.stdout || '').trim();
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(hash) ? hash.toLowerCase() : null;
  } catch { return null; }
}
