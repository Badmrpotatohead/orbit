// Reusable OAuth authority for remote MCP consumers. Secrets remain in Vault;
// workers receive an invocation credential, never a durable refresh credential.
import { randomUUID } from 'node:crypto';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { getSecretAsync, getSecretByIdAsync, setSecret, deleteSecret } from '../vault.js';
import { startOAuthListener, buildSuccessHtml } from './oauth-listener.js';

export const remoteOAuthKey = id => `mcp-oauth::${id}`;
export function remoteResource(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/api/mcp')
    throw new Error('Choose the approved HTTPS Marketing /api/mcp resource.');
  return url.href;
}
export function createRemoteOAuthAuthority({read=getSecretAsync,write=setSecret,remove=deleteSecret,
  authorize=auth,listen=startOAuthListener,fetchFn=globalThis.fetch,now=()=>Date.now()}={}) {
  const flights=new Map(),pending=new Map(),revoked=new Set(),closing=new Set();
  const load=async id=>{
    const value=await read(remoteOAuthKey(id));
    if(!value)throw new Error('Authorize this Marketing connection first.');
    const record=JSON.parse(value);
    if(record.id!==id || !record.resource || record.scope!=='marketing:financial:read offline_access')throw new Error('Invalid OAuth binding.');
    remoteResource(record.resource);return record;
  };
  const save=r=>{
    if(revoked.has(r.id))throw new Error('Marketing grant disconnected.');
    return write(remoteOAuthKey(r.id),JSON.stringify(r),'Remote MCP OAuth grant');
  };
  function provider(record,{redirectUrl=record.redirectUrl,state=null,redirect=()=>{throw new Error('Reconnect in Connections.');}}={}) {
    return {
      redirectUrl,
      clientMetadata:{client_name:'Orbit Ledger',redirect_uris:[redirectUrl],grant_types:['authorization_code','refresh_token'],
        response_types:['code'],token_endpoint_auth_method:'none',scope:record.scope},
      state:()=>state,
      clientInformation:()=>record.client,
      saveClientInformation:async value=>{record.client=value;await save(record);},
      tokens:()=>record.tokens || undefined,
      saveTokens:async value=>{
        const scopes=String(value.scope || '').split(' ').filter(Boolean);
        if(!scopes.includes('marketing:financial:read') || scopes.some(s=>!['marketing:financial:read','offline_access'].includes(s)))throw new Error('Financial-only consent is required.');
        record.tokens={...value,refresh_token:value.refresh_token || record.tokens?.refresh_token};
        if(!record.tokens.refresh_token)throw new Error('Offline authorization is required for scheduled reads.');
        record.expiresAt=now()+Number(value.expires_in)*1000;
        if(!Number.isFinite(record.expiresAt) || Number(value.expires_in)<=0)throw new Error('Missing OAuth expiry.');
        await save(record);
      },
      saveCodeVerifier:async value=>{record.verifier=value;await save(record);},
      codeVerifier:()=>record.verifier,
      redirectToAuthorization:redirect,
      discoveryState:()=>record.discovery,
      saveDiscoveryState:async value=>{
        if(new URL(value.authorizationServerUrl).origin!==new URL(record.resource).origin)throw new Error('Marketing OAuth authority must match the approved resource.');
        record.discovery=value;await save(record);
      },
      invalidateCredentials:async scope=>{
        if(scope==='all' || scope==='tokens') {record.tokens=null;record.expiresAt=null;}
        if(scope==='all' || scope==='client')record.client=undefined;
        if(scope==='all' || scope==='verifier')record.verifier=undefined;
        if(scope==='all' || scope==='discovery')record.discovery=undefined;
        await save(record);
      },
    };
  }
  return {
    async begin({resource}) {
      resource=remoteResource(resource);
      const id=randomUUID(),listener=await listen({tokenParam:'code',includeCallbackParams:true,
        successHtml:buildSuccessHtml('Marketing authorization','Authorization received','Return to Ledger and discover accounts to check the financial grant.')});
      const record={id,resource,scope:'marketing:financial:read offline_access',redirectUrl:`http://127.0.0.1:${listener.port}/auth/callback`};
      let url;
      const p=provider(record,{state:listener.state,redirect:value=>{url=String(value);}});
      // Attach rejection handling before discovery, including cancellation.
      const callback=listener.tokenPromise.then(async result=>{
        if(await authorize(p,{serverUrl:resource,authorizationCode:result.token,scope:record.scope,fetchFn})!=='AUTHORIZED')throw new Error('Authorization did not complete.');
        record.verifier=undefined;await save(record);
      });
      pending.set(id,{callback,cancel:listener.cancel});
      void callback.catch(()=>{}).finally(()=>pending.delete(id));
      try {
        await save(record);
        if(await authorize(p,{serverUrl:resource,scope:record.scope,fetchFn})!=='REDIRECT' || !url)throw new Error('Authorization URL unavailable.');
        return {id,url};
      } catch {listener.cancel();await remove(remoteOAuthKey(id));throw new Error('Marketing OAuth setup failed. Check the approved deployment.');}
    },
    async credential(id) {
      // Rotating refresh tokens are single-flight in the Vault authority, shared
      // by all account workers. Never refresh a family concurrently.
      if(closing.has(id) || revoked.has(id))throw new Error('Marketing grant disconnected.');
      if(flights.has(id))return flights.get(id);
      const flight=(async()=>{
        const record=await load(id);
        if(!record.tokens)throw new Error('Complete financial authorization in Connections.');
        if(record.expiresAt<=now()) {
          try {
            if(await authorize(provider(record),{serverUrl:record.resource,scope:record.scope,fetchFn})!=='AUTHORIZED')throw new Error('Reconnect required.');
          } catch {record.tokens=null;await save(record);throw new Error('Marketing authorization expired or was revoked. Reconnect.');}
        }
        return {token:record.tokens.access_token,connection_id:id,resource:record.resource};
      })();
      flights.set(id,flight);
      try{return await flight;}finally{flights.delete(id);}
    },
    async revoke(id) {
      closing.add(id);
      const authorization=pending.get(id);authorization?.cancel();
      try {await authorization?.callback;}catch {}
      // A rotating refresh already in flight cannot persist a new grant after
      // disconnect. Wait for its request to settle before reading its record.
      try {await flights.get(id);}catch {}
      revoked.add(id);
      const record=await load(id);
      const metadata=record.discovery?.authorizationServerMetadata;
      const endpoint=metadata?.revocation_endpoint;
      if(record.tokens && !endpoint)throw new Error('Revoke this grant in Marketing Connected Apps; OAuth revocation metadata is missing.');
      if(endpoint && record.tokens) {
        const url=new URL(endpoint);
        if(url.protocol!=='https:' || url.origin!==new URL(record.resource).origin)throw new Error('Invalid revocation authority.');
        const response=await fetchFn(url,{method:'POST',redirect:'error',headers:{'content-type':'application/x-www-form-urlencoded'},
          body:new URLSearchParams({token:record.tokens.refresh_token,token_type_hint:'refresh_token',client_id:record.client.client_id})});
        if(!response.ok)throw new Error('Revoke the grant in Marketing Connected Apps, then disconnect here.');
      }
      await remove(remoteOAuthKey(id));return {revoked:true};
    },
  };
}
export const remoteOAuth = createRemoteOAuthAuthority();
export async function resolveLedgerCredential(ref) {
  if(ref.vault_key?.startsWith('mcp-oauth::'))return remoteOAuth.credential(ref.vault_key.slice('mcp-oauth::'.length));
  if(ref.vault_entry_id)return getSecretByIdAsync(ref.vault_entry_id,ref.vault_project || null);
  return getSecretAsync(ref.vault_key);
}
