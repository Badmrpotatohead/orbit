// Synthetic metadata only: never read the user's Vault or provider accounts.
export const credentialMetadataFixture = () => [
  {id:'github_token',service:'github_token',label:'Engineering account',project_id:null},
  {id:'github_token::project::app-a',service:'github_token',label:'Engineering account',project_id:'app-a'},
  {id:'github_token::project::app-b',service:'github_token',label:'Engineering account',project_id:'app-b'},
  {id:'github-old',service:'github-old',label:'Retired account',project_id:null,disabled:true},
  {id:'neon_api_key',service:'neon_api_key',label:'A very long database organization management key label for narrow Connections layouts',project_id:null},
  {id:'stripe-finance',service:'stripe-finance',label:'Payments account',project_id:null},
  {id:'operations',service:'operations',label:'General operations account (verify service and billing access)',project_id:null},
  {id:'neon_database_url',service:'neon_database_url',label:'Database connection',project_id:null},
  {id:'stripe_public',service:'stripe_public',label:'Public SDK key',project_id:null},
  {id:'github_webhook',service:'github_webhook',label:'Webhook secret',project_id:null},
];

export const connectionFixtureStates = ['keys','none','scoped','disabled','deleted','unchecked','limited','ready'];
export function connectionFixture(state, base, candidates) {
  const data=structuredClone(base);
  const entries=state==='none'?[]:state==='scoped'?candidates.filter(c=>c.service==='github_token'):candidates;
  data.sources=[];
  if(['disabled','deleted','unchecked','limited','ready'].includes(state)) {
    const ref=state==='disabled'?'github-old':state==='deleted'?'deleted-key':'github_token::project::app-a';
    const checked=['limited','ready','disabled','deleted'].includes(state),billing=state!=='limited' && checked;
    data.sources=[{id:'fixture:connection',vendor:'github',vendor_account:'synthetic-owner',account_kind:'personal',source_mode:'live',
      vault_entry_id:ref,vault_key:ref.split('::')[0],vault_project:ref.includes('::')?'app-a':null,
      enabled:0,connection_ok:Number(checked),resources_ok:Number(checked),billing_ok:Number(billing),
      test_result:checked?{connection:{valid:true},resources:{discovered:[{id:'synthetic-owner/app-a',name:'App A'}]},billing:{available:billing,status:billing?'report':'billing_unauthorized',amount_field:billing?'netAmount':null,finality_marker:billing?'unknown':null}}:null}];
  }
  return {data,candidates:entries};
}

// #8561 Cloudflare Connections states. Synthetic account and metadata only;
// the coverage notes mirror what the poller publishes, not a live account.
const CLOUDFLARE_ACCOUNT='0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f';
export const cloudflareConnectionStates = ['unbound','existing-key','billing-denied','connected','empty','imported','failed'];
export function cloudflareConnectionFixture(state, base) {
  const data=structuredClone(base),entry={id:'cloudflare api edit',service:'cloudflare api edit',label:'Cloudflare account token',project_id:null,disabled:false,suggested_vendors:['cloudflare']};
  data.vendors=data.vendors.map(v=>v.id==='cloudflare'?{...v,pollerInstalled:true}:v);
  data.sources=[];
  if(state!=='unbound') {
    const tested=!['existing-key','failed'].includes(state),billing=tested && state!=='billing-denied';
    const period=(month,financial,detail)=>({period:month,coverage:{financial,detail}});
    data.sources=[{id:'fixture:cloudflare',vendor:'cloudflare',vendor_account:CLOUDFLARE_ACCOUNT,source_mode:'live',vault_entry_id:entry.id,vault_key:entry.service,vault_project:null,
      enabled:Number(['connected','empty','imported'].includes(state)),connection_ok:Number(tested),resources_ok:Number(billing),billing_ok:Number(billing),
      ...(state==='failed'?{last_run:'2026-10-18T03:00:00.000Z',last_error:'Cloudflare did not accept this API token.'}:{}),
      ...(['empty','imported'].includes(state)?{last_run:'2026-10-18T03:00:00.000Z',last_success:'2026-10-18T03:00:05.000Z'}:{}),
      test_result:!tested?null:{connection:{valid:true,account:billing?'readable':'not_readable'},
        resources:{discovered:billing?[{id:`${CLOUDFLARE_ACCOUNT}/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,name:'app-a.example'}]:[],status:billing?'readable':'zones_unauthorized'},
        billing:billing?{available:true,status:'history_unclassified',path:'/accounts/{account_id}/billing/history',amount_field:'billing_history.amount',finality_marker:'billing_history.status',contract:'cloudflare-history-documented-2026-11-23',detail:state==='imported'?'unauthorized':'available'}
          :{available:false,status:'billing_unauthorized',amount_field:null,finality_marker:null,detail:'unauthorized'}},
      ...(state==='empty'?{period_coverage:[period('2026-09',{status:'complete',counted:0,excluded:{},limitations:{}},{status:'complete',records:0})]}:{}),
      ...(state==='imported'?{period_coverage:[period('2026-09',{status:'limited',counted:0,excluded:{},limitations:{unsupported_event:{count:2,currencies:{USD:4198}}}},{status:'complete',records:31}),
        period('2026-10',{status:'limited',counted:0,excluded:{},limitations:{unsupported_event:{count:1,currencies:{USD:2099}}}},{status:'unauthorized',records:0})]}:{})}];
  }
  return {data,candidates:[entry]};
}
