export const TYPED_COMMAND_SPEC_CAPABILITY = 'typed-command-spec-v1';
export const TYPED_COMMAND_RESULT_CAPABILITY = 'typed-command-result-v1';

export const LOCAL_TYPED_COMMAND_CAPABILITIES = Object.freeze([
  TYPED_COMMAND_SPEC_CAPABILITY,
  TYPED_COMMAND_RESULT_CAPABILITY,
]);

export function supportsTypedCommandProtocol(capabilities) {
  const offered = new Set(Array.isArray(capabilities) ? capabilities : []);
  return offered.has(TYPED_COMMAND_SPEC_CAPABILITY)
    && offered.has(TYPED_COMMAND_RESULT_CAPABILITY);
}
