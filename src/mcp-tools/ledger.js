import { encodeLedgerResponse } from '../ledger/response.js';
import { authorizeLedger } from '../ledger/authorization.js';

export const LEDGER_TOOL_DEFINITIONS = Object.freeze([
  {name:'orbit_ledger_summary',description:'Read actual Ledger financial totals with separate non-actual usage values, fidelity marks and currencies. Optional day returns worker-computed actual spend only. Project agents must explicitly name their own project.',
    inputSchema:{type:'object',additionalProperties:false,properties:{month:{type:'string',pattern:'^\\d{4}-(0[1-9]|1[0-2])$'},day:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'},project:{type:'string'}},required:['month']}},
  {name:'orbit_ledger_project',description:'Read project statements for an inclusive range of YYYY-MM months with allocation evidence and separate currencies. Requires operator or matching project authority.',
    inputSchema:{type:'object',additionalProperties:false,properties:{project:{type:'string'},range:{type:'array',items:{type:'string'},minItems:2,maxItems:2}},required:['project','range']}},
  {name:'orbit_ledger_lines',description:'Read at most 200 Ledger allocation lines for a month and optional group. Follow the returned cursor for the next page. Project agents must name their own project.',
    inputSchema:{type:'object',additionalProperties:false,properties:{month:{type:'string'},project:{type:'string'},source_id:{type:'string'},internal:{type:'boolean'},currency:{type:'string'},basis:{type:'string',enum:['billed','effective']},projection:{type:'string',enum:['source','actual','expense','income','non_actual']},after:{type:['string','integer']},limit:{type:'integer',minimum:1,maximum:200}},required:['month']}},
]);
export function createLedgerToolCategory({config,service}) {
  return {category:'ledger',toolNames:LEDGER_TOOL_DEFINITIONS.map(t=>t.name),async execute(name,args,context) {
    try {
      const allowed=name==='orbit_ledger_project'?['project','range']:name==='orbit_ledger_lines'?['project','month','source_id','internal','currency','basis','projection','after','limit']:['project','month','day'];
      if(Object.keys(args).some(key=>!allowed.includes(key)))throw Object.assign(new Error('Unknown Ledger argument.'),{status:400});
      authorizeLedger(context.options?.authorization,args.project,Object.keys(config.projects || {}));
      if (name!=='orbit_ledger_project' && !args.month) throw Object.assign(new Error('month is required.'),{status:400});
      if (name==='orbit_ledger_project' && (!args.project || !args.range)) throw Object.assign(new Error('project and range are required.'),{status:400});
      if(!service)throw Object.assign(new Error('The primary Ledger service is unavailable.'),{status:503});
      const request={authorization:context.options?.authorization,headers:context.options?.forwardedCredential || context.options?.headers || {}};
      const params=name==='orbit_ledger_lines'?args:{month:args.month || args.range?.[1],day:args.day || null,project:args.project,range:name==='orbit_ledger_project'?args.range:null};
      const method=name==='orbit_ledger_lines'?'lines':'summary';
      const text=service[`${method}Json`]?await service[`${method}Json`](params,request):encodeLedgerResponse(await service[method](params,request));
      return {content:[{type:'text',text}]};
    } catch(error) {return {isError:true,content:[{type:'text',text:JSON.stringify({error:error.status ? error.message : 'Ledger could not read the recorded spending.'})}]};}
  }};
}
