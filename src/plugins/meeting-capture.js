// Account-scoped transport. Plugin callers never receive credentials or choose an origin.
export function createMeetingCapture({ resolveJwt, fetchFn = fetch }) {
  const identity = value => {
    if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw new Error('Invalid managed meeting identity');
    return encodeURIComponent(value);
  };
  async function request(path, method = 'GET', body) {
    const jwt = resolveJwt();
    if (!jwt) throw Object.assign(new Error('Sign in to Sivants to use managed capture.'), { status: 401 });
    const response = await fetchFn('https://api.sivants.com/meetings' + path, {
      method, headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(path.endsWith('/voice') ? 90000 : 15000), redirect: 'error',
    });
    const data = await response.json();
    if (!response.ok) {
      const code = typeof data?.error === 'string' && /^[a-z_]{1,100}$/.test(data.error) ? data.error : 'meeting_service_unavailable';
      throw Object.assign(new Error(code.replaceAll('_', ' ')), { code, status: response.status });
    }
    return data;
  }
  return {
    status: () => request('/status'),
    spending: input => {
      if (typeof input?.enabled !== 'boolean' || !Number.isSafeInteger(input.monthly_credit_limit) || input.monthly_credit_limit < 0) throw new Error('Invalid capture spending limit');
      return request('/spending', 'PUT', { enabled: input.enabled, monthly_credit_limit: input.monthly_credit_limit });
    },
    start: input => {
      if (typeof input?.meeting_url !== 'string' || input.meeting_url.length > 2048 ||
          typeof input.idempotency_key !== 'string' || !input.idempotency_key || input.idempotency_key.length > 200 ||
          !Number.isSafeInteger(input.max_seconds) || input.max_seconds < 1) throw new Error('Invalid managed join');
      return request('/', 'POST', { mode: 'managed', meeting_url: input.meeting_url,
        idempotency_key: input.idempotency_key, max_seconds: input.max_seconds,
        ...(input.public_voice === true ? { public_voice: true } : {}) });
    },
    get: input => request('/' + identity(input?.id)),
    events: input => {
      if (!Number.isSafeInteger(input?.after) || input.after < 0) throw new Error('Invalid transcript cursor');
      return request('/' + identity(input.id) + '/events?after=' + input.after);
    },
    stop: input => request('/' + identity(input?.id) + '/stop', 'POST', {}),
    voice: input => {
      if (typeof input?.segment_id !== 'string' || input.segment_id.length > 500) throw new Error('Invalid public voice segment');
      return request('/' + identity(input.id) + '/voice', 'POST', { segment_id: input.segment_id });
    },
    disableVoice: input => request('/' + identity(input?.id) + '/voice/disable', 'POST', {}),
  };
}
