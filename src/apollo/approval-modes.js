// ============================================================
// Orbit - Apollo approval mode classifier (Phase 2c)
// ============================================================

import { getBindingMetadata } from './registry.js';

const SQL_QUERY_BINDINGS = new Set(['orbit_neon_query', 'orbit_supabase_query']);
const SQL_WRITE_MARKER_RE = /\/\*\s*orbit:write\s*\*\//i;
const SQL_COMMENT_PREFIX_RE = /^(?:\s|--[^\n\r]*[\n\r]+|\/\*[\s\S]*?\*\/)+/;
const SQL_DESTRUCTIVE_KEYWORDS_RE = /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE)\b/i;
const SQL_SELECT_PREFIX_RE = /^SELECT\b/i;

function normalizeSqlForApolloClassification(sql) {
  let normalized = String(sql ?? '').trimStart();
  let leadingComments = '';
  while (normalized) {
    const stripped = normalized.replace(SQL_COMMENT_PREFIX_RE, '').trimStart();
    if (stripped === normalized) break;
    leadingComments += normalized.slice(0, normalized.length - stripped.length);
    normalized = stripped;
  }
  return { normalized, leadingComments };
}

export function isApolloPlainReadSql(sql) {
  const raw = String(sql ?? '');
  if (!raw.trim()) return false;
  if (SQL_WRITE_MARKER_RE.test(raw)) return false;
  const { normalized, leadingComments } = normalizeSqlForApolloClassification(raw);
  if (!normalized || normalized.includes(';') || leadingComments.includes(';')) return false;
  if (SQL_DESTRUCTIVE_KEYWORDS_RE.test(leadingComments)) return false;
  if (!SQL_SELECT_PREFIX_RE.test(normalized)) return false;
  return !SQL_DESTRUCTIVE_KEYWORDS_RE.test(normalized);
}

export function getCallBindingMetadata(call) {
  const binding = call?.binding;
  if (SQL_QUERY_BINDINGS.has(binding)) {
    // Resolve SQL field — tool payloads may use sql, query, or input.
    const sql = call?.params?.sql ?? call?.params?.query ?? call?.params?.input ?? '';
    const readOnly = isApolloPlainReadSql(sql);
    console.debug?.('[apollo:approval-modes] SQL field resolved for', binding, { hasSql: !!call?.params?.sql, hasQuery: !!call?.params?.query, hasInput: !!call?.params?.input, readOnly });
    return {
      name: binding,
      description: readOnly
        ? 'Run a read-only SQL query without confirmation.'
        : 'Run a SQL query that requires Apollo confirmation.',
      tier: readOnly ? 'Read' : 'Operate',
      destructive: false,
      affectsProduction: !readOnly,
      batchable: false,
      watchTimeout: null,
      surfaceableEvents: [],
      parameters: ['project', 'sql'],
    };
  }
  return getBindingMetadata(binding);
}

/**
 * @typedef {{ binding: string, params: object, meta?: object }} PlanCall
 * @typedef {{ type: 'destructive'|'affectsProduction'|'non-batchable'|'heterogeneous'|'unknown-binding', binding: string }} Reason
 *
 * A PlanCall may carry inline `meta` ({ tier, destructive, affectsProduction,
 * batchable }). When present it is used instead of the native binding registry
 * — this is how MCP bindings (Apollo Phase 8b) flow through the SAME classifier
 * with no special path. Native orbit.* calls omit `meta` and resolve via
 * getBindingMetadata().
 */

/**
 * Classifies an Apollo plan into Mode 1, Mode 2, or Mode 3.
 * Pure function: no I/O, no async work, no mutation of input calls.
 * @param {PlanCall[]} calls
 * @returns {{
 *   mode: 'mode1',
 *   binding: string,
 *   calls: PlanCall[],
 * } | {
 *   mode: 'mode2',
 *   steps: PlanCall[],
 *   reasons: Reason[],
 * } | {
 *   mode: 'mode3',
 *   groups: Array<
 *     { mode: 'mode1', binding: string, calls: PlanCall[] } |
 *     { mode: 'mode2', steps: PlanCall[], reasons: Reason[] }
 *   >,
 * }}
 */
export function classifyPlan(calls) {
  if (!Array.isArray(calls) || calls.length === 0) {
    throw new Error('classifyPlan: calls must be a non-empty array');
  }

  const metas = calls.map((call) => {
    // Inline meta (MCP bindings) takes precedence; native bindings resolve
    // through the registry. Same classification rules apply either way.
    return (call && call.meta) || getCallBindingMetadata(call);
  });

  const unknownReasons = [];
  for (let i = 0; i < calls.length; i++) {
    if (!metas[i]) {
      unknownReasons.push({ type: 'unknown-binding', binding: calls[i]?.binding || 'unknown' });
    }
  }
  if (unknownReasons.length > 0) {
    return { mode: 'mode2', steps: [...calls], reasons: unknownReasons };
  }

  const forcedReasons = [];
  for (let i = 0; i < calls.length; i++) {
    if (metas[i].destructive) {
      forcedReasons.push({ type: 'destructive', binding: calls[i].binding });
    }
    if (metas[i].affectsProduction) {
      forcedReasons.push({ type: 'affectsProduction', binding: calls[i].binding });
    }
  }
  if (forcedReasons.length > 0) {
    return { mode: 'mode2', steps: [...calls], reasons: forcedReasons };
  }

  const firstBinding = calls[0].binding;
  const allSameBinding = calls.every((call) => call.binding === firstBinding);
  const allBatchable = metas.every((meta) => meta.batchable);
  if (allSameBinding && allBatchable) {
    return { mode: 'mode1', binding: firstBinding, calls: [...calls] };
  }

  const groups = [];
  let i = 0;
  while (i < calls.length) {
    const meta = metas[i];
    const eligible = meta.batchable && !meta.destructive && !meta.affectsProduction;

    if (eligible) {
      let j = i + 1;
      while (
        j < calls.length &&
        calls[j].binding === calls[i].binding &&
        metas[j].batchable &&
        !metas[j].destructive &&
        !metas[j].affectsProduction
      ) {
        j++;
      }

      if (j - i >= 2) {
        groups.push({ mode: 'mode1', binding: calls[i].binding, calls: calls.slice(i, j) });
      } else {
        groups.push({
          mode: 'mode2',
          steps: [calls[i]],
          reasons: [{ type: 'heterogeneous', binding: calls[i].binding }],
        });
      }
      i = j;
      continue;
    }

    groups.push({
      mode: 'mode2',
      steps: [calls[i]],
      reasons: [{ type: 'non-batchable', binding: calls[i].binding }],
    });
    i++;
  }

  if (groups.length === 1 && groups[0].mode === 'mode1') {
    return groups[0];
  }

  if (groups.every((group) => group.mode === 'mode2')) {
    return {
      mode: 'mode2',
      steps: [...calls],
      reasons: groups.flatMap((group) => group.reasons),
    };
  }

  return { mode: 'mode3', groups };
}
