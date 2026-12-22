// Vault key names are bindings, not account identity. Internal feeds and
// subscription expectations have separate authorities from imported accounts.
export function sourceIdentity(row) {
  if (!row.credential_ref) return null;
  const ref = typeof row.credential_ref === 'string' ? JSON.parse(row.credential_ref) : row.credential_ref;
  if(row.vendor==='marketing')return JSON.stringify([row.vendor,row.vendor_account,row.source_mode || 'live',Number(row.is_fixture || 0),ref.connection_id,ref.platform,ref.advertiser_account]);
  return JSON.stringify([row.vendor, row.vendor_account, row.source_mode || 'live', Number(row.is_fixture || 0),
    ref.team_id || '', ref.org_id || '', ref.account_kind || '']);
}

export function freezeContext(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeContext(child);
    Object.freeze(value);
  }
  return value;
}
