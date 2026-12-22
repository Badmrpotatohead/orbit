export function withoutConflictingColorEnvironment(source = process.env) {
  const env = { ...source };
  delete env.FORCE_COLOR;
  return env;
}
