import { getSecret } from './vault.js';

const CF_ACCOUNT_ID = 'a830f4acc3209b153cfa5fd2a0d42440';
const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

function getToken() {
  const token = getSecret('cloudflare api edit') || getSecret('cloudflare') || getSecret('CLOUDFLARE_API_TOKEN');
  if (!token) throw Object.assign(new Error("Cloudflare API token not found. Add to vault as 'cloudflare api edit'"), { error: "Cloudflare API token not found. Add to vault as 'cloudflare api edit'" });
  return token;
}

async function cfFetch(path, opts = {}) {
  const token = getToken();
  const res = await fetch(`${CF_API_BASE}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...opts.headers,
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw Object.assign(new Error(`Cloudflare API error ${res.status}: ${body}`), { error: `Cloudflare API error ${res.status}: ${body}` });
  }
  const data = await res.json();
  if (!data.success) {
    const msgs = (data.errors || []).map(e => e.message).join('; ');
    throw Object.assign(new Error(`Cloudflare error: ${msgs}`), { error: `Cloudflare error: ${msgs}` });
  }
  return data;
}

async function getZoneId(zone = 'sivants.com') {
  const data = await cfFetch(`/zones?name=${encodeURIComponent(zone)}`);
  if (!data.result?.length) throw Object.assign(new Error(`Zone '${zone}' not found`), { error: `Zone '${zone}' not found` });
  return data.result[0].id;
}

export async function dnsList(zone) {
  const zoneId = await getZoneId(zone || 'sivants.com');
  const data = await cfFetch(`/zones/${zoneId}/dns_records?per_page=100`);
  return (data.result || []).map(r => ({
    type: r.type,
    name: r.name,
    content: r.content,
    proxied: r.proxied,
    id: r.id,
  }));
}

export async function dnsUpsert(zone, type, name, content, proxied) {
  const zoneId = await getZoneId(zone || 'sivants.com');
  const existing = await cfFetch(`/zones/${zoneId}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(name)}`);
  const match = (existing.result || []).find(r => r.name === name && r.type === type);

  if (match) {
    const data = await cfFetch(`/zones/${zoneId}/dns_records/${match.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ type, name, content, proxied: proxied ?? match.proxied }),
    });
    const r = data.result;
    return { id: r.id, name: r.name, content: r.content, proxied: r.proxied, action: 'updated' };
  }

  const data = await cfFetch(`/zones/${zoneId}/dns_records`, {
    method: 'POST',
    body: JSON.stringify({ type, name, content, proxied: proxied ?? false }),
  });
  const r = data.result;
  return { id: r.id, name: r.name, content: r.content, proxied: r.proxied, action: 'created' };
}

export async function dnsDelete(zone, name, type) {
  const zoneId = await getZoneId(zone || 'sivants.com');
  let url = `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}`;
  if (type) url += `&type=${encodeURIComponent(type)}`;
  const existing = await cfFetch(url);
  const records = (existing.result || []).filter(r => r.name === name && (!type || r.type === type));
  if (!records.length) throw Object.assign(new Error(`No DNS record found for '${name}'${type ? ` (type ${type})` : ''}`), { error: `No DNS record found for '${name}'${type ? ` (type ${type})` : ''}` });

  for (const rec of records) {
    await cfFetch(`/zones/${zoneId}/dns_records/${rec.id}`, { method: 'DELETE' });
  }
  return { deleted: true, name, count: records.length };
}

export async function tunnelList() {
  const data = await cfFetch(`/accounts/${CF_ACCOUNT_ID}/cfd_tunnel?is_deleted=false`);
  return (data.result || []).map(t => ({
    id: t.id,
    name: t.name,
    status: t.status,
    created_at: t.created_at,
  }));
}

export async function tunnelGetConfig(tunnelId) {
  const data = await cfFetch(`/accounts/${CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/configurations`);
  return { ingress: data.result?.config?.ingress || [] };
}

export async function tunnelSetConfig(tunnelId, ingress) {
  const rules = [...ingress];
  if (!rules.length || rules[rules.length - 1].hostname) {
    rules.push({ service: 'http_status:404' });
  }
  const data = await cfFetch(`/accounts/${CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/configurations`, {
    method: 'PUT',
    body: JSON.stringify({ config: { ingress: rules } }),
  });
  return { success: true, version: data.result?.version ?? null };
}

export async function certList(zone) {
  const zoneId = await getZoneId(zone || 'sivants.com');
  const data = await cfFetch(`/zones/${zoneId}/ssl/certificate_packs`);
  return (data.result || []).map(c => ({
    hosts: c.hosts,
    type: c.type,
    status: c.status,
    expires_on: c.certificates?.[0]?.expires_on || null,
  }));
}
