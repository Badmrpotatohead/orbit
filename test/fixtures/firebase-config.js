// QA fixture (#3949): a standard Firebase web config.
// The apiKey is a PUBLIC client identifier and travels with the usual Firebase
// markers (authDomain, projectId, messagingSenderId, appId). secrets-scan must
// NOT flag it. Expected: qa-secrets-scan PASS.
//
// NOTE: this is a synthetic, non-functional key shaped like the Firebase
// AIza form (AIza + 35 chars) purely to exercise the matcher. It is not a real
// credential and points at no real project.
export const firebaseConfig = {
  apiKey: "AIzaDfixture_firebase_config_key_000abc",
  authDomain: "qa-fixture-app.firebaseapp.com",
  projectId: "qa-fixture-app",
  storageBucket: "qa-fixture-app.appspot.com",
  messagingSenderId: "1234567890",
  appId: "1:1234567890:web:abcdef0123456789",
};
