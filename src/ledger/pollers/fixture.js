// Test namespace only. The runtime and store both prohibit live enablement.
export const isFixture = true;
export const rawFields = Object.freeze(['external_id','amount_minor','currency','basis','amount_fidelity','amount_field','finality','rate_version']);
export function fixture() {
  return {entries:[{external_id:'fixture-invoice',kind:'charge',service:'hosting',category:'infra',amount_minor:10000,currency:'USD',basis:'billed',
    amount_fidelity:'invoice',amount_field:'invoice.total',finality:'final'}]};
}
export async function discover() {return [{id:'fixture-resource',name:'Fixture resource'}];}
export async function test() {
  return {connection:{valid:true},resources:{discovered:await discover()},billing:{available:true,amount_field:'invoice.total',finality_marker:'invoice.final'}};
}
export async function poll(credential, window) {
  if (credential?.fixture?.failSecondPage) throw new Error('Fixture second-page failure');
  return {complete:true,entries:fixture().entries.map(e=>({...e,period_start:window.start,period_end:window.end,
    amount_minor:credential?.fixture?.amount ?? e.amount_minor})),metrics:[]};
}
