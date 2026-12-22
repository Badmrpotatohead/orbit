import resolve from '@rollup/plugin-node-resolve';

const external = ['@capacitor/core'];
const globals = {
  '@capacitor/core': 'capacitorExports',
};
const name = 'OrbitCapture';
const esModulesInput = 'dist/esm/index.js';

export default [
  // ESM browser bundle
  {
    input: esModulesInput,
    output: [
      {
        file: 'dist/plugin.js',
        format: 'iife',
        name,
        globals,
        sourcemap: true,
      },
      {
        file: 'dist/plugin.cjs.js',
        format: 'cjs',
        sourcemap: true,
      },
    ],
    plugins: [resolve()],
    external,
  },
];
