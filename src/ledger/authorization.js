import { parseProjectTokenScope } from '../auth-token-store.js';

export function authorizeLedger(authorization, project, registered) {
  const deny = () => {throw Object.assign(new Error('Ledger request is outside the caller’s project authority.'),{status:403});};
  if (!['operator','project-agent'].includes(authorization?.authority)) deny();
  if (authorization.authority==='project-agent' && (!project || project!==authorization.requestedProject)) deny();
  if (project && (typeof project!=='string' || !registered.includes(project) && !(authorization.authority==='operator' && ['Overhead','Unallocated'].includes(project)))) throw Object.assign(new Error('Choose a registered project.'),{status:404});
}
// Called only behind the server's existing transport/token guard. Tokenless
// desktop access is the same local authority used by the other native panels.
export function ledgerHttpAuthorization(req) {
  const scope = (req.tokenEntry || req.cliTokenEntry)?.scope;
  const project = parseProjectTokenScope(scope);
  if (project) return {authority:'project-agent',requestedProject:project.projectSlug};
  if (!scope || scope==='full' || scope==='local-mcp') return {authority:'operator'};
  return {authority:'unauthenticated'};
}
