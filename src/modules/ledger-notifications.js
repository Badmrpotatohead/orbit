export function reconcileLedgerRenewals(store, rows) {
  const keys=new Set(rows.map(r=>`ledger-renewal:${r.id}:${r.next_renewal}`));
  if(store.resolveLedgerRenewals)store.resolveLedgerRenewals([...keys]);
  else for(const item of store.notifications?.items || [])
    if(item.category==='ledger-renewal'&&!keys.has(item.dedupeKey))item.meta={...item.meta,resolved:true};
  for(const row of rows) {
    const key=`ledger-renewal:${row.id}:${row.next_renewal}`;
    const digits=row.digits ?? 2,whole=row.amount_minor%(10**digits)===0;
    const amount=new Intl.NumberFormat('en-US',{style:'currency',currency:row.currency,minimumFractionDigits:whole?0:digits,maximumFractionDigits:whole?0:digits}).format(row.amount_minor/(10**digits));
    const [,month,day]=row.next_renewal.split('-');
    const on=`${['January','February','March','April','May','June','July','August','September','October','November','December'][Number(month)-1]} ${Number(day)}`;
    // #8302 design sentence; both marks spelled out for the plain-text bell.
    const message=`Expected renewal: ${amount} on ${on} (${row.currency} · expected · split by a rule). Entered by you; payment has not been confirmed. ${row.vendor} · ${row.project}`;
    if(store.notifications?.items?.some(item=>item.dedupeKey===key && item.message===message && !item.meta?.resolved))continue;
    store.addNotification({type:'info',category:'ledger-renewal',source:'ledger',dedupeKey:key,dedupeActive:true,
      message,occurrenceCount:1,
      meta:{kind:'ledger-renewal',subscriptionId:row.id,projectSlug:row.project,nextRenewal:row.next_renewal,
        name:row.vendor,amountMinor:row.amount_minor,currency:row.currency,digits,resolved:false}});
  }
}
export async function refreshLedgerRenewalNotifications() {
  const store=globalThis.window?.orbitNotificationStore;if(!store)return;
  try {
    const response=await fetch('/api/ledger/renewals');if(!response.ok)return;
    reconcileLedgerRenewals(store,await response.json());
    globalThis.window?.renderNotificationBell?.();
  } catch { /* A disconnected primary must not clear existing reminders. */ }
}
if(typeof globalThis.document!=='undefined') {
  const ledgerDocument=globalThis.document;
  const start=()=>{
    ledgerDocument.getElementById('notification-bell-btn')?.addEventListener('click',()=>void refreshLedgerRenewalNotifications());
  };
  if(ledgerDocument.readyState==='loading')ledgerDocument.addEventListener('DOMContentLoaded',start,{once:true});else start();
}
