// QA fixture (#3949): dev-only tooling under a scripts/ folder. debug-leftovers
// must skip files on scripts/, tools/, and test(s)/ paths by default, so the
// debugger statement and alert call below must NOT be reported.
// Expected: qa-debug-leftovers PASS (these are skipped as non-shipping tooling).

export function debugDump(state) {
  debugger;
  alert("dev-only dump: " + JSON.stringify(state));
}
