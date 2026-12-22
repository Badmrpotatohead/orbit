// qa-danceos-integration.mjs — Orbit-specific QA script
// Verifies the built-in DanceOS MCP integration (orbit_danceos_* tools):
//   1. buildDanceosRpcPayload builds a well-formed JSON-RPC 2.0 body with a
//      fresh uuid id and the tools/call method.
//   2. orbit_danceos_commit_campaign_send hard-refuses unless BOTH a
//      sendToken and confirmed:true are present.
//   3. The 18 DanceOS tools exist with the correct read/write/send scopes
//      and no method name outside the documented set.
//   4. detectServices returns ONE consolidated builtin DanceOS entry when
//      any danceos-family vault key is present.
//
// Pure source-level checks — no network, no vault key, no running server.

import {
  buildDanceosRpcPayload,
  DANCEOS_TOOL_SPECS,
  DANCEOS_TOOL_NAMES,
  DANCEOS_TOOL_DEFS,
  executeDanceosTool,
} from '../../src/danceos.js';
import { detectServices } from '../../src/mcp-registry.js';

const started = Date.now();
const checks = [];
const failed = [];

function check(name, condition, message) {
  let pass = false;
  try { pass = !!condition(); } catch (err) { pass = false; message = `${message} (threw: ${err.message})`; }
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

function finish(environmentError = null) {
  const pass = failed.length === 0 && !environmentError;
  console.log(JSON.stringify({
    script: 'qa-danceos-integration',
    pass,
    checks,
    failed,
    skipped: false,
    environment_error: environmentError,
    duration_ms: Date.now() - started,
  }, null, 2));
  process.exit(pass ? 0 : 1);
}

// The 18 documented DanceOS tools: Orbit tool name → { method, scope }.
const EXPECTED_TOOLS = {
  // ── Read scope (9) ──
  orbit_danceos_get_org_summary:       { method: 'get_org_summary',       scope: 'read'  },
  orbit_danceos_list_contacts:         { method: 'list_contacts',         scope: 'read'  },
  orbit_danceos_get_contact:           { method: 'get_contact',           scope: 'read'  },
  orbit_danceos_list_tags:             { method: 'list_tags',             scope: 'read'  },
  orbit_danceos_list_campaigns:        { method: 'list_campaigns',        scope: 'read'  },
  orbit_danceos_get_campaign_stats:    { method: 'get_campaign_stats',    scope: 'read'  },
  orbit_danceos_list_sequences:        { method: 'list_sequences',        scope: 'read'  },
  orbit_danceos_list_inbox:            { method: 'list_inbox',            scope: 'read'  },
  orbit_danceos_search_contacts:       { method: 'search_contacts',       scope: 'read'  },
  // ── Write scope (7) ──
  orbit_danceos_create_contact:        { method: 'create_contact',        scope: 'write' },
  orbit_danceos_update_contact:        { method: 'update_contact',        scope: 'write' },
  orbit_danceos_tag_contact:           { method: 'tag_contact',           scope: 'write' },
  orbit_danceos_untag_contact:         { method: 'untag_contact',         scope: 'write' },
  orbit_danceos_create_draft_campaign: { method: 'create_draft_campaign', scope: 'write' },
  orbit_danceos_update_draft_campaign: { method: 'update_draft_campaign', scope: 'write' },
  orbit_danceos_list_senders:          { method: 'list_senders',          scope: 'write' },
  // ── Send scope (2) ──
  orbit_danceos_prepare_campaign_send: { method: 'prepare_campaign_send', scope: 'send'  },
  orbit_danceos_commit_campaign_send:  { method: 'commit_campaign_send',  scope: 'send'  },
};

try {
  // ── 1. buildDanceosRpcPayload — JSON-RPC body shape ──
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const p1 = buildDanceosRpcPayload('get_org_summary', { limit: 5 });
  const p2 = buildDanceosRpcPayload('list_tags', {});

  check('rpc body jsonrpc is "2.0"', () => p1.jsonrpc === '2.0',
    `jsonrpc was ${JSON.stringify(p1.jsonrpc)}`);
  check('rpc body method is "tools/call"', () => p1.method === 'tools/call',
    `method was ${JSON.stringify(p1.method)}`);
  check('rpc body params.name is the DanceOS method', () => p1.params?.name === 'get_org_summary',
    `params.name was ${JSON.stringify(p1.params?.name)}`);
  check('rpc body forwards arguments verbatim', () => JSON.stringify(p1.params?.arguments) === JSON.stringify({ limit: 5 }),
    `params.arguments was ${JSON.stringify(p1.params?.arguments)}`);
  check('rpc body id is a v4 uuid', () => typeof p1.id === 'string' && UUID_RE.test(p1.id),
    `id was ${JSON.stringify(p1.id)} — not a v4 uuid`);
  check('rpc body id is fresh per call (never hardcoded)', () => p1.id !== p2.id,
    `two calls produced the same id ${p1.id}`);

  // ── 2. commit_campaign_send hard-refuse ──
  const rNoArgs   = await executeDanceosTool('orbit_danceos_commit_campaign_send', {});
  const rNoConf   = await executeDanceosTool('orbit_danceos_commit_campaign_send', { sendToken: 'tok_qa' });
  const rFalse    = await executeDanceosTool('orbit_danceos_commit_campaign_send', { sendToken: 'tok_qa', confirmed: false });
  const rNoToken  = await executeDanceosTool('orbit_danceos_commit_campaign_send', { confirmed: true });

  check('commit refuses with no args', () => rNoArgs.ok === false,
    `expected ok:false, got ${JSON.stringify(rNoArgs)}`);
  check('commit refuses when sendToken absent', () => rNoToken.ok === false,
    `expected ok:false, got ${JSON.stringify(rNoToken)}`);
  check('commit refuses when confirmed absent', () => rNoConf.ok === false,
    `expected ok:false, got ${JSON.stringify(rNoConf)}`);
  check('commit refuses when confirmed is false', () => rFalse.ok === false,
    `expected ok:false, got ${JSON.stringify(rFalse)}`);
  check('confirmed-absent refusal names "confirmed"', () => /confirmed/i.test(rNoConf.error || ''),
    `refusal message did not mention confirmed: ${rNoConf.error}`);

  // ── 3. The 18 tools + read/write/send scope mapping ──
  const names = Object.keys(EXPECTED_TOOLS);
  check('exactly 18 DanceOS tools registered', () => DANCEOS_TOOL_NAMES.length === 18,
    `found ${DANCEOS_TOOL_NAMES.length} tools, expected 18`);
  check('DANCEOS_TOOL_DEFS has 18 definitions', () => DANCEOS_TOOL_DEFS.length === 18,
    `found ${DANCEOS_TOOL_DEFS.length} defs, expected 18`);

  const scopeCounts = { read: 0, write: 0, send: 0 };
  for (const spec of Object.values(DANCEOS_TOOL_SPECS)) {
    if (scopeCounts[spec.scope] !== undefined) scopeCounts[spec.scope]++;
  }
  check('scope split is 9 read / 7 write / 2 send',
    () => scopeCounts.read === 9 && scopeCounts.write === 7 && scopeCounts.send === 2,
    `got ${JSON.stringify(scopeCounts)}`);

  for (const [name, expected] of Object.entries(EXPECTED_TOOLS)) {
    const spec = DANCEOS_TOOL_SPECS[name];
    check(`tool ${name} maps to method "${expected.method}" / scope ${expected.scope}`,
      () => spec && spec.method === expected.method && spec.scope === expected.scope,
      `spec was ${JSON.stringify(spec)}`);
  }

  check('no tool name outside the documented 18',
    () => DANCEOS_TOOL_NAMES.every(n => EXPECTED_TOOLS[n]),
    `unexpected tools: ${DANCEOS_TOOL_NAMES.filter(n => !EXPECTED_TOOLS[n]).join(', ')}`);

  const allowedMethods = new Set(Object.values(EXPECTED_TOOLS).map(t => t.method));
  const strayMethods = Object.values(DANCEOS_TOOL_SPECS).map(s => s.method).filter(m => !allowedMethods.has(m));
  check('no DanceOS method outside the documented set',
    () => strayMethods.length === 0,
    `stray methods: ${strayMethods.join(', ')}`);

  check('commit_campaign_send spec is marked destructive',
    () => DANCEOS_TOOL_SPECS.orbit_danceos_commit_campaign_send?.destructive === true,
    'commit_campaign_send spec is not marked destructive');

  const commitDef = DANCEOS_TOOL_DEFS.find(d => d.name === 'orbit_danceos_commit_campaign_send');
  check('commit_campaign_send schema requires sendToken + confirmed',
    () => Array.isArray(commitDef?.inputSchema?.required)
      && commitDef.inputSchema.required.includes('sendToken')
      && commitDef.inputSchema.required.includes('confirmed'),
    `required was ${JSON.stringify(commitDef?.inputSchema?.required)}`);
  check('commit_campaign_send schema declares confirmed as a boolean',
    () => commitDef?.inputSchema?.properties?.confirmed?.type === 'boolean',
    `confirmed property was ${JSON.stringify(commitDef?.inputSchema?.properties?.confirmed)}`);
  check('commit_campaign_send description is marked DESTRUCTIVE',
    () => /DESTRUCTIVE/.test(commitDef?.description || ''),
    'description does not contain the DESTRUCTIVE marker');

  // ── 4. detectServices — consolidated builtin DanceOS entry ──
  const danceFor = (keys) => detectServices(keys).filter(e => e.service === 'danceos');

  const dRead = danceFor(['danceos::read']);
  check('detectServices returns DanceOS for a danceos::read key', () => dRead.length === 1,
    `expected 1 danceos entry, got ${dRead.length}`);
  check('DanceOS entry status is "builtin"', () => dRead[0]?.status === 'builtin',
    `status was ${JSON.stringify(dRead[0]?.status)}`);
  check('DanceOS entry builtIn is true', () => dRead[0]?.builtIn === true,
    `builtIn was ${JSON.stringify(dRead[0]?.builtIn)}`);
  check('DanceOS entry hasKey is true', () => dRead[0]?.hasKey === true,
    `hasKey was ${JSON.stringify(dRead[0]?.hasKey)}`);
  check('DanceOS entry toolPattern is orbit_danceos_*', () => dRead[0]?.toolPattern === 'orbit_danceos_*',
    `toolPattern was ${JSON.stringify(dRead[0]?.toolPattern)}`);

  check('detectServices returns DanceOS for the danceos::project::danceos fallback key',
    () => danceFor(['danceos::project::danceos']).length === 1,
    'fallback key did not resolve to a DanceOS entry');
  check('multiple danceos-family keys collapse to ONE entry',
    () => danceFor(['danceos::read', 'danceos::write', 'danceos::send']).length === 1,
    `got ${danceFor(['danceos::read', 'danceos::write', 'danceos::send']).length} entries`);
  check('no DanceOS entry when no danceos key is present',
    () => danceFor(['github']).length === 0,
    'DanceOS reported connected without a danceos key');
  check('GitHub detection is unaffected (no regression)',
    () => detectServices(['github']).some(e => e.service === 'github'),
    'github was not detected');
} catch (err) {
  finish(`unexpected error: ${err.message}`);
}

finish();
