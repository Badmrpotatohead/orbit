'use strict';
const ACTIONS = Object.freeze(['clear-dependency', 'depends-on', 'override-parallel-guard', 'force-pending']);
function normalizeTargets(targets) {
  if (!Array.isArray(targets) || !targets.length) throw new Error('Select an exact queue action.');
  const seen = new Set();
  return targets.map(target => {
    if (!target || Object.keys(target).some(key => !['action', 'project', 'rowId', 'parameters'].includes(key))
      || !ACTIONS.includes(target.action) || typeof target.project !== 'string' || !target.project.trim()
      || !Number.isSafeInteger(target.rowId) || target.rowId <= 0 || seen.has(target.rowId)) throw new Error('Invalid or duplicate queue action identity.');
    seen.add(target.rowId);
    const parameters = target.parameters || {};
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error('Invalid action parameters.');
    const keys = target.action === 'depends-on' ? ['depends_on'] : target.action === 'force-pending' ? ['force'] : [];
    if (Object.keys(parameters).some(key => !keys.includes(key))) throw new Error('Unexpected action parameters.');
    if (target.action === 'depends-on' && (!Object.hasOwn(parameters, 'depends_on')
      || (parameters.depends_on !== null && typeof parameters.depends_on !== 'string'))) throw new Error('Dependency must be text or null.');
    if (target.action === 'force-pending' && parameters.force != null && typeof parameters.force !== 'boolean') throw new Error('Force must be a boolean.');
    if (targets.length > 1 && target.action !== 'clear-dependency') throw new Error('Only dependency release supports a selected batch.');
    return { action: target.action, project: target.project.trim(), rowId: target.rowId,
      parameters: target.action === 'depends-on' ? { depends_on: parameters.depends_on?.trim() || null }
        : target.action === 'force-pending' ? { force: parameters.force === true } : {} };
  });
}
module.exports = Object.freeze({ ACTIONS, normalizeTargets });
