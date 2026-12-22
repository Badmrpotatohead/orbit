// dependencyMode 'link' shares the canonical node_modules directory and
// nothing else. Python environments, vendor trees, and build outputs require
// a separate hazard review before this allowlist may be widened.
export const LINKABLE_DEPENDENCY_DIRS = Object.freeze(['node_modules']);
