// Paths handed to a spawned child process must never point inside app.asar.
//
// asar support is an Electron fs patch, not a Node feature. Electron's own
// process can read `resources/app.asar/src/foo.cjs`; a spawned `node` cannot —
// it sees a directory that does not exist and exits immediately. In dev the two
// are the same real path, so the bug is invisible from source and universal in
// packaged builds.
//
// Anything referenced by asarUnpack in package.json is ALSO written to
// resources/app.asar.unpacked/. This rewrites an in-archive path to that copy.
// Paths with no app.asar segment (dev, tests) are returned unchanged.

const ASAR_SEGMENT = /([\\/])app\.asar([\\/])/;

export function toUnpackedPath(filePath) {
  return String(filePath).replace(ASAR_SEGMENT, '$1app.asar.unpacked$2');
}

export function isInsideAsar(filePath) {
  return ASAR_SEGMENT.test(String(filePath));
}
