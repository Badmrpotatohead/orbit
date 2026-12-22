// QA fixture (#3949): an AIza-shaped key assigned to apiKey with NO Firebase
// markers anywhere in the file and not living at a firebase-config path.
// secrets-scan MUST flag this as a true positive. Expected: qa-secrets-scan FAIL.
//
// This is a synthetic, non-functional value used only to prove the scanner still
// catches plaintext secrets outside a Firebase context.
const apiKey = "AIzaSyMalicious_secret_no_markers_000ab";

export function authorize(request) {
  return fetch("https://example.com/auth", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
}
